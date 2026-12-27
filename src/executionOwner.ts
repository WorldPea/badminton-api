import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from './config.ts';

const marker = '.booking-executor';
const occupied = '此数据目录已有订场执行者，未启动。若上次异常退出，请先运行 node src/reviewExecution.ts 核对。';

function ownerFile(dir: string, kind: 'server' | 'cli' | 'review') {
  return path.join(dir, `${kind}-${process.pid}-${randomUUID()}`);
}

function lease(file: string) {
  let released = false;
  return {
    release(scheduler?: { canRelease(): boolean }) {
      if (released) return;
      if (scheduler && !scheduler.canRelease()) {
        console.error('任务保存或交易尚未确认。请先运行 node src/reviewExecution.ts 核对。');
        return;
      }
      // 只移除自己创建的文件，不能清掉后来取得执行权的进程。
      try {
        fs.unlinkSync(file);
        fs.rmdirSync(path.dirname(file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('无法清理订场执行标记，请检查数据目录。');
      }
      released = true;
    },
  };
}

/** 服务端和确认建单的命令行共享执行权。异常退出时保留标记，不按年龄接管。 */
export function acquireExecution(kind: 'server' | 'cli') {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const dir = path.join(fs.realpathSync(DATA_DIR), marker);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(occupied);
    throw new Error('无法创建订场执行标记，请检查数据目录权限。');
  }
  const file = ownerFile(dir, kind);
  try {
    fs.writeFileSync(file, os.hostname(), { flag: 'wx', mode: 0o600 });
    return lease(file);
  } catch {
    // 尚未开始读取任务，只有空目录允许清理。
    try { fs.rmdirSync(dir); } catch {}
    throw new Error('无法保存订场执行标记，未启动。');
  }
}

/** 只允许复核同一主机上已确定退出的进程。PID 被复用或无法判断时保持暂停。 */
export function interruptedExecution() {
  const dir = path.join(fs.realpathSync(DATA_DIR), marker);
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('执行标记异常，不能接管。');
  const files = fs.readdirSync(dir);
  const match = files.length === 1 && /^(server|cli|review)-(\d+)-[0-9a-f-]{36}$/.exec(files[0]);
  if (!match) throw new Error('执行标记不完整，不能接管。');
  const file = path.join(dir, files[0]);
  if (!fs.lstatSync(file).isFile() || fs.readFileSync(file, 'utf8') !== os.hostname()) {
    throw new Error('无法确认原执行者所在主机，不能接管。');
  }
  const pid = Number(match[2]);
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw new Error('无法核实执行者是否退出，不能接管。');
    return {
      file,
      claim() {
        // 两个核对命令同时确认时，只有一个能改名成功。核对中断后仍需再次确认。
        const next = ownerFile(dir, 'review');
        fs.renameSync(file, next);
        return lease(next);
      },
    };
  }
  throw new Error('订场执行者仍在运行，不能接管。');
}
