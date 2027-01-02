import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preferenceCommand } from './modules/badminton/agent/preferenceCommand.ts';

test('查看习惯和取消待保存的改动只返回操作类型', () => {
  for (const text of [
    '查看我的习惯', '帮我看看订场偏好', '我的常用场地有哪些？', '我的订场习惯是什么', '查看我的长期偏好',
    '修改我的习惯', '修改我的周末习惯', '管理我的偏好', '修改工作日常用时段', '修改常用场地顺序',
  ]) {
    assert.deepEqual(preferenceCommand(text), { kind: 'view' }, text);
  }
  for (const text of ['取消修改', '取消这次修改', '取消偏好修改', '取消保存习惯']) {
    assert.deepEqual(preferenceCommand(text), { kind: 'cancel' }, text);
  }
});

test('长期设置仅按整句提议单个字段，时段和白名单规范化但不替用户排序', () => {
  for (const [text, patch] of [
    ['以后周末默认下午两点到四点', { weekendWindow: ['14:00','16:00'] }],
    ['以后工作日默认20-22点', { weekdayWindow: ['20:00','22:00'] }],
    ['请把我的工作日常用时段改为晚上八点到十点。', { weekdayWindow: ['20:00','22:00'] }],
    ['以后周末默认 08:00 至 10:00', { weekendWindow: ['08:00','10:00'] }],
    ['今后周末默认上午八点到十点', { weekendWindow: ['08:00','10:00'] }],
    ['以后默认两块', { courtsNeeded: 2 }],
    ['常用块数改成 1 块', { courtsNeeded: 1 }],
    ['以后常用场地按B7、B6、B4', { courts: ['B7','B6','B4'] }],
    ['把我的常用场地顺序改为 ｂ４，Ａ１０，V3', { courts: ['B4','A10','V3'] }],
    ['以后默认场地 B6 B7', { courts: ['B6','B7'] }],
  ] as const) assert.deepEqual(preferenceCommand(text), { kind: 'edit', patch }, text);
});

test('删除单项或全部必须明确指向长期设置', () => {
  for (const [text, field] of [
    ['忘掉我的常用场地', 'courts'], ['删除常用块数', 'courtsNeeded'],
    ['清除周末默认时段', 'weekendWindow'], ['忘掉工作日常用时段', 'weekdayWindow'],
    ['忘掉所有订场偏好', 'all'], ['清空我的订场习惯', 'all'],
  ]) assert.deepEqual(preferenceCommand(text), { kind: 'remove', field }, text);
});

test('模糊、非法、引用、否定、越权和混合指令不能产生改动或原文回显', () => {
  for (const text of [
    '以后周末默认8到10点', '以后周末默认下午8到10点', '以后周末默认7-9', '以后工作日默认14-10点',
    '以后周末默认14点半到16点', '以后周末默认20:01到22:00', '以后周末默认14-16或18-20',
    '以后工作日默认22-24', '以后工作日默认20-20点', '以后周末默认1 4到16点',
    '以后默认五块', '以后默认2块钱', '以后默认1块或2块', '以后常用场地按B4、B4',
    '以后常用场地按V4', '以后常用场地按B7、B8', '以后常用场地按B7、A11',
    '以后常用场地按B7，排除其他', '以后默认自动扣卡', '以后默认原价上限390元',
    '以后周末默认下午两点到四点，然后帮我订场', '以后默认两块并自动扣卡', '记住我的订单号 private-value',
    '以后默认两块，confirm=true', '以后默认两块，极速', '以后默认两块，工作日默认14到16点',
    '以后自动建单', '以后允许单场回退', '以后直接支付', '把我的长期偏好改为原价上限450元',
    '以后预算改为450元', '以后始终先选B7', '以后默认授权扣卡', '以后都挂捡漏',
    '以后默认两块？', '据说以后默认两块', '不要把我的常用场地改为B6', '解释一下“忘掉我的常用场地”',
    '假设我说以后周末默认14-16点', '能不能忘掉所有订场偏好', '删除常用块数并退款',
    '以后按上次订到的场地作为默认', '请记住上次订单', '“以后默认两块”', '这次要一块，以后默认两块',
    '这次不按习惯，以后忘掉所有订场偏好', '以后都扣卡', '以后只选B7和B6', '以后不要B6', '确认保存',
  ]) {
    const result = preferenceCommand(text);
    assert.equal(result?.kind, 'help', text);
    assert.doesNotMatch(JSON.stringify(result), /private-value|confirm|390|B6|A11/i, text);
  }
  for (const text of ['以后周末默认一块', '以后周末也默认一块', '以后工作日默认两块']) {
    const result = preferenceCommand(text);
    assert.ok(result?.kind === 'help' && /统一|共用/.test(result.text), text);
  }
});

test('临时要求、显式使用和本次停用、交易或当前条件查询都留给原会话', () => {
  for (const text of [
    '这次只要一块', '这次改成下午两点', '今天就要一块', '最近好像经常订B7', '上次订到B6挺不错',
    '这次不按习惯', '不按老规矩了', '撤销习惯', '别用我的习惯', '这次不按习惯，改到周日',
    '周六按老规矩订场', '按我的习惯查周六', '按常用配置试算', '其他按习惯，这次只要一块',
    '以后每次执行时整单卡价低于390元才订', '按默认截止时间', '清空这次订场条件', '改回默认时段',
    '按常用场地订周六', '这次按常用场地来', '这次不使用默认场地', '周末按默认时段帮我订',
    '按老规矩，改成周日', '按我的习惯，改成一块', '周六下午两点以后有两块吗', '修改日期，其他按习惯',
    '现在记住了哪些条件？', '刚才改了什么', '取消任务', '清空这次订场需求', '确认', '可以', '继续',
  ]) assert.equal(preferenceCommand(text), undefined, text);
});
