"""在云端由部署入口载入。只使用 Ubuntu 自带的 Python 标准库。"""

import fcntl
import http.client
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import time
import zipfile


ROOT = Path("/opt/badminton-api")
DATA = Path("/var/lib/badminton-api")
PROC = Path("/proc")
SERVICES = ("badminton-api.service", "badminton-watch.service")
REVISION = re.compile("[0-9a-f]{7,40}")
WEB_SNAPSHOT = re.compile(r"([0-9a-f]{7,40})-web-[0-9a-f]{8}")


class _Error(RuntimeError):
    pass


def _ctl(*args):
    result = subprocess.run(["systemctl", *args], capture_output=True, text=True, timeout=60)
    if result.returncode:
        raise _Error("systemd 操作失败，请检查两个服务的状态")
    return result.stdout.strip()


def _http_ok():
    connection = http.client.HTTPConnection("127.0.0.1", 18790, timeout=1)
    try:
        connection.request("GET", "/api/modules")
        response = connection.getresponse()
        if response.status == 401:
            return response.getheader("X-Badminton-Login") == "required"
        if response.status != 200 or (DATA / "web-account.local.json").exists():
            return False
        return any(m["id"] == "badminton" for m in json.load(response)["modules"])
    except (OSError, http.client.HTTPException, KeyError, TypeError, ValueError):
        return False
    finally:
        connection.close()


def _model_link(folder):
    link = folder / "agent.local.json"
    target = ROOT / "shared" / link.name
    if not link.is_symlink() or not target.is_file() or link.resolve() != target:
        raise _Error("订场助手模型配置缺失或链接异常，请核对 shared/agent.local.json")


