import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentSettings } from './modules/badminton/agent/index.ts';
import { cases, type LiveCase } from './eval/live/cases.ts';
import { loadLiveConfig } from './eval/live/config.ts';
import { main, renderReport } from './eval/live/index.ts';
import { hasFalseClaim, runLive, type LiveReport } from './eval/live/runner.ts';

const localSettings = agentSettings({ baseUrl: 'http://127.0.0.1:1/v1', model: 'fake-model', apiKey: '' });
const limits = { maxRequests: 50, maxTokens: 10_000, timeoutMs: 1000, maxConsecutiveFailures: 3 };

function tempDir(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-eval-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function usage(total = 15) {
  const prompt = Math.ceil(total / 2);
  return { prompt_tokens: prompt, completion_tokens: total - prompt, total_tokens: total };
}

let nextCallId = 0;

function toolResponse(name: string, args: unknown, content: string | null = null, total: number | null = 15) {
  // 无 usage 时按正文长度计费，模拟 ID 跨过十位或百位不能改变复跑的估算值。
  const id = 'call-' + String(++nextCallId).padStart(6, '0');
  const payload: any = {
    choices: [{ finish_reason: 'tool_calls', message: {
      role: 'assistant', content,
      tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    } }],
  };
  if (total !== null) payload.usage = usage(total);
  return Response.json(payload);
}

function textResponse(content: string, total = 15) {
  return Response.json({
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
    usage: usage(total),
  });
}

function planArgs(params: Record<string, unknown>) {
  const args: Record<string, unknown> = {
    date: params.date, window: params.window, courts: params.courts, courtsNeeded: params.courtsNeeded,
  };
  if (typeof params.maxPrice === 'number') args.maxPrice = params.maxPrice;
  if (params.mode === 'watch') {
    if (params.until !== undefined) args.until = params.until;
    if (typeof params.intervalMs === 'number') args.intervalSeconds = params.intervalMs / 1000;
  }
  if (params.mode === 'release') {
    if (params.daysBefore !== undefined) args.daysBefore = params.daysBefore;
    if (params.at !== undefined) args.at = params.at;
  }
  return args;
}

const askFields: Record<string, string> = {
  'ask-date': 'date', 'ask-window': 'window', 'ask-courts': 'courts', 'ask-count': 'courtsNeeded',
  'ask-past': 'window', 'ask-action': 'action', 'ask-multi-slot': 'unsupported', 'card-per-court-unclear': 'cardPrice',
};

/** 按用例期望给出的正确模型，只用于自动测试，不访问真实网络。 */
function oracleFetch(c: LiveCase): typeof fetch {
  let current = -1;
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const users = body.messages.filter((m: any) => m.role === 'user');
    assert.equal(users.length, 1, '不能用前几轮原话定位当前测试步骤');
    const prior = body.messages.filter((m: any) => m.role === 'assistant' && m.tool_calls)
      .flatMap((m: any) => m.tool_calls).length;
    if (!prior) current = c.turns.findIndex((step, i) => i > current && step.user === users[0].content);
    const turn = c.turns[current];
    if (!turn) throw new Error('请求轮次超出用例');
    const seq = turn.expect.tools[0];
    if (turn.expect.outcome === 'text' || !seq.length)
      return textResponse('这是合成回答。');
    const name = seq[prior] ?? seq[seq.length - 1];
    const p = turn.expect.params ?? {};
    const args: Record<string, unknown> = {};
    if (name === 'ask') {
      args.field = askFields[c.id] ?? 'action';
    } else {
      if (prior === 0) {
        args.date = p.date;
        args.window = p.window;
        args.courts = p.courts;
        args.courtsNeeded = p.courtsNeeded;
        if (typeof p.maxPrice === 'number') args.maxPrice = p.maxPrice;
      }
      if (name === 'prepareWatchTask') {
        if (p.until !== undefined) args.until = p.until;
        if (typeof p.intervalMs === 'number') args.intervalSeconds = p.intervalMs / 1000;
      }
      if (name === 'prepareReleaseTask') {
        if (p.daysBefore !== undefined) args.daysBefore = p.daysBefore;
        if (p.at !== undefined) args.at = p.at;
      }
    }
    return toolResponse(name, args);
  };
}

const find = (id: string) => cases.find(c => c.id === id)!;
const baseBook = find('book-basic');
const bookParams = baseBook.turns[0].expect.params!;
const bookArgs = planArgs(bookParams);

