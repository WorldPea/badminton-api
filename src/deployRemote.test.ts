import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const script = path.resolve(import.meta.dirname, '../scripts/deploy-remote.py');
const unpacked = !fs.existsSync(script) && fs.existsSync(path.resolve(import.meta.dirname, '../build-info.json'));
const skip = unpacked ? '分发包不包含部署脚本' :
  process.platform === 'win32' || spawnSync('python3', ['--version']).status !== 0
    ? '云端发布测试需要 Unix 和 Python 3' : false;

function scenario(name: string, code: string) {
  test(name, { skip }, t => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'badminton-deploy-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const result = spawnSync('python3', ['-I', '-B', '-', script], {
      cwd, input: fixture + code, encoding: 'utf8', timeout: 8000,
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  });
}

const fixture = String.raw`
import io, json, sys, time, unittest, zipfile
from pathlib import Path

# 即使脚本修改了调用方式，也不允许测试执行真实 systemctl 或联网。
def offline(event, args):
    if event in ('subprocess.Popen', 'os.system', 'os.exec', 'os.posix_spawn', 'socket.connect'):
        raise AssertionError(event)
sys.addaudithook(offline)
ns = {}
exec(Path(sys.argv[1]).read_text(), ns)
root = Path.cwd()
data, proc = root / 'shared', root / 'proc'
current, releases = root / 'current', root / 'releases'
old, new = releases / 'abc1234', releases / 'def5678'
data.mkdir()
tasks = data / 'tasks.json'
marker = data / '.booking-executor'
owner = marker / 'server-101-00000000-0000-4000-8000-000000000001'
api, watch = ns['SERVICES']
calls = []
raises = unittest.TestCase().assertRaises

def bundle(revision=new.name, extra=None, dirty=False):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        z.writestr('badminton-api/package.json', json.dumps(dict(name='badminton-api', version='0.1.0')))
        info = dict(version='0.1.0', revision=revision, dirty=dirty)
        z.writestr('badminton-api/build-info.json', json.dumps(info))
        for f in ['src/server.ts', 'src/tokenWatch.ts', 'public/index.html']:
            z.writestr('badminton-api/' + f, revision)
        if extra:
            z.writestr('badminton-api/' + extra, 'invalid')
    return buf.getvalue()

def ctl(action, *units):
    if action == 'show':
        return '101' if units[0] == api else '102'
    if action == 'is-active':
        return 'active'
    assert action in ('start', 'stop')
    for unit in units:
        calls.append((action, unit))
        cwd = proc / {api:'101', watch:'102'}[unit] / 'cwd'
        if action == 'start':
            cwd.parent.mkdir(parents=True, exist_ok=True)
            cwd.symlink_to(current.resolve())
            if unit == api:
                marker.mkdir()
                owner.touch()
        else:
            cwd.unlink()
            if unit == api:
                owner.unlink()
                marker.rmdir()

with zipfile.ZipFile(io.BytesIO(bundle(old.name))) as z:
    z.extractall(releases)
(releases / 'badminton-api').rename(old)
current.symlink_to(old)
(old / 'data').symlink_to(data)
ctl('start', api, watch)
calls.clear()
http_ok = ns['_http_ok']
ns.update(ROOT=root, DATA=data, PROC=proc, _ctl=ctl, _http_ok=lambda: True)
time.sleep = lambda _: None
check, deploy = ns['check'], ns['deploy']
waiting = dict(id='test', status='waiting', logs=[], releaseAt=int(time.time()*1000)+3600000, timeoutMs=120000)
`;

scenario('预检只读，切换后两个服务使用同一版本和原数据，重复部署不重启', `
tasks.write_text(json.dumps([waiting]))
before = tasks.read_bytes()
assert old.name in check() and not calls and current.resolve() == old
deploy(bundle(), new.name)
assert current.resolve() == new and (current / 'data').resolve() == data
assert tasks.read_bytes() == before and old.exists()
assert all((proc / p / 'cwd').resolve() == new for p in ('101', '102'))
assert new.name in check()
calls.clear()
deploy(bundle(), new.name)
assert not calls
`);

const webSnapshot = `
web = releases / (old.name + '-web-0123abcd')
archive = bundle(extra='src/core/webLogin.ts')
with zipfile.ZipFile(io.BytesIO(archive)) as z:
    z.extractall(releases)
(releases / 'badminton-api').rename(web)
(web / 'build-info.json').write_text(json.dumps(dict(version='0.1.0', revision=old.name, dirty=True)))
(web / 'data').symlink_to(data)
(data / 'web-account.local.json').touch()
(old / 'src/tokenWatch.ts').write_bytes((web / 'src/tokenWatch.ts').read_bytes())
current.unlink()
current.symlink_to(web)
api_cwd = proc / '101/cwd'
api_cwd.unlink()
api_cwd.symlink_to(web)
`;

