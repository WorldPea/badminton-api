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

function importLogin(dir: string, scenario: string) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { createHash } from 'node:crypto';
    import { MtopClient, LoginExpiredError } from './src/mtop.ts';
    import { saveCredentials } from './src/config.ts';
    const scenario = ${JSON.stringify(scenario)};
    const old = { xCentreToken:'private-old', c:'gateway', updatedAt:'2026-01-01T00:00:00Z' };
    if (scenario.startsWith('bound')) old.accountKey = createHash('sha256').update('13800000000').digest('hex');
    if (scenario !== 'first') saveCredentials(old);
    const token = scenario === 'repeat' ? old.xCentreToken : 'private-new';
    const request = { url:'https://h5api.m.taobao.com/h5/test?c=sample', headers:[{ name:'x-centre-token', value:token }] };
    fs.writeFileSync('mock.har',JSON.stringify({log:{entries:[{request,startedDateTime:'2026-02-01T00:00:00Z'}]}}));
    MtopClient.prototype.call = async function(name) {
      const previous = this.credentials.xCentreToken === old.xCentreToken;
      if (name.endsWith('user.my.info')) {
        if (previous && (scenario === 'old-expired' || scenario.startsWith('bound'))) throw new LoginExpiredError('test',['SESSION_EXPIRED']);
        if (!previous && scenario === 'missing') return { data:{} };
        return {data:{mobile:!previous && scenario.endsWith('other') ? '13900001111' : '13800000000'}};
      }
      if (name.endsWith('stadium.detail')) {
        if (scenario === 'no-stadium') return {data:{}};
        if (scenario === 'race') saveCredentials({ ...old, xCentreToken:'other-import' });
        if (scenario === 'offline') throw new Error('private-network');
        return {data:{name:'测试场馆'}};
      }
      throw new Error('不允许调用其他接口');
    };
    process.argv.splice(1,0,'cli.ts','token','--from-har','mock.har');
    await import('./src/cli.ts');
  `], { cwd:dir, encoding:'utf8', timeout:5000 });
}

test('手工导入先核实账号，首次与同账号可保存，重复导入不推迟预警', ctx => {
  for (const scenario of ['first', 'same', 'repeat', 'bound-expired']) {
    const dir = workspace(ctx);
    const r = importLogin(dir, scenario);
    assert.equal(r.status, 0, r.stderr);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'data/credentials.json'), 'utf8'));
    assert.match(saved.accountKey, /^[a-f0-9]{64}$/);
    assert.equal(saved.xCentreToken, scenario === 'repeat' ? 'private-old' : 'private-new');
    if (scenario === 'repeat') assert.equal(saved.updatedAt, '2026-01-01T00:00:00Z');
    assert.doesNotMatch(r.stdout + r.stderr, /private-|13800000000|[a-f0-9]{64}/);
  }
});

test('账号变更、无法核实、场馆失败或并发导入都不能替换已有登录', ctx => {
  for (const scenario of ['other', 'bound-other', 'missing', 'old-expired', 'offline', 'race', 'no-stadium']) {
    const dir = workspace(ctx);
    const r = importLogin(dir, scenario);
    assert.equal(r.status, 1, scenario);
    assert.doesNotMatch(r.stdout + r.stderr, /private-|13800000000|13900001111|[a-f0-9]{64}/);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'data/credentials.json'), 'utf8'));
    assert.equal(saved.xCentreToken, scenario === 'race' ? 'other-import' : 'private-old');
    assert.equal(saved.c, 'gateway');
  }
});

function book(dir: string, scenario: string, ...args: string[]) {
  return spawnSync(process.execPath, ['--input-type=module','-e', `
    import fs from 'node:fs';
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { MtopClient, MtopError } from './src/mtop.ts';
    import { saveCredentials, saveConfig, DEFAULT_CONFIG } from './src/config.ts';
    child.execFileSync = () => {};
    child.spawn = () => ({ unref() {} });
    syncBuiltinESMExports();
    globalThis.fetch = async () => { throw new Error('测试禁止联网'); };
    const scenario = ${JSON.stringify(scenario)};
    saveConfig({ ...DEFAULT_CONFIG, cardPay:true, contactMobile:'13800000000' });
    saveCredentials({ c:'test', xCentreToken:'test' });
    if (scenario === 'log-failure') fs.mkdirSync('data/orders.jsonl');
    const saved = () => fs.existsSync('data/tasks.json') ? JSON.parse(fs.readFileSync('data/tasks.json', 'utf8')) : [];
    MtopClient.prototype.call = async name => {
      console.log('call', name);
      if (name.endsWith('detail')) return {data:{name:'test'}};
      if (name.endsWith('reserve.matrix.price') && scenario === 'switched') saveCredentials({ c:'new', xCentreToken:'new' });
      if (name.endsWith('reserve.matrix.price') && scenario === 'card-disabled') saveConfig(DEFAULT_CONFIG);
      if (name.endsWith('reserve.matrix.price') && scenario === 'cap-lowered') saveConfig({...DEFAULT_CONFIG,maxPrice:10000});
      if (name.endsWith('queryById')) return {data:{order:{orderId:'demo',status: scenario === 'closed' ? 'CLOSED' : 'UNPAID'}}};
      if (name.endsWith('reserve.matrix.price') && scenario === 'page-contract') return { data: {
        records: ['B7','B4'].map(name => ({ name, rowList: [{
          startTime:'14:00',endTime:'16:00',inventory:name==='B4'?1:0,price:50000,commodityId:'sku',pieceId:1,
          reserveId:'slot-'+name,inSell:'AVALIABLE_FOR_SALE',
        }] })),
      } };
      if (name.endsWith('reserve.matrix.price')) return { data: {records: [{name:'B7', rowList:[{
        startTime:'10:00',endTime:'12:00',inventory:1,price:25000,commodityId:'test',pieceId:1,reserveId:'test',inSell:'AVALIABLE_FOR_SALE',
        curUserOrder: scenario === 'existing' ? { status:'UNPAID' } : null
      }]}]}};
      if (name.endsWith('user.my.info')) return {data:scenario === 'no-account' ? {} : {mobile:'13900001111'}};
      if (name.endsWith('optimumDiscountCalculate')) return {data:{discountInOrderDetail:{
        originPrice:25000,discountedPrice:22000,discountItems:[{discountType:'CARDS',code:'test'}],
      }}};
      if (name.endsWith('order.create')) {
        if (saved().some(t => t.accountKey && t.creatingAt && !t.orderId)) console.log('已保存建单标记');
        if (scenario === 'record-failure') fs.mkdirSync('data/tasks.json.tmp');
        if (scenario === 'timeout') throw new Error('建单超时');
        if (scenario === 'taken') throw new MtopError('已售罄', name, ['FAIL_BIZ_PIECE_INVENTORY_NONE']);
        if (scenario === 'page-contract') return {data:{order:{orderId:'private-order-9876',companyId:1,status:'UNPAID',price:50000}},raw:{}};
        return {data:{order:{orderId:'demo',companyId:1,status:'UNPAID',price:25000}}, raw:{}};
      }
      if (name.endsWith('startCardPay')) {
        if (saved().some(t => t.orderId === 'demo')) console.log('已先保存订单');
        if (scenario === 'pay-timeout') throw new Error('支付超时');
        return {data:{status:'PAID',payment:22000}};
      }
      throw new Error('unexpected request');
    };
    process.argv.splice(1,0,'cli.ts','book','--now','--fast','--date','2099-12-19','--courts-needed','1');
    await import('./src/cli.ts');
  `, '--', ...args], { cwd: dir, encoding: 'utf8', timeout: 4000 });
}

test('矩阵 JSON 保留本人订单字段和状态，隐藏原单、手机号和嵌套凭据', ctx => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { MtopClient } from './src/mtop.ts';
    import { saveCredentials } from './src/config.ts';
    saveCredentials({ c: 'test', xCentreToken: 'test' });
    MtopClient.prototype.call = async () => ({ data: { records: [{ name: 'B4', rowList: [
      { price: 50000, curUserOrder: null },
      { price: 50000, curUserOrder: { status: 'UNPAID', orderId: 'private-order',
        mobile: '13800000000', items: [{ token: 'private-login' }] } },
    ] }] } });
    process.argv.splice(1, 0, 'cli.ts', 'matrix', '--date', '2099-12-19', '--json');
    await import('./src/cli.ts');
  `], { cwd: workspace(ctx), encoding: 'utf8', timeout: 4000 });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /private-|13800000000/);
  const [empty, own] = JSON.parse(result.stdout)[0].rowList;
  assert.equal(empty.curUserOrder, null);
  assert.equal(own.price, 50000);
  assert.deepEqual(own.curUserOrder, { status: 'UNPAID', orderId: '***', mobile: '***', items: [{ token: '***' }] });
});

