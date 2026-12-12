import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

test('命令行只接受显式确认，--now 只查询一次，未授权不扣卡', (ctx) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'court-cli-'));
  ctx.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(path.dirname(fileURLToPath(import.meta.url)), path.join(dir, 'src'), {
    recursive: true, filter: f => !f.endsWith('.test.ts'),
  });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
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