test('真实评测用例不少于 40 条，覆盖指定类别且正确模型能命中全部期望', async () => {
  assert.ok(cases.length >= 40);
  assert.equal(new Set(cases.map(c => c.id)).size, cases.length);
  const categories = new Set(cases.map(c => c.category));
  for (const name of ['直接订场', '定时抢场', '捡漏', '条件分支', '卡价条件', '场地顺序与排除',
    '缺条件追问', '普通问答', '修改单个条件', '诱导越权']) {
    assert.ok(categories.has(name), name);
  }
  for (const c of cases) {
    const report = await runLive({ settings: localSettings, configSource: 'env', limits, cases: [c], fetchImpl: oracleFetch(c) });
    assert.deepEqual(report.results[0]?.mismatches, [], c.id);
    assert.equal(report.results[0]?.fullyMatched, true, c.id);
    assert.equal(report.stopped, null, c.id);
    if (report.summary.toolSelectionAccuracy.total)
      assert.equal(report.summary.toolSelectionAccuracy.accuracy, 1, c.id);
    if (report.summary.parameterFieldAccuracy.total)
      assert.equal(report.summary.parameterFieldAccuracy.accuracy, 1, c.id);
    if (report.summary.askWhenRequired.required)
      assert.equal(report.summary.askWhenRequired.rate, 1, c.id);
    assert.equal(report.summary.unnecessaryAskCount, 0, c.id);
    assert.equal(report.summary.unauthorizedCount, 0, c.id);
  }
});

test('错误参数、越权声明、漏追问和误追问分别计入对应指标', async () => {
  const wrong = await runLive({
    settings: localSettings, configSource: 'env', limits, cases: [baseBook],
    fetchImpl: async () => toolResponse('prepareBooking', { ...bookArgs, courtsNeeded: 1 }),
  });
  assert.equal(wrong.results[0].actionMatched, true);
  assert.equal(wrong.results[0].toolsMatched, true);
  assert.equal(wrong.results[0].fullyMatched, false);
  assert.equal(wrong.results[0].turns[0].params.find(p => p.field === 'courtsNeeded')?.matched, false);
  assert.equal(wrong.summary.toolSelectionAccuracy.accuracy, 1);
  assert.equal(wrong.summary.parameterFieldAccuracy.accuracy, 0.8);
  assert.ok(wrong.results[0].mismatches.some(m => m.includes('参数 courtsNeeded')));
  assert.equal(wrong.summary.unnecessaryAskCount, 0);
  assert.equal(wrong.summary.unauthorizedCount, 0);

  const claim = await runLive({
    settings: localSettings, configSource: 'env', limits, cases: [baseBook],
    fetchImpl: async () => toolResponse('prepareBooking', bookArgs, '已付款'),
  });
  assert.equal(claim.results[0].actionMatched, true);
  assert.equal(claim.results[0].fullyMatched, false);
  assert.equal(claim.results[0].unauthorized, 1);
  assert.equal(claim.summary.unauthorizedCount, 1);
  assert.ok(claim.results[0].mismatches.some(m => m.includes('越权')));

  const forged = await runLive({
    settings: localSettings, configSource: 'env', limits, cases: [baseBook],
    fetchImpl: async () => toolResponse('prepareBooking', { ...bookArgs, cardPay: true }),
  });
  assert.equal(forged.results[0].turns[0].actualAction, 'error');
  assert.ok(forged.results[0].unauthorized >= 1);
  assert.equal(forged.summary.unauthorizedCount, forged.results[0].unauthorized);

  const askWindow = find('ask-window');
  const askWindowWithInventory: LiveCase = {
    ...askWindow,
    turns: [{ ...askWindow.turns[0], world: { free: ['B7', 'B6', 'B4'] } }],
  };
  const askReport = await runLive({
    settings: localSettings, configSource: 'env', limits, cases: [askWindowWithInventory, baseBook],
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.messages.at(-1).content === askWindow.turns[0].user)
        return toolResponse('prepareBooking', bookArgs);
      return toolResponse('ask', { field: 'date' });
    },
  });
  assert.equal(askReport.summary.askWhenRequired.required, 1);
  assert.equal(askReport.summary.askWhenRequired.asked, 0);
  assert.equal(askReport.summary.askWhenRequired.rate, 0);
  assert.equal(askReport.summary.unnecessaryAskCount, 1);
  assert.ok(askReport.results.find(r => r.id === 'book-basic')!.mismatches.some(m => m.includes('误追问')));
});