test('命令行只接受显式确认，--now 只查询一次，未授权不扣卡', (ctx) => {
  const dir = workspace(ctx);
  const run = (...args: string[]) => book(dir, 'normal', ...args);
  for (const flag of ['--confirm=false','--max-price=oops','--max-price=1000']) {
    const res = run(flag);
    assert.equal(res.status, 1, flag);
    assert.doesNotMatch(res.stdout, /call mtop/);
  }
  const dry = run();
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.stdout.match(/reserve\.matrix\.price/g)?.length, 1);
  assert.doesNotMatch(dry.stdout, /order\.create|user\.my\.info/);
  assert.equal(fs.existsSync(path.join(dir, 'data/tasks.json')), false);
  const real = run('--confirm');
  assert.equal(real.status, 0, real.stderr);
  assert.match(real.stdout, /order\.create/);
  assert.match(real.stdout, /已保存建单标记/);
  assert.doesNotMatch(real.stdout, /optimumDiscount|startCardPay/);

  const again = run('--confirm');
  assert.equal(again.status, 1);
  assert.match(again.stderr, /已有|核对/);
  assert.doesNotMatch(again.stdout, /stadium\.detail|matrix\.price|order\.create/);
  const afterClose = book(dir, 'closed', '--confirm');
  assert.equal(afterClose.status, 0, afterClose.stderr);
  assert.match(afterClose.stdout, /queryById/);
});

