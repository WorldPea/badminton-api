import fs from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';

const log = message => console.log('BADMINTON ' + message);

export function workbenchUrl() {
  const target = JSON.parse(fs.readFileSync(new URL('../deploy.local.json', import.meta.url), 'utf8'));
  if (!/^i-[a-z0-9]+$/.test(target.instanceId) || !/^[a-z]+-[a-z0-9-]+$/.test(target.regionId)) {
    throw new Error('部署目标格式错误');
  }
  const params = new URLSearchParams({
    from: 'ecs', instanceType: 'ecs', regionId: target.regionId, instanceId: target.instanceId, language: 'zh-CN',
  });
  return new URL('https://ecs-workbench.aliyun.com/?' + params);
}

export async function connect(page, url) {
  await page.goto(url.href);
  const checkbox = 'form input[type="checkbox"]';
  // Workbench 的原生复选框是透明的，实际可见和可点击的是外层标签。
  const label = 'css:form label:has-text("自动授权安全组规则")';
  await page.waitForSelector(label, { timeout: 20000 });
  await page.snapshot();
  if (await page.evaluate(s => document.querySelector(s).checked, checkbox)) await page.click(label);
  await page.waitForFunction(s => document.querySelector(s)?.checked === false, checkbox);
  const correct = await page.evaluate(id => {
    const form = document.querySelector('form input[type="checkbox"]').form;
    return location.origin === 'https://ecs-workbench.aliyun.com' && form.innerText.match(/\bi-[a-z0-9]+\b/g)?.join() === id
      && Array.from(form.elements).some(input => input.type === 'text' && input.value === 'root')
      && form.querySelector('input[type="radio"]:checked')?.closest('label').innerText.trim() === '免密连接'
      && form.querySelectorAll('input[type="checkbox"]').length === 1
      && form.querySelector('input[type="checkbox"]').closest('label').innerText.trim() === '自动授权安全组规则'
      && !form.querySelector('input[type="checkbox"]').checked;
  }, url.searchParams.get('instanceId'));
  if (!correct) throw new Error('无法确认免密连接设置');
  await page.click('role:button[name="登录"]');
  await page.waitForFunction(() => document.querySelector('.xterm-rows')?.innerText.trim().endsWith('#'),
    undefined, { timeout: 30000 });
  await page.snapshot();
}

// Workbench 只有浏览器登录态。通过本次终端分块发送，逐块确认，整包校验通过才执行。
const chunkSize = 16384;
function receiver(length, digest, tag, revision, publish) {
  if (!/^[0-9a-f]{7,40}$/.test(revision)) throw new Error('提交号异常');
  return `import sys, signal, base64, gzip, hashlib, termios, tty
def send(text):
    print("\\r\\n${tag}" + text + "!\\r", flush=True)
def receive():
    old = termios.tcgetattr(0)
    buf = bytearray()
    try:
        signal.signal(signal.SIGALRM, signal.default_int_handler)
        tty.setraw(0)
        while len(buf) < ${length}:
            send(str(len(buf)))
            signal.alarm(45)
            block = sys.stdin.buffer.read(min(${chunkSize}, ${length} - len(buf)))
            signal.alarm(0)
            if not block:
                raise RuntimeError("传输中断，未发布")
            buf.extend(block)
    finally:
        termios.tcsetattr(0, termios.TCSANOW, old)
    raw = base64.b64decode(buf, validate=True)
    if hashlib.sha256(raw).hexdigest() != "${digest}":
        raise RuntimeError("传输校验失败，未发布")
    source, archive = gzip.decompress(raw).split(b"\\0", 1)
    ns = {}
    exec(source, ns)
    ${publish ? `signal.signal(signal.SIGHUP, signal.SIG_IGN)
    return ns["deploy"](archive, "${revision}")` : 'return ns["check"]()'}
try:
    msg = "OK " + receive()
except RuntimeError as error:
    msg = "ERR " + str(error)
except Exception:
    msg = "ERR 远程执行异常，请核对当前服务"
send("result" + base64.b64encode(msg.encode()).decode())`;
}

export async function transfer(page, source, archive, revision) {
  const packet = gzipSync(Buffer.concat([source, Buffer.from([0]), archive ?? Buffer.alloc(0)]));
  const body = packet.toString('base64');
  const digest = createHash('sha256').update(packet).digest('hex');
  const tag = randomBytes(6).toString('hex');
  const code = receiver(body.length, digest, tag, revision, !!archive);
  const command = ' python3 -I -B -c \'exec(' + JSON.stringify(code) + ')\'';
  await page.focus('textarea.xterm-helper-textarea');
  await page.keyboard.insertText(command);
  await page.keyboard.press('Enter');
  for (let offset = 0; offset < body.length; offset += chunkSize) {
    await page.waitForFunction(token => document.querySelector('.xterm-rows').textContent.includes(token),
      tag + offset + '!', { timeout: 20000 });
    await page.keyboard.insertText(body.slice(offset, offset + chunkSize));
  }
  await page.waitForFunction(prefix => {
    const rows = document.querySelector('.xterm-rows').textContent;
    return rows.includes(prefix) && rows.slice(rows.indexOf(prefix)).includes('!');
  }, tag + 'result', { timeout: 240000 });
  const output = await page.evaluate(() => document.querySelector('.xterm-rows').textContent);
  const result = output.split(tag + 'result')[1].split('!')[0];
  return Buffer.from(result, 'base64').toString();
}

export async function run(createSpace, name, revision, zip) {
  let stage = '本地配置或默认分发包读取失败';
  try {
    const url = workbenchUrl();
    const source = fs.readFileSync(new URL('deploy-remote.py', import.meta.url));
    const archive = zip ? fs.readFileSync(zip) : null;
    stage = '未连接到指定实例，请检查 EGO 的阿里云登录态和免密连接设置';
    const task = await createSpace(name);
    const page = task.page('p1');
    await connect(page, url);
    stage = '未收到完整的云端回执';
    log(archive ? '正在传输并校验默认包 ' + revision : '已连接，仅检查云端，不上传分发包');
    const result = await transfer(page, source, archive, revision);
    if (!/^(OK|ERR) /.test(result)) throw new Error();
    log(result);
  } catch {
    log(stage);
    throw new Error('部署流程已停止');
  }
}
