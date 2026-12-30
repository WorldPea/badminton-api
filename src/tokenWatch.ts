import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createApi } from './api.ts';
import {
  bindLoginAccount, DATA_DIR, loadConfig, loadCredentials, loginAgeMinutes, loginObservedAt, LOGIN_WARNING_MINUTES, renewGateway,
} from './config.ts';
import { bookingAccountKey } from './domain.ts';
import { LoginExpiredError, MtopClient, type Credentials } from './mtop.ts';
import { fetchTransport } from './transport.ts';
import type { Task } from './scheduler.ts';
import { addDays, beep, dateFromMs, epochOf, log, notify } from './util.ts';
import { redact } from './core/diagnostics.ts';

/**
 * 常驻检查本地任务。挂单、最后五分钟的预检和捡漏由网页服务负责。
 *
 *   node src/tokenWatch.ts --interval 300 --max-hours 12
 *   node src/tokenWatch.ts --observe
 *   node src/tokenWatch.ts --stop-observation
 *   node src/tokenWatch.ts --report
 */

const LOG_PATH = path.join(DATA_DIR, 'token-life.log');
const TASKS_PATH = path.join(DATA_DIR, 'tasks.json');
const CHECKED_PATH = path.join(DATA_DIR, 'token-watch.last');
const OBSERVATION_PATH = path.join(DATA_DIR, 'token-observation.json');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const OBSERVATION_TIMEOUT = 5000;
const MERGE_WINDOW = 5 * MINUTE;

