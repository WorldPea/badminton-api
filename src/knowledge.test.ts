import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { FunctionTool } from './core/index.ts';

// 仅复制通用核心与笔记模块，隔离真实配置，也验证笔记助手不依赖订场代码。
async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'notes.local');
  const moduleFile = path.join(root, 'src/modules/knowledge.ts');
  fs.mkdirSync(path.dirname(moduleFile), { recursive: true });
  fs.copyFileSync(new URL('./modules/knowledge.ts', import.meta.url), moduleFile);
  fs.cpSync(new URL('./core/', import.meta.url), path.join(root, 'src/core'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(root, 'agent.local.json'), JSON.stringify({
    baseUrl: 'http://localhost/v1', model: 'mock',
  }));

  const requests: { tools: FunctionTool[] }[] = [];
  let call: unknown;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    requests.push(JSON.parse(String(options.body)));
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: {
      role: 'assistant', content: '伪造结果', tool_calls: [call],
    } }] });
  });
  const { createKnowledgeModule } = await import(pathToFileURL(moduleFile).href);
  const mod = createKnowledgeModule();
  const run = (args: unknown, name = 'searchNotes', messages = [{ role: 'user', content: '查一下笔记' }]) => {
    call = { id: 'test', type: 'function', function: { name, arguments: JSON.stringify(args) } };
    return mod.reply(messages);
  };
  return { root, dir, mod, run, requests };
}

test('笔记模块按文件名和正文搜索，结果直接返回本地，后续对话不回传摘要', async t => {
  const { dir, mod, run, requests } = await fixture(t);
  assert.equal(mod.id, 'knowledge');
  assert.equal(mod.name, '笔记助手');
  assert.equal(mod.page, undefined);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, '项目.md'), '# 项目\n\n' + '前文'.repeat(100) + 'Node.js 私有片段');
  fs.writeFileSync(path.join(dir, 'Node.js 备忘.md'), '另一段本地内容');
  fs.writeFileSync(path.join(dir, '无关.md'), 'NodeXjs 不是同一个词');
  const reply = await run({ term: ' node.JS ' });
  assert.equal(reply.action, 'text');
  assert.match(reply.text, /项目/);
  assert.match(reply.text, /Node\.js 私有片段/);
  assert.match(reply.text, /另一段本地内容/);
  assert.doesNotMatch(reply.text, /无关|伪造结果/);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].tools.map(tool => tool.function.name).sort(), ['ask', 'searchNotes']);
  await run({ term: '别的词' }, 'searchNotes', [
    { role: 'user', content: '查 Node.js' }, { role: 'assistant', content: reply.text },
    { role: 'user', content: '再查别的词' },
  ]);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests), /私有片段|另一段本地内容|备忘|伪造结果/);
});

test('缺少关键词、缺少可读笔记和无匹配分别引导，模型不能指定路径或其他工具', async t => {
  const { dir, run } = await fixture(t);
  assert.match((await run({}, 'ask')).text, /关键词/);
  for (const term of [undefined, null, 42, '   ', '../outside.md', '长'.repeat(81)]) {
    assert.match((await run({ term })).text, /关键词/);
  }
  await assert.rejects(run({ term: '摘要', path: '../outside.md' }));
  await assert.rejects(run({}, 'listOrders'));
  assert.match((await run({ term: '摘要' })).text, /notes\.local/);
  assert.equal(fs.existsSync(dir), false);
  fs.mkdirSync(dir);
  assert.match((await run({ term: '摘要' })).text, /notes\.local/);
  fs.writeFileSync(path.join(dir, '日常.md'), '今日晴');
  assert.match((await run({ term: '摘要' })).text, /换.*关键词/);
});

test('只搜索直属 UTF-8 Markdown 普通文件，跳过子目录、文件链接和目录链接', async t => {
  const { root, dir, run } = await fixture(t);
  const outside = path.join(root, 'other');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'outside.md'), '标记 外部内容');
  fs.symlinkSync(outside, dir, 'dir');
  assert.doesNotMatch((await run({ term: '标记' })).text, /外部内容/);
  fs.unlinkSync(dir);
  fs.mkdirSync(dir);
  fs.symlinkSync(path.join(outside, 'outside.md'), path.join(dir, 'alias.md'), 'file');
  fs.mkdirSync(path.join(dir, 'nested'));
  fs.writeFileSync(path.join(dir, 'nested/child.md'), '标记 子目录内容');
  fs.writeFileSync(path.join(dir, 'other.txt'), '标记 文本内容');
  fs.writeFileSync(path.join(dir, 'invalid.md'), Buffer.concat([Buffer.from('标记 错误编码'), Buffer.of(255)]));
  fs.writeFileSync(path.join(dir, 'large.md'), '标记 超大文件' + 'x'.repeat(256 * 1024));
  fs.writeFileSync(path.join(dir, 'valid.md'), '标记 有效内容');
  const { text } = await run({ term: '标记' });
  assert.match(text, /有效内容/);
  assert.doesNotMatch(text, /外部内容|子目录内容|文本内容|错误编码|超大文件/);
});

test('匹配多篇长笔记时限制摘要数量与长度', async t => {
  const { dir, run } = await fixture(t);
  fs.mkdirSync(dir);
  for (let i = 0; i < 8; i++) {
    fs.writeFileSync(path.join(dir, i + '.md'), '开头'.repeat(500) + '关键字' + '结尾'.repeat(500));
  }
  const { text } = await run({ term: '关键字' });
  assert.equal(text.match(/关键字/g)?.length, 5);
  assert.ok(text.length < 1000);
});