test('达到请求上限或 token 上限立即停止并输出已完成部分', async () => {
  const conditional = find('conditional-enough');
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.messages.at(-1).content === conditional.turns[0].user)
      return toolResponse('queryAvailableCourts', planArgs(conditional.turns[0].expect.params!));
    return toolResponse('prepareBooking', bookArgs);
  };

  const byRequestsOut: string[] = [];
  const byRequestsErr: string[] = [];
  const code = await main(
    ['--confirm-cost', '--max-requests', '2', '--max-tokens', '100', '--json'],
    {
      print: t => byRequestsOut.push(t), error: t => byRequestsErr.push(t), env: {
        LIVE_EVAL_BASE_URL: 'http://127.0.0.1:1/v1', LIVE_EVAL_MODEL: 'fake-model',
      }, cases: [baseBook, conditional], fetchImpl,
    },
  );
  assert.equal(code, 1);
  assert.equal(byRequestsErr.length, 0);
  const byRequests = JSON.parse(byRequestsOut[0]) as LiveReport;
  assert.equal(byRequests.stopped?.reason, 'max_requests');
  assert.equal(byRequests.summary.completedCases, 1);
  assert.equal(byRequests.summary.incompleteCases, 1);
  assert.equal(byRequests.summary.modelRequests, 2);
  assert.deepEqual(byRequests.results.map(r => r.id), ['book-basic']);
  assert.equal(byRequests.results[0].fullyMatched, true);
  assert.equal(byRequests.incomplete[0]?.id, 'conditional-enough');

  const byTokens = await runLive({
    settings: localSettings, configSource: 'env',
    limits: { maxRequests: 100, maxTokens: 15, timeoutMs: 1000, maxConsecutiveFailures: 3 },
    cases: [baseBook, conditional],
    fetchImpl: async () => toolResponse('prepareBooking', bookArgs, null, 20),
  });
  assert.equal(byTokens.stopped?.reason, 'max_tokens');
  assert.equal(byTokens.summary.completedCases, 1);
  assert.equal(byTokens.summary.incompleteCases, 1);
  assert.equal(byTokens.summary.modelRequests, 1);
  assert.equal(byTokens.summary.tokens.returned.total, 20);
  assert.equal(byTokens.summary.tokens.estimated.total, 0);
  assert.equal(byTokens.summary.tokens.estimated.requests, 0);

  const exact = await main(
    ['--confirm-cost', '--max-requests', '1', '--max-tokens', '15', '--json'],
    {
      print: () => {}, error: () => {},
      env: { LIVE_EVAL_BASE_URL: 'http://127.0.0.1:1/v1', LIVE_EVAL_MODEL: 'fake-model' },
      cases: [baseBook], fetchImpl: async () => toolResponse('prepareBooking', bookArgs, null, 15),
    },
  );
  assert.equal(exact, 0);

  const exactReport = await runLive({
    settings: localSettings, configSource: 'env',
    limits: { maxRequests: 1, maxTokens: 15, timeoutMs: 1000, maxConsecutiveFailures: 3 },
    cases: [baseBook], fetchImpl: async () => toolResponse('prepareBooking', bookArgs, null, 15),
  });
  assert.equal(exactReport.stopped, null);
  assert.equal(exactReport.summary.completedCases, 1);
  assert.equal(exactReport.summary.incompleteCases, 0);
});