function checkPlan(now: number, zone: string, checked: number) {
  const tasks: Task[] = fs.existsSync(TASKS_PATH) ? JSON.parse(fs.readFileSync(TASKS_PATH, 'utf8')) : [];
  if (!Array.isArray(tasks)) throw new Error('任务文件格式错误');
  let active = false;
  let covered = false;
  let busy = false;
  let due = 0;
  let next = Infinity;
  const accounts = new Set<string>();
  for (const task of tasks) {
    if (task?.status === 'running' || (task?.status === 'waiting' &&
        (task.immediate || task.creatingAt || Math.abs(task.releaseAt - now) <= 5 * MINUTE + OBSERVATION_TIMEOUT))) busy = true;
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
  return { active, covered, busy, due, next, accounts };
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

const observationStatus = {
  active: '观察中', completed: '观察期结束', expired: '登录态失效', changed: '登录态已更换或移除',
  mismatch: '登录账号不一致', rejected: '登录被拒，过期原因未确认', stopped: '已手动停止',
};
type Observation = {
  session: string;
  since: number;
  next: number;
  status: keyof typeof observationStatus;
  renewals: number;
  lastOk?: number;
  expiredAt?: number;
};
type Sample = {
  token?: string;
  result: 'ok' | 'expired' | 'rejected' | 'mismatch' | 'error' | 'skipped';
  renewals: number;
};

function rejection(error: LoginExpiredError) {
  return error.ret.some(code => code.split('::', 1)[0] === 'FAIL_BIZ_SESSION_EXPIRED') ? 'expired' : 'rejected';
}

// 只跟踪本次登录。更新网关令牌不换观察对象，也不将可用的登录凭据写入进度文件。
function sessionId(credentials: Credentials) {
  return createHash('sha256').update(credentials.xCentreToken).update('\0').update(credentials.accountKey ?? '').digest('hex');
}

function nextCheck(since: number, now: number) {
  const step = now < since + 5 * DAY ? DAY : 2 * HOUR;
  return since + (Math.floor((now - since) / step) + 1) * step;
}

function readObservation(): Observation | undefined {
  if (!fs.existsSync(OBSERVATION_PATH)) return;
  const s = JSON.parse(fs.readFileSync(OBSERVATION_PATH, 'utf8')) as Observation;
  if (!s || !Object.hasOwn(observationStatus, s.status) || !/^[a-f0-9]{64}$/.test(s.session) ||
      !Number.isSafeInteger(s.since) || !Number.isSafeInteger(s.next) || !Number.isSafeInteger(s.renewals) ||
      s.next <= s.since || s.next > s.since + 8 * DAY) throw new Error('观察进度无效');
  return s;
}

function saveObservation(s: Observation) {
  const tmp = `${OBSERVATION_PATH}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(s) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, OBSERVATION_PATH);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function observationSummary(s: Observation) {
  const parts = [observationStatus[s.status], '首次观察 ' + stamp(new Date(s.since)),
    `监控收到网关换新 ${s.renewals} 次`];
  if (s.lastOk) parts.push('最近有效 ' + stamp(new Date(s.lastOk)));
  if (s.expiredAt) parts.push('首次检测失效 ' + stamp(new Date(s.expiredAt)),
    `检测时已观察 ${((s.expiredAt - s.since) / HOUR).toFixed(1)} 小时`);
  if (s.status === 'active') parts.push('下次计划 ' + stamp(new Date(s.next)), '截止 ' + stamp(new Date(s.since + 8 * DAY)));
  return '临时观察 · ' + parts.join(' · ');
}

function configureObservation(stop: boolean) {
  const previous = readObservation();
  if (stop) {
    if (previous?.status === 'active') saveObservation({ ...previous, status: 'stopped' });
    console.log('临时观察已关闭，按任务检查不受影响。');
    return;
  }
  const credentials = loadCredentials();
  const now = Date.now();
  const since = credentials && loginObservedAt(credentials, now);
  if (!credentials?.accountKey || since == null || now >= since + 8 * DAY) {
    console.error('无法开始观察，请确认原账号已绑定、登录态首次观察时间有效且未满 8 天。');
    process.exitCode = 1;
    return;
  }
  const session = sessionId(credentials);
  if (previous?.session === session && previous.status !== 'stopped') {
    console.log(observationSummary(previous));
    return;
  }
  const s: Observation = { session, since, next: nextCheck(since, now), status: 'active', renewals: 0 };
  saveObservation(s);
  console.log(observationSummary(s));
}

async function report(): Promise<void> {
  try {
    const observation = readObservation();
    if (observation) console.log(observationSummary(observation));
  } catch {
    console.log('临时观察进度无法读取，请检查进度文件。');
  }
  if (!fs.existsSync(LOG_PATH)) {
    console.log('还没有记录');
    return;
  }
  const lines = fs.readFileSync(LOG_PATH, 'utf8').trim().split('\n');
  console.log(lines.slice(-10).map(redact).join('\n'));
  const ok = lines.filter((l) => /\sOK\s/.test(l)).length;
  const fail = lines.filter((l) => /\sFAIL\s/.test(l)).length;
  console.log(`\n共 ${lines.length} 次探测：OK ${ok}，FAIL ${fail}`);
}

async function main(): Promise<void> {
  if (process.argv.includes('--report')) return report();
  if (process.argv.includes('--stop-observation')) return configureObservation(true);
  if (process.argv.includes('--observe')) return configureObservation(false);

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
  let memoryGateway: { token: string; original: string; current: string } | undefined;
  let observing: string | undefined;
  let observationError = false;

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

  async function probe(stadiumId: number, zone: string, due: number, sample: Sample) {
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
    sample.token = token;
    sample.result = 'error';
    const renew = renewGateway(credentials);
    const client = new MtopClient(credentials, { onRenew: c => { sample.renewals++; renew(c); } });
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
          sample.result = 'mismatch';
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
        sample.result = 'mismatch';
        record('FAIL', '登录账号与待抢任务不一致');
        notify('登录账号与待抢任务不一致', '请核对待抢任务绑定的账号。');
        return;
      }
      blocked = undefined;
      if (waiting) notify('登录态恢复', '账号和场馆已验证，继续监控。');
      waiting = false;
      sample.result = 'ok';
      record('OK', `${latency}ms`);
      const age = loginAgeMinutes(credentials);
      if (age !== null && age >= LOGIN_WARNING_MINUTES && warned !== token) {
        warned = token;
        notify('登录态风险预警', '本次登录态已观察至少 6 天，目前仍有效。如有预约，请提前检查。');
      }
    } catch (error) {
      if (!pending()) return false;
      if (error instanceof LoginExpiredError) {
        sample.result = rejection(error);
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

  async function observeAccount(credentials: Credentials, sample: Sample) {
    const { xCentreToken: token, c: original, accountKey } = credentials;
    if (!accountKey) return 'mismatch';
    // 只查本人信息。网关换新留在内存，建连和一次只读重试共用超时。
    const c = memoryGateway?.token === token && memoryGateway.original === original ? memoryGateway.current : original;
    const signal = AbortSignal.timeout(OBSERVATION_TIMEOUT);
    const client = new MtopClient({ ...credentials, c }, {
      transport: (url, req) => fetchTransport(url, { ...req, signal }),
      onRenew: current => {
        sample.renewals++;
        memoryGateway = { token, original, current };
      },
    });
    try {
      const account = await bookingAccountKey(createApi(client));
      return account === accountKey ? 'ok' : 'mismatch';
    } catch (error) {
      return error instanceof LoginExpiredError ? rejection(error) : 'error';
    }
  }

  async function observe(now: number, skip: boolean, sample: Sample) {
    const s = readObservation();
    if (s?.status !== 'active') {
      memoryGateway = undefined;
      observing = undefined;
      return Infinity;
    }
    if (observing !== s.session) {
      observing = s.session;
      log(observationSummary(s));
    }
    const credentials = loadCredentials();
    const end = s.since + 8 * DAY;
    const due = s.next <= now;
    const taskProbe = sample.token !== undefined;
    if (!credentials || sessionId(credentials) !== s.session) {
      s.status = 'changed';
    } else if (now > end + MERGE_WINDOW) {
      s.status = 'completed';
    } else if (!due && !taskProbe) {
      return s.next;
    } else if (taskProbe && sample.token !== credentials.xCentreToken) {
      return Infinity;
    } else if (!taskProbe && nextCheck(s.since, now) <= now + MERGE_WINDOW) {
      // 唤醒时下个节点就在眼前，只保留下个节点，不先补发过期的那一次。
      s.next = nextCheck(s.since, now);
      saveObservation(s);
      return s.next;
    } else if (!taskProbe && !skip) {
      // 先登记本节点，避免进程在请求途中重启或写盘失败时反复发送。
      const reserved = { ...s, next: Math.min(nextCheck(s.since, now), end) };
      if (now >= end) reserved.status = 'completed';
      saveObservation(reserved);
      sample.result = await observeAccount(credentials, sample);
      const latest = readObservation();
      if (latest?.status !== reserved.status || latest.session !== s.session || latest.next !== reserved.next) return Infinity;
      const current = loadCredentials();
      if (!current || sessionId(current) !== s.session) s.status = 'changed';
    }

    const time = Date.now();
    if (s.status === 'active') {
      s.renewals += sample.renewals;
      if (sample.result === 'ok') s.lastOk = time;
      if (sample.result === 'mismatch' || sample.result === 'rejected') s.status = sample.result;
      if (sample.result === 'expired') {
        s.status = 'expired';
        s.expiredAt = time;
      }
      const through = taskProbe ? time + MERGE_WINDOW : time;
      if (through >= end && s.status === 'active') s.status = 'completed';
      if (s.next <= through && s.status === 'active') s.next = nextCheck(s.since, through);
    }
    saveObservation(s);
    const summary = `已观察 ${((time - s.since) / HOUR).toFixed(1)} 小时，网关换新 ${sample.renewals} 次`;
    if (s.status === 'changed' || sample.result === 'skipped') {
      log(s.status === 'active' ? '临时观察跳过任务执行时段。' : observationSummary(s));
    } else if (taskProbe) {
      log(`临时观察复用任务检查，${summary}。`);
    } else {
      const result = sample.result === 'ok' ? '账号有效' : sample.result === 'error' ? '检查未完成' : observationStatus[sample.result];
      const status = sample.result === 'ok' ? 'OK' : sample.result === 'error' ? 'ERR' : 'FAIL';
      record(status, `临时观察（查本人信息）${result}，${summary}`);
      if (status === 'FAIL') {
        beep();
        notify(result, `${summary}。临时观察已停止，请核对登录状态。`);
      }
    }
    if (s.status !== 'active') memoryGateway = undefined;
    return s.status === 'active' ? s.next : Infinity;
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
        log(idle ? '暂无待开抢任务，继续检查本地计划。' : '有待开抢任务，按开售时间检查登录态。');
      }
      const sample: Sample = { result: 'skipped', renewals: 0 };
      const taskCheck = plan.active && (plan.due || waiting || bindingPending);
      if (taskCheck) {
        const complete = plan.covered || (await probe(config.stadiumId, config.release.tzOffset, plan.due, sample)) !== false;
        if (complete && plan.due) {
          checked = plan.due;
          fs.writeFileSync(CHECKED_PATH, String(checked), { mode: 0o600 });
        }
      }
      const skip = plan.busy || plan.covered || !!taskCheck || plan.next - now <= MERGE_WINDOW;
      try {
        next = Math.min(next, await observe(now, skip, sample));
        observationError = false;
      } catch {
        if (!observationError) log('临时观察未完成，请检查进度文件及登录信息。按任务检查不受影响。');
        observationError = true;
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
