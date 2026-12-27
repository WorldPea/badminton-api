import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_PATH, DATA_DIR, DEFAULT_CONFIG } from './config.ts';
import { interruptedExecution } from './executionOwner.ts';
import { recoveryAction, Scheduler, type Task } from './scheduler.ts';
import { isFlexPlan } from './select.ts';
import { formatMs } from './shared/time.ts';

function reviewState(t: Task) {
  const active = t.status === 'waiting' || t.status === 'running';
  const action = recoveryAction(t);
  if (action === 'order') return !t.orderClosed && (active || t.paymentUnknown) ? '支付待核对，不重放' : undefined;
  if (action === 'unknown') return t.paymentUnknown ? '支付待核对，不重放' : '建单待核对，不重放';
  if (t.status === 'failed' && t.message?.startsWith('取消未确认')) return '取消未确认';
  if (!active) return;
  if (action === 'interrupted' || action === 'unbound') return '已中断，不重放';
  if (action === 'expired') return '时间无效或已错过窗口，不补发';
  return t.confirm ? '重启后可自动建单' : '重启后只探路';
}

function describe(task: Task, tz: string) {
  const at = task.mode === 'watch' ? task.until : task.releaseAt;
  const when = (task.mode === 'watch' ? '捡漏截止 ' : '开抢 ') + (at && Number.isFinite(at) ? formatMs(at, tz) : '未知');
  const plan = task.plan.choices?.map(c => c.window.join('-') + ' ' + c.courts.join('/')).join(' → ') ??
    [task.plan.windows.map(w => w.join('-')).join('、'), task.plan.courts.join('、'),
      isFlexPlan(task.plan) ? '优先两块，允许一块兜底，单块限额减半' : task.plan.courtsNeeded + ' 块'].join(' ');
  const payment = task.cardPay
    ? `扣卡上限 ${task.maxCardPayment ? task.maxCardPayment / 100 + ' 元' : '缺失'}，${task.allowFullPrice ? '可按原价建单' : '不回退原价'}`
    : '不扣卡';
  return [reviewState(task), task.date, when, plan, task.plan.zoneFirst && '分区优先', task.fast && '极速',
    `原价上限 ${task.maxPrice / 100} 元`, payment].filter(Boolean).join(' · ').replace(/\d{11,}/g, '***');
}

/** 仅输出核对需要的选场条件，不打印账号、手机号、订单、原始日志。 */
function review(args: string[]) {
  const previous = interruptedExecution();
  const file = path.join(DATA_DIR, 'tasks.json');
  const snapshot = () => createHash('sha256').update(previous.file)
    .update(fs.existsSync(CONFIG_PATH) ? fs.readFileSync(CONFIG_PATH) : '')
    .update(fs.existsSync(file) ? fs.readFileSync(file) : '').digest('hex').slice(0, 16);
  const version = snapshot();
  const scheduler = new Scheduler({ restore: false, getApi: () => { throw new Error('核对期间禁止访问场馆'); } });
  const rows = scheduler.list().filter(t => reviewState(t));
  if (!args.length) {
    const tz = fs.existsSync(CONFIG_PATH) ? JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')).release?.tzOffset : DEFAULT_CONFIG.release.tzOffset;
    console.log('前一个执行者已退出。请核对以下任务与小程序原订单。未启动调度。');
    rows.forEach((task, i) => console.log(`${i + 1}. ${describe(task, tz)}`));
    if (!rows.length) console.log('没有待恢复或待核对的任务。');
    console.log('不想恢复的任务请追加 --cancel 序号，可重复指定。确认后其余有效任务将在下次启动时恢复。');
    console.log(`核对无误后运行 node src/reviewExecution.ts --confirm ${version}`);
    return;
  }
  if (args[0] !== '--confirm' || args[1] !== version) throw new Error('核对版本不符，请重新核对。');
  const cancelled = new Set<Task>();
  for (let i = 2; i < args.length; i += 2) {
    const task = rows[Number(args[i + 1]) - 1];
    if (args[i] !== '--cancel' || !task || !/^[1-9]\d*$/.test(args[i + 1]) ||
        task.orderId || recoveryAction(task) === 'unknown' || task.immediate ||
        !(task.status === 'waiting' || task.status === 'running' || task.message?.startsWith('取消未确认'))) {
      throw new Error('取消序号无效或涉及未决订单，未解除保护。');
    }
    cancelled.add(task);
  }
  if (snapshot() !== version) throw new Error('任务已变，请重新核对。');
  const owner = previous.claim();
  for (const task of cancelled) scheduler.cancel(task.id);
  owner.release();
  console.log(`复核完成，已取消 ${cancelled.size} 个任务。未启动调度，请手动启动服务。`);
}

try {
  review(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error && !('path' in error) && !(error instanceof SyntaxError)
    ? error.message : '无法核对执行标记或任务文件，请检查服务状态和数据目录。');
  process.exitCode = 1;
}
