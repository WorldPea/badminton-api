import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { MatrixCourt } from './api.ts';
import { LoginExpiredError } from './mtop.ts';
import { monitor, snapshot, type PreopenSample } from './preopen.ts';

function courts(): MatrixCourt[] {
  const names = ['A1','A2','A3','A4','A5','A6','A7','A8','A9','A10','B1','B2','B3','B4','B5','B6','B7','V1','V2','V3'];
  return names.map(name => ({ name, capacity: 6, rowList: Array.from({ length: 8 }, (_, i) => ({
    startTime: (10+i)+':00', endTime: (11+i)+':00', inventory: 1, price: 12500, originPrice: 12500,
    pieceId: i, reserveId: 'private-' + name + i, commodityId: 'private-sku', mergedCells: 1,
    inSell: 'NO_AVALIABLE_FOR_SALE', lock: false, overdue: false, curUserOrder: null,
  })) }));
}

test('未开售时完整记录 20 块场的小时库存，候选仅包含常用 12 块', () => {
  const matrix = courts();
  const result = snapshot(matrix);
  assert.equal(result.status, 'ok');
  assert.equal(Object.keys(result.rows!).length, 20);
  assert.equal(result.rows?.B7, '11111111');
  assert.equal(Object.values(result.candidates!).flat().length, 48);
  matrix[16].rowList[4].inventory = 0;
  matrix[15].rowList[5].lock = true;
  matrix[14].rowList[4].curUserOrder = { orderId: 'private-order' };
  const changed = snapshot(matrix);
  assert.equal(changed.inventory?.B7, '11110111');
  assert.equal(changed.rows?.B6, '11111L11');
  assert.equal(changed.inventory?.B6, '11111111');
  assert.equal(changed.rows?.B5, '1111M111');
  assert.deepEqual(changed.candidates?.['14:00'], ['B4','B3','B2','A7','A6','A5','A4','A3','A2']);
  assert.doesNotMatch(JSON.stringify(changed), /private|orderId|reserveId/);
});

test('缺场、重复格和异常库存不作为有效样本，提前开售不再采集', () => {
  const matrix = courts();
  assert.equal(snapshot(matrix.slice(1)).status, 'incomplete');
  matrix[16].rowList[4].inventory = -1;
  assert.equal(snapshot(matrix).status, 'incomplete');
  matrix[16].rowList[4].inventory = 1;
  matrix[16].rowList.push(matrix[16].rowList[4]);
  assert.equal(snapshot(matrix).status, 'incomplete');
  matrix[16].rowList.pop();
  for (const c of matrix) for (const r of c.rowList) r.inSell = 'AVALIABLE_FOR_SALE';
  assert.equal(snapshot(matrix).status, 'open');
});

const days = ['2026-12-26', '2026-12-27'];
const at = (s:string) => Date.parse('2026-12-'+s+':00+08:00');
const journal = (dir:string, dates:string[]) => path.join(dir, dates.join('_') + '.jsonl');
const entries = (file:string):PreopenSample[] => fs.existsSync(file) ?
  fs.readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)) : [];
const createDir = (ctx: { after: (f:()=>void)=>void }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preopen-test-'));
  ctx.after(()=>fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('两个目标串行采集，各自开售独立停用，避开每天预约时段且重启不补发', async ctx => {
  const dir = createDir(ctx);
  let time = at('20T06:54');
  const requests: [string,number][] = [];
  let busy = false;
  const run = () => monitor(days, dir, async date => {
    assert.equal(busy,false);
    busy = true;
    requests.push([date,time]);
    await Promise.resolve();
    busy = false;
    return courts();
  }, () => time, async ms => {
    assert.ok(ms > 0 && ms <= 15*60000);
    time += ms;
    assert.ok(time <= at('21T07:00'));
  });
  await run();
  assert.deepEqual(requests.filter(([d])=>d===days[0]), [[days[0],at('20T06:54')]]);
  assert.ok(requests.some(([d,t])=>d===days[1] && t===at('21T06:54')));
  assert.ok(requests.every(([,t])=>t<at('20T06:55') || t>=at('20T07:03') && t<at('21T06:55')));
  const file = journal(dir,days);
  const rows = entries(file);
  assert.equal(rows.filter(s=>s.status==='open').length,2);
  assert.equal(rows.filter(s=>s.status==='ok').length, requests.length);
  assert.equal(fs.statSync(file).mode & 0o777,0o600);
  assert.equal(fs.statSync(file.replace('.jsonl','.md')).mode & 0o777,0o600);
  await run();
  assert.deepEqual(entries(file),rows);
});

test('登录过期、网络失败和缺页保留观测缺口，恢复后仅写脱敏字段', async ctx => {
  const dir = createDir(ctx);
  let time = at('20T05:39');
  let calls = 0;
  await monitor([days[0]], dir, async () => {
    if (++calls===1) throw new LoginExpiredError('test',['private-session']);
    if (calls===2) throw new Error('private-token');
    if (calls===3) return [];
    return courts();
  }, () => time, async ms => {time += ms;});
  const file = journal(dir,[days[0]]);
  const records = entries(file);
  assert.deepEqual(records.slice(0,4).map(s=>s.status),['login','error','incomplete','ok']);
  assert.equal(records[1].sent-records[0].sent,15*60000);
  assert.equal(records.at(-1)?.status,'open');
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),/private/);
});

test('进程恢复时不补发已采轮次，唤醒过了开售即停', async ctx => {
  const dir = createDir(ctx);
  const targets = [days[0]];
  const file = journal(dir,targets);
  const releaseAt = at('20T07:00');
  const sent = at('20T06:53');
  fs.writeFileSync(file,JSON.stringify({date:days[0], sent, received:sent+300, releaseAt, status:'error'})+'\n');
  let time = sent+1000;
  const reads:number[] = [];
  await monitor(targets,dir,async () => { reads.push(time); return courts(); },
    ()=>time,async () => {time=releaseAt+300000;});
  assert.deepEqual(reads,[]);
  assert.equal(entries(file).at(-1)?.status,'open');
});

test('首次启动正值预约时静默，晚到的已开售响应不能计为提前占用', async ctx => {
  const dir = createDir(ctx);
  const targets = [days[0]];
  const release = at('20T07:00');
  let t = at('19T06:57');
  const calls:number[] = [];
  await monitor(targets,dir,async () => {calls.push(t); t=release+1000;return courts();},
    ()=>t,async ms=>{t+=ms;});
  assert.equal(calls.length,1);
  assert.ok(calls[0] >= at('19T07:03'));
  assert.equal(entries(journal(dir,targets)).at(-1)?.status,'open');
  assert.equal(entries(journal(dir,targets)).filter(e=>e.status==='ok').length,0);
});

test('无货格即使不再返回订场标识或价格，仍可记录库存变化', () => {
  const matrix = courts();
  Object.assign(matrix[16].rowList[4], {inventory: 0, reserveId: null, price: 0});
  const result = snapshot(matrix);
  assert.equal(result.status, 'ok');
  assert.equal(result.inventory?.B7, '11110111');
  assert.equal(result.candidates?.['14:00']?.includes('B7'), false);
});