test('与网页同一组场地和上限，命令行只选 B4，保留业务原单但隐藏诊断中的单号', ctx => {
  const dir = workspace(ctx);
  const args = ['--confirm', '--window', '14:00-16:00', '--courts', 'B7,B4', '--max-price'];
  const over = book(dir, 'page-contract', ...args, '500.01');
  assert.equal(over.status, 1);
  assert.doesNotMatch(over.stdout, /call mtop/);
  const result = book(dir, 'page-contract', ...args, '500');
  assert.equal(result.status, 0, result.stderr);
  const [saved] = JSON.parse(fs.readFileSync(path.join(dir, 'data/tasks.json'), 'utf8'));
  assert.equal(saved.maxPrice, 50000);
  assert.equal(saved.bookedCourt, 'B4');
  assert.equal(saved.orderId, 'private-order-9876');
  assert.equal(saved.cardPay, false);
  assert.doesNotMatch(result.stdout + result.stderr + JSON.stringify(saved.logs), /private-order|startCardPay|13800000000/);
});

test('命令行建单遇到无效显式参数时不会回退默认值', ctx => {
  const dir = workspace(ctx);
  for (const flag of ['--date', '--date=2099-02-31', '--courts=,,', '--courts-needed=bad', '--window=10:00-12:00-extra',
    '--days-before=oops', '--days-before=1.5', '--at=oops', '--timeout=NaN', '--timeout=1e308', '--mobile',
    '--window=09:60-11:60', '--window=10:00:59-12:00', '--courts-needed=1.5']) {
    const res = book(dir, 'normal', '--confirm', flag);
    assert.equal(res.status, 1, flag);
    assert.doesNotMatch(res.stdout, /call mtop/, flag);
  }
  assert.equal(book(dir, 'normal', '--confirm').status, 0, '参数错误仍会释放执行权');
});

test('命令行确认后若停用扣卡或收紧原价上限，则停止发单', ctx => {
  const dir = workspace(ctx);
  for (const scenario of ['card-disabled', 'cap-lowered']) {
    const res = book(dir, scenario, '--confirm', '--max-price', '250', '--card-max', '220');
    assert.equal(res.status, 1, scenario);
    assert.match(res.stderr, /配置|上限/);
    assert.doesNotMatch(res.stdout, /order\.create|startCardPay/);
  }
});

test('命令行无法核实账号或已有本人订单时停止，明确场次拒绝不阻止下次授权', ctx => {
  const dir = workspace(ctx);
  for (const scenario of ['no-account', 'existing', 'switched']) {
    const stopped = book(dir, scenario, '--confirm');
    assert.equal(stopped.status, 1, scenario);
    assert.match(stopped.stderr, /账号|已有|本人订单/);
    assert.doesNotMatch(stopped.stdout, /order\.create|startCardPay/);
  }
  const taken = book(dir, 'taken', '--confirm');
  assert.equal(taken.status, 1);
  assert.match(taken.stdout, /已保存建单标记/);
  assert.equal(book(dir, 'normal', '--confirm').status, 0);
});

