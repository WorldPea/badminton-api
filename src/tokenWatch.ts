import fs from 'node:fs';
import path from 'node:path';
import { createApi } from './api.ts';
import {
  bindLoginAccount, DATA_DIR, loadConfig, loadCredentials, loginAgeMinutes, LOGIN_WARNING_MINUTES, renewGateway,
} from './config.ts';
import { bookingAccountKey } from './domain.ts';
import { LoginExpiredError, MtopClient } from './mtop.ts';
import type { Task } from './scheduler.ts';
import { addDays, beep, dateFromMs, epochOf, log, notify } from './util.ts';
import { redact } from './core/diagnostics.ts';

/**
 * 常驻检查本地任务。挂单、最后五分钟的预检和捡漏由网页服务负责。
 *
 *   node src/tokenWatch.ts --interval 300 --max-hours 12
 *   node src/tokenWatch.ts --report
 */

const LOG_PATH = path.join(DATA_DIR, 'token-life.log');
const TASKS_PATH = path.join(DATA_DIR, 'tasks.json');
const CHECKED_PATH = path.join(DATA_DIR, 'token-watch.last');
const MINUTE = 60_000;

function checkPlan(now: number, zone: string, checked: number) {
  const tasks: Task[] = fs.existsSync(TASKS_PATH) ? JSON.parse(fs.readFileSync(TASKS_PATH, 'utf8')) : [];
  if (!Array.isArray(tasks)) throw new Error('任务文件格式错误');
  let active = false;
  let covered = false;
  let due = 0;
  let next = Infinity;
  const accounts = new Set<string>();
  for (const task of tasks) {
    if (!task || (task.status !== 'waiting' && task.status !== 'running') ||
        task.immediate || task.orderId || task.creatingAt || task.paymentUnknown || task.orderClosed) continue;
    if (task.mode === 'watch') {
      if (task.status === 'running' && (task.until ?? 0) > now) covered = true;
      continue;
    }
    const { releaseAt, createdAt } = task;
    if ((task.mode && task.mode !== 'release') || !Number.isFinite(releaseAt) || !Number.isFinite(createdAt) ||
        (task.confirm && !task.accountKey)) continue;
    if (releaseAt <= now + 5 * MINUTE) {
      if (releaseAt > now || (task.status === 'running' && (task.deadlineAt ?? 0) > now)) covered = true;
      continue;
    }
    if (releaseAt <= now + 24 * 60 * MINUTE) active = true;
    const evening = epochOf(addDays(dateFromMs(releaseAt, zone), -1), '22:00', zone);
    for (const time of [evening, releaseAt - 30 * MINUTE]) {
      // 创建时已经校验过。休眠错过多个节点时只补最近一次，同一批任务合并探测。
      if (time <= createdAt || time <= checked || time < releaseAt - 24 * 60 * MINUTE) continue;
      if (time > now) next = Math.min(next, time);
      else {
        due = Math.max(due, time);
        if (task.accountKey) accounts.add(task.accountKey);
      }
    }
  }
  return { active, covered, due, next, accounts };
}

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const n = Number(process.argv[i + 1]);
  if (!Number.isFinite(n) || n <= 0) throw new Error('监控间隔和时长必须为正数');
  return n;
}

function append(line: string): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.appendFileSync(LOG_PATH, redact(line) + '\n');
}