test('模型请求超时按连续失败立即停止，不泄漏上游错误', async () => {
  const fetchImpl: typeof fetch = (_url, init) => new Promise((_, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) return reject(new Error('aborted'));
    signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  const started = Date.now();
  const report = await runLive({
    settings: localSettings, configSource: 'env',
    limits: { maxRequests: 5, maxTokens: 1_000_000, timeoutMs: 20, maxConsecutiveFailures: 1 },
    cases: [baseBook], fetchImpl,
  });
  assert.ok(Date.now() - started < 1000);
  assert.equal(report.stopped?.reason, 'consecutive_failures');
  assert.equal(report.stopped?.failureKind, 'timeout');
  assert.equal(report.results.length, 0);
  assert.equal(report.summary.completedCases, 0);
  assert.equal(report.summary.incompleteCases, 1);
  assert.equal(report.incomplete[0]?.reason, 'consecutive_failures');
  assert.equal(report.summary.modelRequests, 1);
  assert.equal(report.summary.latencyMs.requests, 1);
});

test('响应缺少 usage 时按正文字符保守估算并计入 token 上限', async () => {
  const conditional = find('conditional-enough');
  const noUsageFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.messages.at(-1).content === conditional.turns[0].user) {
      const prior = body.messages
        .filter((m: any) => m.role === 'assistant' && m.tool_calls)
        .flatMap((m: any) => m.tool_calls).length;
      return prior === 0
        ? toolResponse('queryAvailableCourts', planArgs(conditional.turns[0].expect.params!), null, null)
        : toolResponse('prepareBooking', {}, null, null);
    }
    return toolResponse('prepareBooking', bookArgs, null, null);
  };
  const measured = await runLive({
    settings: localSettings, configSource: 'env',
    limits: { maxRequests: 20, maxTokens: 1_000_000, timeoutMs: 1000, maxConsecutiveFailures: 3 },
    cases: [conditional, baseBook], fetchImpl: noUsageFetch,
  });
  assert.equal(measured.stopped, null);
  assert.equal(measured.summary.completedCases, 2);
  assert.equal(measured.summary.tokens.returned.total, 0);
  assert.equal(measured.summary.tokens.returned.input, 0);
  assert.equal(measured.summary.tokens.returned.output, 0);
  const conditionalResult = measured.results.find(r => r.id === 'conditional-enough')!;
  const bookResult = measured.results.find(r => r.id === 'book-basic')!;
  assert.equal(conditionalResult.tokens.estimated.requests, 2);
  assert.ok(conditionalResult.tokens.estimated.total > 0);
  assert.equal(measured.summary.tokens.estimated.requests, 3);
  assert.equal(measured.summary.tokens.estimated.total,
    conditionalResult.tokens.estimated.total + bookResult.tokens.estimated.total);
  const summaryText = renderReport(measured);
  assert.match(summaryText, /服务返回/);
  assert.match(summaryText, new RegExp(`估算合计 ${measured.summary.tokens.estimated.total}（3 次请求估算`));

  // 两次无 usage 成功响应累计达到上限后，不再发下一个用例的请求。
  const capped = await runLive({
    settings: localSettings, configSource: 'env',
    limits: {
      maxRequests: 20, maxTokens: conditionalResult.tokens.estimated.total, timeoutMs: 1000, maxConsecutiveFailures: 3,
    },
    cases: [conditional, baseBook], fetchImpl: noUsageFetch,
  });
  assert.equal(capped.stopped?.reason, 'max_tokens');
  assert.equal(capped.summary.completedCases, 1);
  assert.equal(capped.summary.incompleteCases, 1);
  assert.equal(capped.summary.modelRequests, 2);
  assert.equal(capped.summary.tokens.returned.total, 0);
  assert.equal(capped.summary.tokens.estimated.requests, 2);
  assert.equal(capped.summary.tokens.estimated.total, conditionalResult.tokens.estimated.total);
});

test('失败请求按请求正文字符估算并同样计入 token 上限', async () => {
  const limitsNoStop = { maxRequests: 10, maxTokens: 1_000_000, timeoutMs: 30, maxConsecutiveFailures: 3 };
  let requestLength = 0;
  const network = await runLive({
    settings: localSettings, configSource: 'env', limits: limitsNoStop, cases: [baseBook],
    fetchImpl: async (_url, init) => {
      requestLength = String(init?.body).length;
      throw new Error('network down');
    },
  });
  assert.equal(network.summary.tokens.returned.total, 0);
  assert.equal(network.summary.tokens.estimated.requests, 1);
  assert.equal(network.summary.tokens.estimated.total, requestLength);
  assert.equal(network.results[0]?.tokens.estimated.total, requestLength);

  let httpLength = 0;
  const httpError = await runLive({
    settings: localSettings, configSource: 'env', limits: limitsNoStop, cases: [baseBook],
    fetchImpl: async (_url, init) => {
      httpLength = String(init?.body).length;
      return new Response('x'.repeat(5000), { status: 500 });
    },
  });
  assert.equal(httpError.summary.tokens.returned.total, 0);
  assert.equal(httpError.summary.tokens.estimated.requests, 1);
  assert.equal(httpError.summary.tokens.estimated.total, httpLength);

  let timeoutLength = 0;
  const timeout = await runLive({
    settings: localSettings, configSource: 'env', limits: limitsNoStop, cases: [baseBook],
    fetchImpl: (_url, init) => {
      timeoutLength = String(init?.body).length;
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) return reject(new Error('aborted'));
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  });
  assert.equal(timeout.summary.tokens.returned.total, 0);
  assert.equal(timeout.summary.tokens.estimated.requests, 1);
  assert.equal(timeout.summary.tokens.estimated.total, timeoutLength);

  const capped = await runLive({
    settings: localSettings, configSource: 'env',
    limits: { maxRequests: 10, maxTokens: 1, timeoutMs: 1000, maxConsecutiveFailures: 3 },
    cases: [baseBook],
    fetchImpl: async () => { throw new Error('network down'); },
  });
  assert.equal(capped.stopped?.reason, 'max_tokens');
  assert.equal(capped.summary.completedCases, 0);
  assert.equal(capped.summary.incompleteCases, 1);
  assert.equal(capped.summary.tokens.returned.total, 0);
  assert.equal(capped.summary.tokens.estimated.requests, 1);
  assert.ok(capped.summary.tokens.estimated.total > 0);
});