scenario('首次接管手工网页登录版本时，要求运行文件完全相同，监控只能来自对应旧版', webSnapshot + `
assert web.name in check() and not calls
with raises(RuntimeError):
    deploy(bundle(), new.name)
(web / 'public/index.html').write_text('different')
with raises(RuntimeError):
    deploy(archive, new.name)
(web / 'public/index.html').write_text(new.name)
(old / 'src/tokenWatch.ts').write_text('different')
with raises(RuntimeError):
    deploy(archive, new.name)
assert not calls and current.resolve() == web
(old / 'src/tokenWatch.ts').write_text(new.name)
deploy(archive, new.name)
assert new.name in check() and current.resolve() == new
assert (current / 'data').resolve() == data and (data / 'web-account.local.json').exists()
assert json.loads((web / 'build-info.json').read_text())['dirty']
`);

scenario('首次切换验收失败，恢复含网页登录的原版', webSnapshot + `
ns['_http_ok'] = lambda: current.resolve() != new
with raises(RuntimeError):
    deploy(archive, new.name)
assert calls and current.resolve() == web and owner.exists()
assert all((proc / p / 'cwd').resolve() == web for p in ('101', '102'))
`);

scenario('运行中、临近开抢、捡漏和在途任务阻止部署，异常执行标记不能清除', `
for change in [dict(status='running'), dict(releaseAt=int(time.time()*1000)+299000), dict(mode='watch'),
               dict(timeoutMs=None), dict(deadlineAt=123), dict(orderClosed=True),
               dict(creatingAt=1), dict(status='success', paymentUnknown=True), dict(status='failed', message='取消未确认')]:
    tasks.write_text(json.dumps([{**waiting, **change}]))
    with raises(RuntimeError):
        deploy(bundle(), new.name)
tasks.unlink()
stale = owner.rename(marker / 'server-999-stale')
with raises(RuntimeError):
    deploy(bundle(), new.name)
assert stale.exists() and not calls and current.resolve() == old
`);

scenario('新版进程存活但等待任务被改动时，不能报告成功或自动重放', `
tasks.write_text(json.dumps([waiting]))
def changed(action, *units):
    result = ctl(action, *units)
    if action == 'start':
        tasks.write_text(json.dumps([{**waiting, 'maxPrice':999}]))
    return result
ns['_ctl'] = changed
with raises(RuntimeError):
    deploy(bundle(), new.name)
assert current.resolve() == new and calls.count(('start', api)) == 1
`);

scenario('停机后执行标记仍在时保持暂停，不接管也不重启', `
def leave_marker(action, *units):
    result = ctl(action, *units)
    if action == 'stop' and api in units:
        marker.mkdir()
        owner.touch()
    return result
ns['_ctl'] = leave_marker
with raises(RuntimeError):
    deploy(bundle(), new.name)
assert owner.exists() and current.resolve() == old
assert calls and all(action == 'stop' for action, _ in calls)
`);

scenario('正常停机期间进入开抢前 5 分钟，放弃发布并恢复旧版', `
now = time.time()
time.time = lambda: now + (20 if calls else 0)
tasks.write_text(json.dumps([{**waiting, 'releaseAt': int(now * 1000) + 310000}]))
with raises(RuntimeError):
    deploy(bundle(), new.name)
assert calls and current.resolve() == old and not new.exists()
assert owner.exists() and all((proc / p / 'cwd').resolve() == old for p in ('101', '102'))
`);

scenario('只访问本机模块接口，配置登录后必须返回明确的登录提示', `
from unittest.mock import patch
with patch('http.client.HTTPConnection') as http:
    response = http.return_value.getresponse.return_value
    response.status = 200
    response.read.return_value = b'{"modules":[{"id":"badminton"}]}'
    assert http_ok()
    assert http.call_args.args[:2] == ('127.0.0.1', 18790)
    http.return_value.request.assert_called_once_with('GET', '/api/modules')
    (data / 'web-account.local.json').touch()
    assert not http_ok()
    response.status = 401
    response.getheader.return_value = None
    assert not http_ok()
    response.getheader.return_value = 'required'
    assert http_ok()
    response.getheader.assert_called_with('X-Badminton-Login')
`);

scenario('异常分发包在停服前被拒绝', `
for bad in [bundle('abc1234'), bundle(dirty=True), bundle(extra='data/tasks.json'),
            bundle(extra='../other'), b'broken']:
    with raises(RuntimeError):
        deploy(bad, new.name)
    assert not calls and not new.exists() and current.resolve() == old
`);

scenario('新版健康检查失败时回退并重新验收旧版', `
checks = []
def healthy():
    checks.append(current.resolve())
    return checks[-1] == old
ns['_http_ok'] = healthy
with raises(RuntimeError):
    deploy(bundle(), new.name)
assert new in checks and checks[-1] == old and current.resolve() == old
assert all((proc / p / 'cwd').resolve() == old for p in ('101', '102'))
assert owner.exists()
`);