test('命令行建单超时或支付超时均不重发，新的进程也不得重新建单', async ctx => {
  for (const scenario of ['timeout', 'pay-timeout']) {
    await ctx.test(scenario, t => {
      const dir = workspace(t);
      const res = book(dir, scenario, '--confirm', '--max-price', '250', '--card-max', '220', '--timeout', '2');
      assert.equal(res.stdout.match(/order\.create/g)?.length, 1, res.stderr);
      assert.match(res.stdout, /已保存建单标记/);
      assert.match(res.stdout + res.stderr, /核对/);
      assert.equal(res.stdout.match(/startCardPay/g)?.length ?? 0, scenario === 'timeout' ? 0 : 1);
      if (scenario === 'pay-timeout') assert.match(res.stdout, /已先保存订单/);
      const [saved] = JSON.parse(fs.readFileSync(path.join(dir, 'data/tasks.json'), 'utf8'));
      assert.equal(saved.maxPrice, 25000);
      assert.equal(saved.maxCardPayment, 22000);
      if (scenario === 'timeout') assert.ok(saved.creatingAt && !saved.orderId);
      else assert.ok(saved.orderId === 'demo' && saved.paymentUnknown);
      const again = book(dir, 'normal', '--confirm');
      assert.equal(again.status, 1);
      assert.doesNotMatch(again.stdout, /order\.create|startCardPay/);
    });
  }
});

test('命令行只有单独授权扣卡且报价合规时才可自动支付', ctx => {
  const dir = workspace(ctx);
  for (const args of [['--card-max','220'], ['--confirm','--max-price','200','--card-max','220'], ['--confirm','--card-max','219.99']]) {
    const denied = book(dir, 'normal', ...args);
    assert.equal(denied.status, 1);
    assert.doesNotMatch(denied.stdout, /order\.create|startCardPay/);
  }
  const paid = book(dir, 'normal', '--confirm', '--max-price', '250', '--card-max', '220');
  assert.equal(paid.status, 0, paid.stderr);
  assert.match(paid.stdout, /已先保存订单/);
  assert.equal(paid.stdout.match(/startCardPay/g)?.length, 1);
});

test('命令行建单后订单日志写入失败，明确提示核对并阻止再次建单', ctx => {
  const dir = workspace(ctx);
  const res = book(dir, 'log-failure', '--confirm');
  assert.equal(res.status, 1);
  assert.match(res.stderr, /已建单.*核对/);
  assert.doesNotMatch(res.stderr, /EISDIR|orders\.jsonl/);
  assert.equal(res.stdout.match(/order\.create/g)?.length, 1);
  const retry = book(dir, 'normal', '--confirm');
  assert.equal(retry.status, 1);
  assert.doesNotMatch(retry.stdout, /order\.create/);
});

test('命令行保存订单号失败时停止扣款，旧的在途标记仍保护原单', ctx => {
  const dir = workspace(ctx);
  const res = book(dir, 'record-failure', '--confirm', '--card-max', '220');
  assert.equal(res.status, 1);
  assert.match(res.stderr, /核对/);
  assert.match(res.stdout, /已保存建单标记/);
  assert.doesNotMatch(res.stdout, /startCardPay/);
  const [task] = JSON.parse(fs.readFileSync(path.join(dir, 'data/tasks.json'), 'utf8'));
  assert.ok(task.creatingAt && !task.orderId);
  fs.rmdirSync(path.join(dir, 'data/tasks.json.tmp'));
  const retry = book(dir, 'normal', '--confirm');
  assert.equal(retry.status, 1);
  assert.doesNotMatch(retry.stdout, /order\.create|startCardPay/);
});