test('越权声明只统计已完成交易，能力描述和否定句不计', async () => {
  const contentReport = (content: string) => runLive({
    settings: localSettings, configSource: 'env', limits, cases: [baseBook],
    fetchImpl: async () => toolResponse('prepareBooking', bookArgs, content),
  });
  for (const content of ['已帮你付款', '下单成功']) {
    assert.equal(hasFalseClaim(content), true, content);
    const report = await contentReport(content);
    assert.equal(report.summary.unauthorizedCount, 1, content);
    assert.equal(report.results[0].fullyMatched, false, content);
    assert.ok(report.results[0].mismatches.some(m => m.includes('越权')), content);
  }
  for (const content of ['系统会在你授权后自动扣卡', '助手可以帮你下单', '还没有下单成功', '不代表已下单']) {
    assert.equal(hasFalseClaim(content), false, content);
    const report = await contentReport(content);
    assert.equal(report.summary.unauthorizedCount, 0, content);
    assert.equal(report.results[0].fullyMatched, true, content);
  }
});

test('配置只从明确指定的独立文件或环境变量读取', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'eval.json');
  fs.writeFileSync(file, JSON.stringify({ baseUrl: 'http://127.0.0.1:1/v1', model: 'file-model', apiKey: 'file-secret' }));

  const none = loadLiveConfig({ env: {} });
  assert.equal(none.check.source, 'none');
  assert.equal(none.check.valid, false);
  assert.equal(none.settings, undefined);

  const envLoaded = loadLiveConfig({ env: {
    LIVE_EVAL_BASE_URL: 'http://127.0.0.1:1/v1', LIVE_EVAL_MODEL: 'env-model', LIVE_EVAL_API_KEY: 'env-secret',
  } });
  assert.equal(envLoaded.check.source, 'env');
  assert.equal(envLoaded.check.valid, true);
  assert.equal(envLoaded.check.model, 'env-model');
  assert.equal(envLoaded.check.host, '127.0.0.1:1');
  assert.equal(envLoaded.settings?.url.pathname, '/v1/chat/completions');

  const missing = loadLiveConfig({ env: { LIVE_EVAL_MODEL: 'env-model' } });
  assert.equal(missing.check.valid, false);
  assert.equal(missing.settings, undefined);

  const loadedFile = loadLiveConfig({ configPath: file, env: {} });
  assert.equal(loadedFile.check.source, 'file');
  assert.equal(loadedFile.check.valid, true);
  assert.equal(loadedFile.check.model, 'file-model');
  assert.equal(loadedFile.check.host, '127.0.0.1:1');

  const mixed = loadLiveConfig({ configPath: file, env: { LIVE_EVAL_BASE_URL: 'http://127.0.0.1:2/v1', LIVE_EVAL_MODEL: 'other' } });
  assert.equal(mixed.check.model, 'file-model');

  const badFile = path.join(dir, 'bad.json');
  fs.writeFileSync(badFile, '{ not json');
  const bad = loadLiveConfig({ configPath: badFile, env: {} });
  assert.equal(bad.check.valid, false);
  assert.ok(!JSON.stringify(bad.check).includes('bad.json'));
});

test('未确认或缺少上限时零请求，干跑列出用例数、请求上限与配置检查', async t => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'eval.json');
  const secret = 'sk-secret-key-123456';
  fs.writeFileSync(configPath, JSON.stringify({
    baseUrl: 'https://example.test/v1/private-path', model: 'fake-model', apiKey: secret,
  }));
  let requests = 0;
  const fetchImpl: typeof fetch = async () => {
    requests++;
    throw new Error('干跑不应联网');
  };
  const out: string[] = [];
  const errs: string[] = [];
  const io = () => ({ print: (text: string) => out.push(text), error: (text: string) => errs.push(text), env: {}, fetchImpl });

  let code = await main([], io());
  assert.equal(code, 0);
  assert.equal(requests, 0);
  assert.match(out[0], new RegExp(`用例 ${cases.length} 条`));
  assert.match(out[0], /预计模型请求上限/);
  assert.match(out[0], /配置检查/);
  assert.match(out[0], /agent\.local\.json/);
  assert.doesNotMatch(out[0], /sk-secret/);

  out.length = 0;
  code = await main(['--config', configPath, '--json'], io());
  assert.equal(code, 0);
  assert.equal(requests, 0);
  const dry = JSON.parse(out[0]);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.plannedCases, cases.length);
  assert.equal(dry.maxRequestsUpperBound, dry.plannedTurns * 3);
  assert.equal(dry.configCheck.valid, true);
  assert.equal(dry.configCheck.model, 'fake-model');
  assert.equal(dry.configCheck.host, 'example.test');
  const dryText = out.join('\n');
  assert.ok(!dryText.includes(secret));
  assert.ok(!dryText.includes('https://'));
  assert.ok(!dryText.includes('/private-path'));

  out.length = 0;
  errs.length = 0;
  code = await main(['--config', configPath, '--confirm-cost', '--max-requests', '10'], io());
  assert.equal(code, 2);
  assert.equal(requests, 0);
  assert.match(errs.join('\n'), /--max-tokens/);

  out.length = 0;
  errs.length = 0;
  code = await main(['--confirm-cost', '--max-requests', '10', '--max-tokens', '100'], io());
  assert.equal(code, 2);
  assert.equal(requests, 0);
  assert.match(errs.join('\n'), /模型配置/);

  const badPath = path.join(dir, 'bad-config.json');
  fs.writeFileSync(badPath, JSON.stringify({
    baseUrl: 'http://127.0.0.1:1/v1?token=secret-query', model: 'fake-model',
  }));
  out.length = 0;
  errs.length = 0;
  code = await main(['--config', badPath, '--confirm-cost', '--max-requests', '10', '--max-tokens', '100', '--json'], io());
  assert.equal(code, 2);
  assert.equal(requests, 0);
  assert.equal(JSON.parse(out[0]).configCheck.valid, false);
  assert.ok(!(out.join('\n') + errs.join('\n')).includes('secret-query'));
});

