import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * read 只读取信息，confirm 只生成待人工确认的草稿，write 会改变外部或本机状态。
 * 模型只能触发前两级，写操作用 defineWrite() 单独声明，不进入工具注册中心。
 */
export type Level = 'read' | 'confirm' | 'write';
export type ModelLevel = Exclude<Level, 'write'>;

export function assertModelLevel(level: unknown): asserts level is ModelLevel {
  if (level !== 'read' && level !== 'confirm') throw new Error('写操作不能注册为模型工具。');
}

const modelScope = new AsyncLocalStorage<true>();

/**
 * 执行由模型选中的工具。此范围内既不能签发也不能使用授权，处理函数误接写操作时会报错。
 * 只能拦住从这里发起的调用。定时器、事件等由外部触发的回调不在范围内，不能把“没被拦下”当成用户已经同意。
 */
export function runForModel<Result>(task: () => Result): Result {
  return modelScope.run(true, () => {
    const result = task();
    // 可等待的结果在范围内等待，否则自定义的 then() 会在离开范围之后才执行。
    if (typeof (result as { then?: unknown } | null | undefined)?.then !== 'function') return result;
    return (async () => await result)() as Result;
  });
}

function assertHuman() {
  if (modelScope.getStore()) throw new Error('模型不能授权或执行写操作。');
}

/** 一项需要用户单独同意的内容。 */
export type AuthRule<Item extends string = string> = {
  /** 缺少这一项时，整个操作不能执行。 */
  required?: boolean;
  /** 只有另一项也已授权时才有效。 */
  needs?: Item;
  /** 必须同时给出限额，以最小货币单位的正整数表示。 */
  limit?: boolean;
  /** 限额不得超过另一项的限额。 */
  within?: Item;
  /** 不满足 required 或 needs 时的提示。 */
  denied: string;
};

type Limited = { limit: true };
/** 各项的授权结果。带限额的项是限额数值，其余为 true，未授权的项不存在。 */
export type Granted<Rules> = { readonly [Item in keyof Rules]?: Rules[Item] extends Limited ? number : true };
/** 每一项都要明确写出，未授权写 false。限额可以传函数，确认前置项有效后才计算。 */
export type Claims<Rules> = {
  [Item in keyof Rules]: false | (Rules[Item] extends Limited ? number | (() => number) : true);
};

declare const issued: unique symbol;
/** 一次人工确认的结果，只能由 authorize() 签发，使用一次后失效。 */
export type Permit<Rules> = { readonly [issued]: true; readonly granted: Granted<Rules> };

const has = (record: object, key: string) => Object.hasOwn(record, key);

/**
 * 声明一个写操作：需要哪些独立授权项、各自的限额，以及取得授权后做什么。
 * authorize() 只能由接收用户提交的入口调用，参数取自用户本次勾选和填写的内容，不能取自模型输出、会话或偏好。
 * execute() 先作废授权再执行。失败或结果未知时也不能用同一份授权重试。
 */
export function defineWrite<const Rules extends { [Item in keyof Rules]: AuthRule<Extract<keyof Rules, string>> }, Input, Output>(
  { name, rules, run }: { name: string; rules: Rules; run: (input: Input, granted: Granted<Rules>) => Output },
) {
  const pending = new WeakSet<object>();
  return {
    name,
    level: 'write' as const,

    authorize(claims: Claims<Rules>): Permit<Rules> {
      assertHuman();
      if (Object.keys(claims).some(item => !has(rules, item))) throw new Error(`${name}没有这个授权项。`);
      const granted: Record<string, number | true> = Object.create(null);
      for (const [item, { required, needs, limit, within, denied }] of Object.entries<AuthRule>(rules)) {
        // 只认提交方自己写明的项，从原型继承来的不算同意。
        const claim: unknown = has(claims, item) ? (claims as Record<string, unknown>)[item] : undefined;
        if (claim === false || claim === undefined) {
          if (required) throw new Error(denied);
          continue;
        }
        if (needs && !has(granted, needs)) throw new Error(denied);
        const value: unknown = typeof claim === 'function' ? claim() : claim;
        if (limit) {
          const ceiling = within ? Number(granted[within]) : Infinity;
          if (!Number.isSafeInteger(value) || Number(value) <= 0 || !(Number(value) <= ceiling)) throw new Error('授权限额无效或超过上限。');
        } else if (value !== true) throw new Error(denied);
        granted[item] = value as number | true;
      }
      const permit = Object.freeze({ granted: Object.freeze(granted) }) as unknown as Permit<Rules>;
      pending.add(permit);
      return permit;
    },

    execute(permit: Permit<Rules>, input: Input): Output {
      assertHuman();
      if (!pending.delete(permit)) throw new Error(`${name}的授权无效或已使用，请重新确认。`);
      return run(input, permit.granted);
    },
  };
}
