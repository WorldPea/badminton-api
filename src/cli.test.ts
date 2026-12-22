import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

function workspace(ctx: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'court-cli-'));
  ctx.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(path.dirname(fileURLToPath(import.meta.url)), path.join(dir, 'src'), {
    recursive: true, filter: f => !f.endsWith('.test.ts'),
  });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  return dir;
}

test('命令行只接受显式确认，--now 只查询一次，未授权不扣卡', (ctx) => {
  const dir = workspace(ctx);
  const run = (...args: string[]) => spawnSync(process.execPath, ['--input-type=module','-e', `
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { MtopClient } from './src/mtop.ts';
    import { saveCredentials, saveConfig, DEFAULT_CONFIG } from './src/config.ts';
    child.execFileSync = () => {};
    child.spawn = () => ({ unref() {} });
    syncBuiltinESMExports();
    saveConfig({ ...DEFAULT_CONFIG, cardPay:true, contactMobile:'13800000000' });
    saveCredentials({ c:'test', xCentreToken:'test' });
    MtopClient.prototype.call = async name => {
      console.log('call', name);
      if (name.endsWith('detail')) return {data:{name:'test'}};
      if (name.endsWith('reserve.matrix.price')) return { data: {records: [{name:'B7', rowList:[{
        startTime:'10:00',endTime:'12:00',inventory:1,price:25000,commodityId:'test',pieceId:1,reserveId:'test',inSell:'AVALIABLE_FOR_SALE'
      }]}]}};
      if (name.endsWith('order.create')) return {data: {order:{orderId:'demo',status:'UNPAID',price:25000}}, raw:{}};
      if (name.endsWith('user.my.info')) return {data:{}};
      throw new Error('unexpected request');
    };
    process.argv.splice(1,0,'cli.ts','book','--now','--fast','--courts-needed','1');
    await import('./src/cli.ts');
  `, '--', ...args], { cwd: dir, encoding: 'utf8', timeout: 4000 });
  for (const flag of ['--confirm=false','--max-price=oops','--max-price=1000']) {
    const res = run(flag);
    assert.equal(res.status, 1, flag);
    assert.doesNotMatch(res.stdout, /call mtop/);
  }
  const dry = run();
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.stdout.match(/reserve\.matrix\.price/g)?.length, 1);
  assert.doesNotMatch(dry.stdout, /order\.create/);
  const real = run('--confirm');
  assert.equal(real.status, 0, real.stderr);
  assert.match(real.stdout, /order\.create/);
  assert.doesNotMatch(real.stdout, /optimumDiscount|startCardPay/);
});

function cancel(dir: string, kind: string, ...args: string[]) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { MtopClient } from './src/mtop.ts';
      import { saveCredentials, saveConfig, DEFAULT_CONFIG } from './src/config.ts';
      process.env.PATH = '';
      globalThis.fetch = async () => { throw new Error('测试禁止联网'); };
      saveConfig(DEFAULT_CONFIG);
      saveCredentials({ c: 'test', xCentreToken: 'test', altySsoToken: 'test' });
      const items = ['s1','s2'].map(subOrderId => ({ subOrderId, refundMoney: 10000, refundStatus: 'NONE' }));
      MtopClient.prototype.call = async name => {
        if (name.endsWith('queryById')) return { data: { order: { status: '${kind}' === 'unpaid' ? 'UNPAID' : 'PAID', subOrders: items } } };
        if (name.endsWith('getRefundMoneyByBooking')) return { data: { result: items } };
        if (name.endsWith('order.close')) { console.log('closeOrder'); return { data: { result: true } }; }
        if (!name.endsWith('startRefund')) throw new Error('unexpected request');
        console.log('startRefund');
        const result = items.map(({ subOrderId }) => ({ subOrderId, refundId: 'r' + subOrderId, amount: 10000, status: 'PROCESSING', refundMethod: 'ORIGIN' }));
        if ('${kind}' === 'partial') result.pop();
        if ('${kind}' === 'failed') result[1].status = 'FAILED';
        return { data: { result } };
      };
      process.argv.splice(1, 0, 'cli.ts', 'cancel', '--id', 'mock');
      await import('./src/cli.ts');
    `, '--', ...args], { cwd: dir, encoding: 'utf8', timeout: 4000 });
}

const confirmed = ['--refund', 's2:10000', '--refund', 's1:10000'];

test('命令行取消和退款意图分开，退款必须确认全部子单与每笔金额', ctx => {
  const dir = workspace(ctx);
  const close = cancel(dir, 'unpaid');
  assert.equal(close.status, 0, close.stderr);
  assert.equal(close.stdout.match(/closeOrder/g)?.length, 1);
  const paid = cancel(dir, 'complete');
  assert.equal(paid.status, 1);
  assert.match(paid.stderr, /已支付.*未申请退款.*--refund/);
  assert.doesNotMatch(paid.stdout, /startRefund|closeOrder/);
  for (const [kind, ...args] of [['unpaid', ...confirmed], ['complete', '--refund'], ['complete', '--refund=false'],
    ['complete', '--refund', 's1:10000'], ['complete', '--refund', 's1:9000', '--refund', 's2:11000'],
    ['complete', '--refund', 's1:10000', '--refund', 's1:10000']]) {
    const res = cancel(dir, kind, ...args);
    assert.equal(res.status, 1);
    assert.doesNotMatch(res.stdout, /startRefund|closeOrder/);
  }
});

test('命令行退款失败或缺笔时只发一次，退出并提示核对，不打印受理或合计成功', ctx => {
  const dir = workspace(ctx);
  for (const kind of ['failed', 'partial', 'complete']) {
    const res = cancel(dir, kind, ...confirmed);
    assert.equal(res.stdout.match(/startRefund/g)?.length, 1, res.stderr);
    if (kind === 'complete') {
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.match(/退款已受理/g)?.length, 2);
    } else {
      assert.equal(res.status, 1, kind);
      assert.match(res.stderr, /核对.*不要重复提交/);
      assert.doesNotMatch(res.stdout, /退款已受理|合计申请退款/);
    }
  }
});