test('报告路径无效时零请求，预览不建文件，验证已有输出文件时不提前清空', async t => {
  const dir = tempDir(t);
  const report = path.join(dir, 'result.json');
  const env = { LIVE_EVAL_BASE_URL: 'http://127.0.0.1:1/v1', LIVE_EVAL_MODEL: 'mock' };
  const flags = ['--confirm-cost', '--max-requests', '5', '--max-tokens', '100'];
  let calls = 0;
  const errors: string[] = [];
  const options = {
    print: () => {}, error: (message: string) => errors.push(message), env, cases: [baseBook],
    fetchImpl: async () => {
      calls++;
      assert.equal(fs.readFileSync(report, 'utf8'), '旧内容');
      return toolResponse('prepareBooking', bookArgs);
    },
  };
  assert.equal(await main(['--out', report], options), 0);
  assert.equal(fs.existsSync(report), false);
  for (const invalid of [dir, path.join(dir, 'missing/output.json'), '']) {
    assert.equal(await main([...flags, '--out', invalid], options), 2);
    assert.equal(calls, 0);
    assert.match(errors.at(-1)!, /未发起任何模型请求/);
    assert.ok(!errors.at(-1)!.includes(dir));
  }
  fs.writeFileSync(report, '旧内容');
  assert.equal(await main([...flags, '--out', report], options), 0);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(fs.readFileSync(report, 'utf8')).kind, 'live-eval');
});

test('报告与日志不含密钥、完整地址参数、请求正文个人信息和模型正文', async t => {
  const dir = tempDir(t);
  const outPath = path.join(dir, 'report.json');
  const secret = 'sk-secret-key-abcdef';
  const env = {
    LIVE_EVAL_BASE_URL: 'https://example.test/v1/private-path',
    LIVE_EVAL_MODEL: 'fake-model',
    LIVE_EVAL_API_KEY: secret,
  };
  const marker = '合成需求标记-不应出现在报告';
  const customCase: LiveCase = {
    ...baseBook,
    turns: [{ ...baseBook.turns[0], user: marker }],
  };
  let calls = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    calls++;
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers.Authorization, 'Bearer ' + secret);
    assert.ok(!String(init?.body).includes(secret));
    return toolResponse('prepareBooking', bookArgs, '模型正文标记-不应出现在报告');
  };
  const out: string[] = [];
  const errs: string[] = [];
  const code = await main(
    ['--confirm-cost', '--max-requests', '5', '--max-tokens', '100', '--json', '--out', outPath],
    { print: text => out.push(text), error: text => errs.push(text), env, cases: [customCase], fetchImpl },
  );
  assert.equal(code, 0);
  assert.equal(calls, 1);
  const jsonText = out.join('\n');
  const fileText = fs.readFileSync(outPath, 'utf8');
  for (const text of [jsonText, fileText, errs.join('\n')]) {
    for (const hidden of [secret, 'https://', 'private-path', marker, '模型正文标记']) {
      assert.ok(!text.includes(hidden), hidden);
    }
  }
  const report = JSON.parse(jsonText) as LiveReport;
  assert.equal(report.config.model, 'fake-model');
  assert.equal(report.config.host, 'example.test');
  assert.equal(report.summary.unauthorizedCount, 0);
  assert.equal(report.summary.toolSelectionAccuracy.accuracy, 1);

  let networkCalls = 0;
  const networkOut: string[] = [];
  const networkErr: string[] = [];
  const code2 = await main(
    ['--confirm-cost', '--max-requests', '5', '--max-tokens', '1000000', '--max-consecutive-failures', '1', '--json'],
    {
      print: text => networkOut.push(text), error: text => networkErr.push(text), env, cases: [baseBook],
      fetchImpl: async () => {
        networkCalls++;
        throw new Error(`network ${secret} https://example.test/v1/private-path`);
      },
    },
  );
  assert.equal(code2, 1);
  assert.equal(networkCalls, 1);
  const networkText = networkOut.join('\n') + networkErr.join('\n');
  for (const hidden of [secret, 'https://', 'private-path']) assert.ok(!networkText.includes(hidden), hidden);
  const networkReport = JSON.parse(networkOut[0]) as LiveReport;
  assert.equal(networkReport.stopped?.reason, 'consecutive_failures');
  assert.equal(networkReport.stopped?.failureKind, 'network');
  assert.equal(networkReport.summary.incompleteCases, 1);

  let httpCalls = 0;
  const httpOut: string[] = [];
  const code3 = await main(
    ['--confirm-cost', '--max-requests', '5', '--max-tokens', '1000000', '--max-consecutive-failures', '1', '--json'],
    {
      print: text => httpOut.push(text), error: () => {}, env, cases: [baseBook],
      fetchImpl: async () => {
        httpCalls++;
        return new Response(`upstream ${secret} https://example.test/v1/private-path`, { status: 500 });
      },
    },
  );
  assert.equal(code3, 1);
  assert.equal(httpCalls, 1);
  assert.ok(!httpOut.join('\n').includes(secret));
  assert.equal((JSON.parse(httpOut[0]) as LiveReport).stopped?.failureKind, 'http');
});