def _check_model(folder, uid, gid):
    _model_link(folder)
    if not uid or not gid:
        raise _Error("不能以 root 身份检查订场助手模型配置")
    # 用网页服务的权限和实际配置解析器验证，不调用模型或启动调度。
    probe = """
import { setKnownModuleIds } from './src/core/models.ts';
import { loadAgentSettings } from './src/core/client.ts';
setKnownModuleIds(['badminton', 'knowledge', 'mcp']);
loadAgentSettings('badminton');
"""
    try:
        result = subprocess.run(
            [ROOT / "bin/node", "--input-type=module", "-e", probe], cwd=folder,
            user=uid, group=gid, extra_groups=[], env={}, timeout=5,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        raise _Error("无法以网页服务身份检查订场助手模型配置") from None
    if result.returncode:
        raise _Error("订场助手模型配置无效或网页服务不可读，请检查配置和权限")


def _tasks(restoring=False):
    path = DATA / "tasks.json"
    waiting = {}
    if not os.path.lexists(path):
        return waiting
    tasks = json.loads(path.read_bytes())
    seen = set()
    if not isinstance(tasks, list):
        raise _Error("任务文件格式异常")
    for task in tasks:
        status = task.get("status")
        if (not task.get("id") or task["id"] in seen or not isinstance(task.get("logs"), list)
                or status not in ("waiting", "running", "cancelled", "success", "failed")):
            raise _Error("任务记录异常")
        seen.add(task["id"])
        message = task.get("message", "")
        if "取消未确认" in message:
            raise _Error("任务取消未确认，请先核对")
        if (task.get("creatingAt") and not task.get("orderId")) or (
                not task.get("orderClosed") and (task.get("paymentUnknown") or re.search("结果未知|没拿到结果", message))):
            raise _Error("建单或支付结果未确认，请先核对原单")
        if status == "running":
            raise _Error("任务正在执行，暂停发布")
        if status == "waiting":
            if task.get("mode") == "watch" or task.get("immediate") or task.get("orderId") or task.get("orderClosed"):
                raise _Error("有捡漏或在途任务，暂停发布")
            if task.get("confirm") and not task.get("accountKey"):
                raise _Error("待执行任务未绑定账号，重启后无法恢复")
            # 停旧版期间跨入预检窗口，只能恢复旧版，避免任务因停机错过开抢。
            lead = 0 if restoring else 300_000
            if not isinstance(task.get("releaseAt"), int) or task["releaseAt"] <= time.time() * 1000 + lead:
                raise _Error("任务已进入开抢前 5 分钟预检窗口，暂停发布")
            # 对齐 scheduler.ts 的 recoveryAction，兼容没有 deadlineAt 的旧任务。
            end = task.get("deadlineAt")
            if end is None and type(task.get("timeoutMs")) is int:
                end = task["releaseAt"] + task["timeoutMs"]
            if type(end) is not int or end <= time.time() * 1000:
                raise _Error("等待任务的截止时间无效，重启后无法恢复")
            waiting[task["id"]] = {k: v for k, v in task.items() if k != "logs"}
    return waiting


def _build(folder, revision, *, dirty=False):
    info = json.loads((folder / "build-info.json").read_bytes())
    package = json.loads((folder / "package.json").read_bytes())
    if (not REVISION.fullmatch(revision) or info.get("revision") != revision or info.get("dirty") is not dirty
            or package.get("name") != "badminton-api" or not re.fullmatch(r"[0-9]{1,5}(\.[0-9]{1,5}){2}", package.get("version", ""))
            or package["version"] != info.get("version")):
        raise _Error("版本标识不符或包含未提交的改动")
    for item in ("src/server.ts", "src/tokenWatch.ts", "public/index.html"):
        if not (folder / item).is_file() or not (folder / item).stat().st_size:
            raise _Error("版本缺少必要的程序入口")


def _current():
    link = ROOT / "current"
    folder = link.resolve(strict=True)
    if not link.is_symlink() or folder.parent != ROOT / "releases":
        raise _Error("当前版本目录异常")
    data = folder / "data"
    if not data.is_symlink() or data.resolve(strict=True) != DATA or not DATA.is_dir():
        raise _Error("云端数据目录链接异常")
    snapshot = WEB_SNAPSHOT.fullmatch(folder.name)
    if snapshot:
        _build(folder, snapshot[1], dirty=True)
        if not (folder / "src/core/webLogin.ts").is_file() or not (DATA / "web-account.local.json").is_file():
            raise _Error("手工发布的网页登录版本缺少登录代码或账号")
    else:
        _build(folder, folder.name)
    return folder


def _running(folder, *, preflight=False):
    snapshot = WEB_SNAPSHOT.fullmatch(folder.name) if preflight else None
    for service in SERVICES:
        pid = _ctl("show", service, "-p", "MainPID", "--value")
        if _ctl("is-active", service) != "active" or not re.fullmatch("[1-9][0-9]*", pid):
            raise _Error("网页服务或监控进程未运行")
        cwd = (PROC / pid / "cwd").resolve(strict=True)
        # 首次手工上线登录页时仅重启了网页，监控还可能运行在原提交目录。
        if snapshot and service == SERVICES[1] and cwd == folder.parent / snapshot[1]:
            _build(cwd, snapshot[1])
            if ((cwd / "data").resolve(strict=True) != DATA or
                    (cwd / "src/tokenWatch.ts").read_bytes() != (folder / "src/tokenWatch.ts").read_bytes()):
                raise _Error("原监控进程的数据目录或入口不符")
        elif cwd != folder:
            raise _Error("网页服务或监控进程的运行版本不符")
        if service == SERVICES[0]:
            owner = DATA / ".booking-executor"
            files = list(owner.iterdir()) if owner.is_dir() else []
            if (owner.is_symlink() or len(files) != 1 or files[0].is_symlink() or not files[0].is_file()
                    or not re.fullmatch(f"server-{pid}-[0-9a-f-]{{36}}", files[0].name)):
                raise _Error("订场执行标记与网页进程不符，请先核对")
            identity = (PROC / pid).stat()
            _check_model(folder, identity.st_uid, identity.st_gid)
    if not _http_ok():
        raise _Error("网页服务或登录保护检查未通过")


def _preflight():
    old = _current()
    _running(old, preflight=True)
    _tasks()
    return old


def check():
    try:
        old = _preflight()
        if WEB_SNAPSHOT.fullmatch(old.name):
            return f"当前为手工发布的 {old.name}，仅允许切换到运行文件完全相同的正式包"
        return f"云端预检通过，网页和监控均运行 {old.name}，订场助手模型配置有效"
    except _Error:
        raise
    except Exception:
        raise _Error("无法核实云端目录、服务或任务，请检查后再发布") from None


def _unpack(archive, revision, stage, old):
    with zipfile.ZipFile(io.BytesIO(archive)) as package:
        for item in package.infolist():
            parts = item.filename.rstrip("/").split("/")
            if (parts[0] != "badminton-api" or "\\" in item.filename or stat.S_ISLNK(item.external_attr >> 16)
                    or any(p in ("", "..", ".", "data", "notes.local", ".booking-executor", ".git")
                           or p.endswith(".local.json") for p in parts)):
                raise _Error("只允许发布不含数据和私有配置的默认包")
        package.extractall(stage)
    folder = stage / "badminton-api"
    _build(folder, revision)
    for item in [folder, *folder.rglob("*")]:
        item.chmod(0o755 if item.is_dir() else 0o644)
    (folder / "data").symlink_to(DATA)
    for config in [*old.glob("*.local.json"), old / "notes.local"]:
        if config.is_symlink():
            target = config.resolve(strict=True)
            if ROOT / "releases" in target.parents:
                raise _Error("配置仍依赖旧版本目录，请先核对")
            (folder / config.name).symlink_to(target)
        elif config.exists():
            raise _Error("版本内存在未独立保存的配置，请先核对")
    _model_link(folder)
    return folder


def _stop():
    _tasks()
    _ctl("stop", *SERVICES)
    # 正常退出时服务自行释放执行标记。意外残留必须由人工核对，绝不代为删除。
    if os.path.lexists(DATA / ".booking-executor"):
        raise _Error("停机后执行标记未释放，服务已暂停，请先核对原单及执行标记")


def _start(folder, stage):
    current = ROOT / "current"
    if os.path.lexists(DATA / ".booking-executor"):
        raise _Error("执行权已被占用，不能启动")
    if current.resolve() != folder:
        link = stage / "current"
        link.symlink_to(folder)
        link.replace(current)
    _ctl("start", *SERVICES)
    for attempt in range(20):
        try:
            if _current() != folder:
                raise _Error("当前版本链接已变化")
            _running(folder)
            return
        except (_Error, OSError):
            if attempt == 19:
                raise
            time.sleep(0.5)


def _runtime_files(folder):
    files = {}
    for item in [folder / "package.json", folder / "src", folder / "public",
                 *(folder / "src").rglob("*"), *(folder / "public").rglob("*")]:
        if item.is_symlink():
            raise _Error("运行文件包含符号链接，无法确认与正式包一致")
        if item.is_file():
            files[item.relative_to(folder)] = item.read_bytes()
    return files


def _publish(archive, revision):
    old = _preflight()
    if old.name == revision:
        return f"当前已运行 {revision}，验收通过，未重启"
    target = ROOT / "releases" / revision
    if os.path.lexists(target):
        raise _Error("同名版本目录已存在，未覆盖")
    with tempfile.TemporaryDirectory(dir=target.parent) as temp:
        stage = Path(temp)
        candidate = _unpack(archive, revision, stage, old)
        if _preflight() != old:
            raise _Error("预检期间当前版本已变化")
        if WEB_SNAPSHOT.fullmatch(old.name) and _runtime_files(old) != _runtime_files(candidate):
            raise _Error("正式包与当前手工发布的网页登录版本内容不同，未停服")
        _stop()
        try:
            waiting = _tasks()
            if _current() != old or os.path.lexists(target):
                raise _Error("版本目录已变化")
            candidate.rename(target)
            _start(target, stage)
        except Exception:
            try:
                active = (ROOT / "current").resolve(strict=True)
                if active == target:
                    _stop()
                elif active != old:
                    raise _Error("当前版本链接已变化")
                _tasks(restoring=True)
                _start(old, stage)
            except Exception:
                raise _Error("发布未通过，未能安全恢复，请核对当前版本、服务和执行标记") from None
            raise _Error(f"发布未通过，已恢复并验收旧版 {old.name}") from None
        if _tasks(restoring=True) != waiting:
            raise _Error("新版已启动，但待执行任务与启动前不符，请核对任务，未自动重放")
    return f"已发布 {revision}，网页和监控验收通过，旧版 {old.name} 已保留"


def deploy(archive, revision):
    if not isinstance(revision, str) or not REVISION.fullmatch(revision):
        raise _Error("提交号格式错误")
    try:
        fd = os.open(ROOT / "releases", os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return _publish(archive, revision)
        finally:
            os.close(fd)
    except BlockingIOError:
        raise _Error("已有发布正在进行") from None
    except _Error:
        raise
    except Exception:
        raise _Error("发布中止，请核对分发包、当前版本和服务状态") from None
