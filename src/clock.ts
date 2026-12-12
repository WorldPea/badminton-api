import type { RequestObservation } from './requestObservation.ts';
import { mtopPool, MTOP_ORIGIN, type Transport, defaultTransport } from './transport.ts';

/**
 * 服务器时钟：用 mtop.common.gettimestamp 采样本机与网关的时间差。
 *
 * 2026-12-09 本机时钟快了 10.2 秒，07:00 的「开售后 5 秒高频轮询」整段落在开售前，是当天没抢到的根因之一。
 * 准点建单不能再信本机时钟：本地时间基准用 performance.timeOrigin + performance.now()（单调，不受系统改时间影响），
 * 偏差取往返最短的 3 个样本的中位数（家宽/公司网延迟右偏，全样本中位数会被排队样本带偏，单个最小样本又不稳）。
 */

export type ClockSample = {
  /** 服务器时间 − 本地中点时间（毫秒） */
  offset: number;
  /** 往返耗时（毫秒） */
  rtt: number;
};

export type ClockEstimate = {
  offset: number;
  /** 参与估计的最短往返；单程延迟按 rtt/2 估 */
  rtt: number;
  samples: number;
};

/** 单调的本地毫秒时间（与 Date.now 同一量级） */
export function localNow(): number {
  return performance.timeOrigin + performance.now();
}

/** 纯函数：按往返排序取最短的 best 个，偏差取中位数 */
export function estimateOffset(samples: ClockSample[], best = 3): ClockEstimate {
  if (!samples.length) throw new Error('没有校时样本');
  const sorted = [...samples].sort((a, b) => a.rtt - b.rtt).slice(0, Math.max(1, best));
  const offsets = sorted.map((s) => s.offset).sort((a, b) => a - b);
  const mid = offsets.length >> 1;
  const offset = offsets.length % 2 ? offsets[mid] : (offsets[mid - 1] + offsets[mid]) / 2;
  return { offset: Math.round(offset), rtt: sorted[0].rtt, samples: samples.length };
}

const TIMESTAMP_URL = `${MTOP_ORIGIN}/h5/mtop.common.gettimestamp/1.0/`;

/** 取一次服务器时间；返回本地发出/收到时刻与服务器毫秒时间 */
export async function sampleOnce(transport: Transport = defaultTransport): Promise<ClockSample> {
  const sent = localNow();
  const res = await transport(TIMESTAMP_URL, { method: 'GET', headers: {}, timeoutMs: 3000 });
  const received = localNow();
  const t = Number((JSON.parse(res.text) as { data?: { t?: string } }).data?.t);
  if (!Number.isFinite(t)) throw new Error(`gettimestamp 返回异常：${res.text.slice(0, 120)}`);
  return { offset: t - (sent + received) / 2, rtt: received - sent };
}

export class ServerClock {
  offset = 0;
  rtt = 0;
  calibratedAt = 0;
  /** 上一次校时用到的样本，复核时合并 */
  private samples: ClockSample[] = [];
  private transport: Transport;

  constructor(transport: Transport = defaultTransport) {
    this.transport = transport;
  }

  /** 服务器当前毫秒时间 */
  now(): number {
    return localNow() + this.offset;
  }

  /**
   * 顺序采样 n 次（第一个样本可能带握手，丢掉）；失败的样本跳过。
   * merge = 和上一次校时的样本合在一起取往返最短的：2026-12-11 复核只采 4 次就直接覆盖，把精校结果拉偏了 18ms。
   */
  async calibrate(n: number, merge = false, observe?: (event: RequestObservation & { sampleOffset?: number }) => void): Promise<ClockEstimate> {
    const fresh: ClockSample[] = [];
    for (let i = 0; i <= n; i++) {
      const sent = Date.now();
      const start = performance.now();
      let sample: ClockSample | undefined;
      try {
        sample = await sampleOnce(this.transport);
        if (i > 0) fresh.push(sample);
      } catch {
        /* 单次失败不影响 */
      }
      if (observe) {
        try {
          observe({ kind: 'request', api: 'mtop.common.gettimestamp', sent, received: Date.now(),
            elapsedMs: performance.now() - start, sampleOffset: sample?.offset, code: sample ? 'SUCCESS' : 'NETWORK_ERROR' });
        } catch { /* 监控不能改变校时结果 */ }
      }
    }
    const samples = merge ? [...this.samples, ...fresh] : fresh;
    const est = estimateOffset(samples);
    this.samples = samples;
    this.offset = est.offset;
    this.rtt = est.rtt;
    this.calibratedAt = localNow();
    return est;
  }

  /** 按服务器时间等到 target：粗睡到最后 30ms，再自旋（setTimeout 会晚 1–4ms） */
  async waitUntil(target: number, isAlive: () => boolean = () => true): Promise<boolean> {
    for (;;) {
      const left = target - this.now();
      if (left <= 0) return isAlive();
      if (left > 30) {
        await new Promise((r) => setTimeout(r, Math.min(left - 30, 500)));
        if (!isAlive()) return false;
      } else {
        // 最后 30ms 让出事件循环但不睡：setImmediate 自旋，误差 < 1ms
        await new Promise((r) => setImmediate(r));
      }
    }
  }
}

/** 全进程共用的服务器时钟与连接池 */
export const serverClock = new ServerClock();
export { mtopPool };