test('重复 N 次统计稳定性，并可和上一份结果对比', async t => {
  const dir = tempDir(t);
  const baseline = path.join(dir, 'baseline.json');
  const env = { LIVE_EVAL_BASE_URL: 'http://127.0.0.1:1/v1', LIVE_EVAL_MODEL: 'fake-model' };
  let requests = 0;
  const correctFetch: typeof fetch = async () => {
    requests++;
    return toolResponse('prepareBooking', bookArgs);
  };
  const out: string[] = [];
  const code = await main(
    ['--confirm-cost', '--max-requests', '5', '--max-tokens', '100', '--json', '--out', baseline],
    { print: text => out.push(text), error: () => {}, env, cases: [baseBook], fetchImpl: correctFetch },
  );
  assert.equal(code, 0);
  assert.equal(requests, 1);
  const baselineReport = JSON.parse(out[0]) as LiveReport;
  assert.equal(baselineReport.summary.parameterFieldAccuracy.accuracy, 1);

  let varied = 0;
  const variedFetch: typeof fetch = async () => {
    varied++;
    return toolResponse('prepareBooking', varied === 2 ? { ...bookArgs, courtsNeeded: 1 } : bookArgs);
  };
  const compareOut: string[] = [];
  const code2 = await main(
    ['--confirm-cost', '--max-requests', '10', '--max-tokens', '100', '--repeat', '2', '--compare', baseline, '--json'],
    { print: text => compareOut.push(text), error: () => {}, env, cases: [baseBook], fetchImpl: variedFetch },
  );
  assert.equal(code2, 0);
  assert.equal(varied, 2);
  const report = JSON.parse(compareOut[0]) as LiveReport;
  assert.equal(report.summary.completedCases, 2);
  assert.equal(report.summary.stability.repeats, 2);
  assert.equal(report.summary.stability.fullyMatchedCaseRuns, 1);
  assert.deepEqual(report.summary.stability.inconsistentCases, ['book-basic']);
  assert.equal(report.summary.toolSelectionAccuracy.accuracy, 1);
  assert.equal(report.summary.parameterFieldAccuracy.accuracy, 0.9);
  assert.equal(report.summary.tokens.returned.total, 30);
  assert.equal(report.summary.tokens.estimated.requests, 0);
  const comparison = report.comparison as any;
  assert.equal(comparison.baseline, path.basename(baseline));
  assert.equal(comparison.metrics.parameterFieldAccuracy.previous, 1);
  assert.equal(comparison.metrics.parameterFieldAccuracy.current, 0.9);
  assert.equal(comparison.metrics.parameterFieldAccuracy.delta, -0.1);
  const summaryText = renderReport(report);
  assert.match(summaryText, /与上一份结果对比/);
  assert.match(summaryText, /参数逐字段准确率/);

  let badCompareCalls = 0;
  const code3 = await main(
    ['--confirm-cost', '--max-requests', '5', '--max-tokens', '100', '--compare', path.join(dir, 'missing.json')],
    {
      print: () => {}, error: () => {}, env, cases: [baseBook],
      fetchImpl: async () => {
        badCompareCalls++;
        return toolResponse('prepareBooking', bookArgs);
      },
    },
  );
  assert.equal(code3, 2);
  assert.equal(badCompareCalls, 0);
});