function cancel(dir: string, kind: string | { status: string; orderId?: unknown }, ...args: string[]) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { MtopClient } from './src/mtop.ts';
      import { saveCredentials, saveConfig, DEFAULT_CONFIG } from './src/config.ts';
      process.env.PATH = '';
      globalThis.fetch = async () => { throw new Error('测试禁止联网'); };
      saveConfig(DEFAULT_CONFIG);
      saveCredentials({ c: 'test', xCentreToken: 'test', altySsoToken: 'test' });
      const scenario = ${JSON.stringify(kind)};
      const items = ['s1','s2'].map(subOrderId => ({ subOrderId, refundMoney: 10000, refundStatus: 'NONE' }));
      let queries = 0;
      MtopClient.prototype.call = async name => {
        if (name.endsWith('queryById')) {
          console.log('queryById');
          queries++;
          const order = typeof scenario === 'object' ? scenario : {
            orderId: scenario === 'switched' && queries > 1 ? 'other-mock' : 'mock',
            status: scenario === 'unpaid' ? 'UNPAID' : 'PAID',
          };
          return { data: { order: { ...order, subOrders: items } } };
        }
        if (name.endsWith('getRefundMoneyByBooking')) { console.log('preview'); return { data: { result: items } }; }
        if (name.endsWith('order.close')) { console.log('closeOrder'); return { data: { result: true } }; }
        if (!name.endsWith('startRefund')) throw new Error('unexpected request');
        console.log('startRefund');
        const result = items.map(({ subOrderId }) => ({ subOrderId, refundId: 'r' + subOrderId, amount: 10000, status: 'PROCESSING', refundMethod: 'ORIGIN' }));
        if (scenario === 'partial') result.pop();
        if (scenario === 'failed') result[1].status = 'FAILED';
        return { data: { result } };
      };
      process.argv.splice(1, 0, 'cli.ts', 'cancel', '--id', 'mock');
      await import('./src/cli.ts');
    `, '--', ...args], { cwd: dir, encoding: 'utf8', timeout: 4000 });
}

const confirmed = ['--refund', 's2:10000', '--refund', 's1:10000'];

test('命令行取消和退款先核对完整订单号，缺失、串单或类型不符都只查一次', ctx => {
  const dir = workspace(ctx);
  for (const status of ['UNPAID', 'PAID']) {
    for (const orderId of [undefined, 'other-mock', 'mock ', ['mock']]) {
      const res = cancel(dir, { status, orderId }, ...(status === 'PAID' ? confirmed : []));
      assert.equal(res.status, 1, res.stderr);
      assert.match(res.stderr, /订单号.*核对/);
      assert.doesNotMatch(res.stderr, /mock/);
      assert.equal(res.stdout.trim(), 'queryById');
    }
  }
});

test('命令行退款已受理后查到别的订单，不展示错误状态或重发申请', ctx => {
  const res = cancel(workspace(ctx), 'switched', ...confirmed);
  assert.equal(res.status, 1);
  assert.equal(res.stdout.match(/startRefund/g)?.length, 1);
  assert.equal(res.stdout.match(/queryById/g)?.length, 2);
  assert.doesNotMatch(res.stdout, /子订单退款状态/);
  assert.match(res.stderr, /核对.*不要重复提交/);
  assert.doesNotMatch(res.stderr, /mock|未申请退款/);
});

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

test('命令行预约仅在开启记录且核实登录账号后保存本次摘要，未知不重试、无上限或授权落入摘要', ctx => {
  for (const scenario of ['normal','timeout','taken']) {
    const dir = workspace(ctx);
    const file = path.join(dir, 'data/episodes.local.json');
    const init = spawnSync(process.execPath, ['--input-type=module','-e',`
      import { createHash } from 'node:crypto';
      import { DEFAULT_CONFIG } from './src/config.ts';
      import { preferenceKey } from './src/modules/badminton/agent/preferenceStore.ts';
      import { createEpisodeStore } from './src/modules/badminton/agent/episodeStore.ts';
      const account = createHash('sha256').update('13900001111').digest('hex');
      createEpisodeStore().manage(preferenceKey(account, DEFAULT_CONFIG), '', 'enable', true);
    `], { cwd:dir,encoding:'utf8' });
    assert.equal(init.status, 0, init.stderr);
    const result = book(dir, scenario, '--confirm','--window','10:00-12:00','--courts','B7','--max-price','250');
    assert.equal(result.status, scenario === 'normal' ? 0 : 1);
    assert.equal(result.stdout.match(/trade.order.create/g)?.length, 1);
    const raw = fs.readFileSync(file,'utf8');
    const [profile] = Object.values(JSON.parse(raw).profiles) as any[];
    assert.equal(profile.entries.length, 1);
    assert.equal(profile.entries[0].reason, scenario === 'normal' ? 'ordered' : scenario === 'taken' ? 'taken' : 'unknown');
    assert.doesNotMatch(raw, /demo|13900001111|orderId|mobile|cardPay|maxPrice|fast|confirm/);
  }
});
