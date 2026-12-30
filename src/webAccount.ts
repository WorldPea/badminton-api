import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { setWebAccount } from './core/webLogin.ts';

async function configure() {
  if (process.argv.length !== 3) throw new Error('用法：npm run web-account -- 账号名。请勿在命令行里填写密码。');
  const input = process.stdin;
  const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const lines = createInterface({ input, output, terminal: !!input.isTTY, historySize: 0 });
  lines.on('SIGINT', () => lines.close());
  const iterator = lines[Symbol.asyncIterator]();
  async function prompt(message: string) {
    if (input.isTTY) process.stderr.write(message);
    const line = await iterator.next();
    if (input.isTTY) process.stderr.write('\n');
    if (line.done) throw new Error('已取消，网页账号未修改。');
    return line.value;
  }
  try {
    const password = await prompt('设置独立的网页密码（至少 12 位，输入不显示）：');
    if (password !== await prompt('再次输入密码：')) throw new Error('密码不一致，网页账号未修改。');
    await setWebAccount(process.argv[2], password);
    console.log('网页账号已保存。启动或重启网页服务后生效，已有网页登录将失效。');
  } finally {
    lines.close();
  }
}

try {
  await configure();
} catch (error) {
  console.error(error instanceof Error && !('code' in error) ? error.message : '无法保存网页账号，请检查数据目录权限。');
  process.exitCode = 1;
}