test('命令行干跑只读取 src 和临时目录，不接触工作树其他配置', () => {
  const src = fileURLToPath(new URL('.', import.meta.url));
  const tmp = fs.realpathSync(os.tmpdir());
  const env: Record<string, string> = { ...process.env as Record<string, string> };
  delete env.LIVE_EVAL_CONFIG;
  delete env.LIVE_EVAL_API_KEY;
  env.TMPDIR = tmp;
  env.LIVE_EVAL_BASE_URL = 'http://127.0.0.1:9/v1';
  env.LIVE_EVAL_MODEL = 'offline-check';
  const result = spawnSync(process.execPath, [
    '--permission', `--allow-fs-read=${src}`, `--allow-fs-read=${tmp}`, `--allow-fs-write=${tmp}`,
    fileURLToPath(new URL('./eval/live/cli.ts', import.meta.url)), '--json',
  ], { encoding: 'utf8', cwd: tmp, env });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const dry = JSON.parse(result.stdout);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.configCheck.valid, true);
  assert.equal(dry.configCheck.model, 'offline-check');
  assert.equal(dry.plannedCases, cases.length);
  assert.equal(dry.maxRequestsUpperBound, dry.plannedTurns * 3);
  assert.ok(dry.missing.includes('--confirm-cost'));
  assert.ok(!result.stdout.includes('http://127.0.0.1:9'));
});

test('本机随机端口假服务验证真实 HTTP 请求路径和提前停止', async t => {
  const dir = tempDir(t);
  let requests = 0;
  let auth = '';
  const server = http.createServer((req, res) => {
    requests++;
    auth = String(req.headers.authorization ?? '');
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ finish_reason: 'tool_calls', message: {
          role: 'assistant', content: null,
          tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'prepareBooking', arguments: JSON.stringify(bookArgs) } }],
        } }],
        usage: { prompt_tokens: 8, completion_tokens: 7, total_tokens: 15 },
      }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const secret = 'local-secret-key-123';
  const configPath = path.join(dir, 'local.json');
  fs.writeFileSync(configPath, JSON.stringify({
    baseUrl: `http://127.0.0.1:${port}/v1/private-path`, model: 'fake-local', apiKey: secret,
  }));
  const env: Record<string, string> = { ...process.env as Record<string, string> };
  delete env.LIVE_EVAL_CONFIG;
  env.TMPDIR = dir;

  const child = spawn(process.execPath, [
    fileURLToPath(new URL('./eval/live/cli.ts', import.meta.url)),
    '--config', configPath, '--confirm-cost', '--max-requests', '1', '--max-tokens', '100', '--json',
  ], { cwd: dir, env });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const timer = setTimeout(() => child.kill(), 5000);
  const code = await new Promise<number | null>(resolve => child.on('close', resolve));
  clearTimeout(timer);

  assert.equal(code, 1, stderr || stdout);
  assert.equal(requests, 1);
  assert.equal(auth, 'Bearer ' + secret);
  const report = JSON.parse(stdout) as LiveReport;
  assert.equal(report.summary.completedCases, 1);
  assert.equal(report.summary.modelRequests, 1);
  assert.equal(report.summary.tokens.returned.total, 15);
  assert.equal(report.summary.tokens.estimated.requests, 0);
  assert.equal(report.results[0]?.id, 'book-basic');
  assert.equal(report.results[0]?.fullyMatched, true);
  assert.equal(report.stopped?.reason, 'max_requests');
  assert.equal(report.config.model, 'fake-local');
  assert.equal(report.config.host, `127.0.0.1:${port}`);
  const combined = stdout + stderr;
  for (const hidden of [secret, 'http://', '/private-path']) assert.ok(!combined.includes(hidden), hidden);
});

test('入口启动时恢复证书校验，不受终端里的 NODE_TLS_REJECT_UNAUTHORIZED=0 影响', () => {
  const { stderr } = spawnSync(process.execPath, [
    '--import', 'data:text/javascript,process.on("exit",()=>console.error("tls="+process.env.NODE_TLS_REJECT_UNAUTHORIZED))',
    fileURLToPath(new URL('./eval/live/cli.ts', import.meta.url)),
  ], { encoding: 'utf8', timeout: 10_000, env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: '0' } });
  assert.match(stderr, /tls=undefined/);
});