function stamp(d = new Date()): string {
  return d.toLocaleString('zh-CN', { hour12: false }).replace(/\//g, '-');
}

async function report(): Promise<void> {
  if (!fs.existsSync(LOG_PATH)) {
    console.log('还没有记录');
    return;
  }
  const lines = fs.readFileSync(LOG_PATH, 'utf8').trim().split('\n');
  console.log(lines.slice(-10).map(redact).join('\n'));
  const ok = lines.filter((l) => l.includes('OK')).length;
  const fail = lines.filter((l) => l.includes('FAIL')).length;
  console.log(`\n共 ${lines.length} 次探测：OK ${ok}，FAIL ${fail}`);
}

async function main(): Promise<void> {
  if (process.argv.includes('--report')) return report();

  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  const interval = arg('interval', 300) * 1000;
  const maxHours = arg('max-hours', Infinity);
  const deadline = Date.now() + maxHours * 3600_000;
  let checked = fs.existsSync(CHECKED_PATH) ? Number(fs.readFileSync(CHECKED_PATH, 'utf8')) : 0;
  if (!Number.isFinite(checked) || checked > Date.now()) checked = 0;
  let idle: boolean | undefined;
  let expectedAccount: string | undefined;
  let verified: string | undefined;
  let blocked: string | undefined;
  let warned: string | undefined;
  let bindingPending: string | undefined;
  let recoveryFailures = 0;
  let recovering: string | undefined;
  let waiting = false;

  function record(status: 'OK' | 'ERR' | 'FAIL', message: string) {
    const line = `${stamp()}  ${status.padEnd(5)} ${message}`;
    append(line);
    log(line);
  }

  function pause(token: string | undefined, title: string, age: number | null = null) {
    verified = undefined;
    blocked = token;
    waiting = true;
    const duration = age === null ? '' : `已观察 ${(age / 60).toFixed(1)} 小时。`;
    record(token ? 'FAIL' : 'ERR', title + ' ' + duration);
    beep();
    const message = token && !expectedAccount
      ? '旧登录态未绑定账号，请先人工核对原账号，再重新启动监控。'
      : '请用原账号重新导入登录态，监控会自动检查。';
    notify(title, duration + message);
  }

  async function probe(stadiumId: number, zone: string, due: number) {
    const credentials = loadCredentials();
    if (!credentials) {
      if (!waiting) pause(undefined, '缺少登录态');
      return;
    }
    const token = credentials.xCentreToken;
    // 旧版登录在首次验证前已失效时，后续文件不能自行证明它属于原账号。
    if (token === blocked || (blocked && !expectedAccount)) return;
    if (due || token !== recovering) {
      recovering = token;
      recoveryFailures = 0;
    }
    if (recoveryFailures >= 2) return;
    // 上次已核验账号，只是磁盘写入被占用。等待期间不再查询场馆。
    if (!due && bindingPending === token && expectedAccount) {
      if (!bindLoginAccount(credentials, expectedAccount)) return;
      bindingPending = undefined;
    }
    expectedAccount ??= credentials.accountKey;
    function pending() {
      if (loadCredentials()?.xCentreToken !== token) return;
      const current = checkPlan(Date.now(), zone, checked);
      if (current.active && !current.covered && (!due || due === current.due)) return current;
    }
    const client = new MtopClient(credentials, { onRenew: renewGateway(credentials) });
    const api = createApi(client);
    try {
      const stadium = await api.stadiumDetail(stadiumId);
      if (!stadium?.name?.trim()) throw new Error('缺少场馆信息');
      const latency = client.lastLatencyMs;
      let plan = pending();
      if (!plan) return false;
      if (token !== verified) {
        const account = await bookingAccountKey(api);
        plan = pending();
        if (!plan) return false;
        if ((expectedAccount && account !== expectedAccount) || (credentials.accountKey && account !== credentials.accountKey)) {
          return pause(token, '登录账号不一致');
        }
        expectedAccount = account;
        if (!credentials.accountKey && !bindLoginAccount(credentials, account)) {
          if (loadCredentials()?.xCentreToken !== token) return false;
          record('ERR', '未能保存原账号标识，下次继续检查。');
          if (bindingPending !== token) notify('登录信息未能保存', '请检查是否存在未完成的写入，监控会继续尝试。');
          bindingPending = token;
          return;
        }
        bindingPending = undefined;
        verified = token;
      }
      if ([...plan.accounts].some(key => key !== expectedAccount)) {
        record('FAIL', '登录账号与待抢任务不一致');
        notify('登录账号与待抢任务不一致', '请核对待抢任务绑定的账号。');
        return;
      }
      blocked = undefined;
      if (waiting) notify('登录态恢复', '账号和场馆已验证，继续监控。');
      waiting = false;
      record('OK', `${latency}ms`);
      const age = loginAgeMinutes(credentials);
      if (age !== null && age >= LOGIN_WARNING_MINUTES && warned !== token) {
        warned = token;
        notify('登录态风险预警', '本次登录态已观察至少 6 天，目前仍有效。如有预约，请提前检查。');
      }
    } catch (error) {
      if (!pending()) return false;
      if (error instanceof LoginExpiredError) {
        pause(token, '登录态失效', loginAgeMinutes(credentials));
      } else {
        record('ERR', '检查未完成，不能确定登录态是否有效。');
        if (waiting) recoveryFailures++;
        if (waiting ? recoveryFailures === 2 : due > 0) {
          notify('预约前检查未完成', '请检查网络及登录状态，原任务保持不变。');
        }
      }
    }
  }

  while (Date.now() < deadline) {
    const now = Date.now();
    let next = Math.min(now + interval, deadline);
    try {
      const config = loadConfig();
      const plan = checkPlan(now, config.release.tzOffset, checked);
      next = Math.min(next, plan.next);
      if (idle !== !plan.active) {
        idle = !plan.active;
        log(idle ? '无需独立探测，仅检查本地任务。' : '有待开抢任务，按开售时间检查登录态。');
      }
      if (plan.active && (plan.due || waiting || bindingPending)) {
        const complete = plan.covered || (await probe(config.stadiumId, config.release.tzOffset, plan.due)) !== false;
        if (complete && plan.due) {
          checked = plan.due;
          fs.writeFileSync(CHECKED_PATH, String(checked), { mode: 0o600 });
        }
      }
    } catch {
      record('ERR', '本次未能验证登录态，下次继续检查。');
    }
    const wait = next - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
  log(`已达到指定的 ${maxHours} 小时监控时限。`);
}

main().catch(() => {
  console.error('登录态探测失败，请检查本地配置和记录目录。');
  process.exit(1);
});
