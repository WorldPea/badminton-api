import { defaultBadReply } from './client.ts';
import { assertModelLevel, runForModel, type ModelLevel } from './permission.ts';
import type { FunctionTool, JsonObject, ToolCall } from './types.ts';

export type ToolParameters = FunctionTool['function']['parameters'];
type Call<Name extends string> = Pick<ToolCall<Name>, 'name' | 'args'>;

/**
 * 一个模型工具的完整声明。Context 是本次请求交给处理函数的数据和能力，Result 由使用方约定，
 * 接入 runAgent() 时为 { reply } 或 { feedback }。
 */
export type ToolSpec<Context, Result, Name extends string = string> = {
  name: Name;
  /** 只有 read 和 confirm 两级。写操作见 permission.ts 的 defineWrite()。 */
  level: ModelLevel;
  /** 说明和参数在每轮开始时确定，函数形式可以按 context 变化。 */
  description: string | ((context: Context) => string);
  parameters: ToolParameters | ((context: Context) => ToolParameters);
  /** 只在工具已注册、本轮已开放且参数全部合规时执行。 */
  run: (call: Call<Name>, context: Context, signal: AbortSignal) => Result | Promise<Result>;
  /** 缺少参数或取值不合规时改为追问。省略时拒绝。多余参数始终拒绝，不会走到这里。 */
  invalid?: (call: Call<Name>, context: Context) => Result | Promise<Result>;
};

/** 一次请求内的工具，可以直接展开到 AgentSession。 */
export type ToolSession<Result, Name extends string = string> = {
  /** 开始新的一轮，返回发给模型的定义。 */
  tools: () => FunctionTool<Name>[];
  /** 执行本轮的一次调用。每轮只能执行一次，再次执行前必须重新调用 tools()。 */
  execute: (call: { name: string; args: JsonObject }, signal: AbortSignal) => Promise<Result>;
};

/** unknown 未注册，closed 本轮未开放或已经执行过，arguments 参数多余或不合规。 */
export class ToolRejectedError extends Error {
  readonly reason: 'unknown' | 'closed' | 'arguments';

  constructor(message: string, reason: ToolRejectedError['reason']) {
    super(message);
    this.reason = reason;
  }
}

const keywords: Record<string, string[]> = {
  string: ['enum', 'minLength', 'maxLength'],
  number: ['enum', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'],
  integer: ['enum', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'],
  boolean: [],
  array: ['items', 'minItems', 'maxItems'],
};

/** 遇到不会校验的类型或约束就报错，避免声明了限制却没有执行。 */
function assertSupported(rule: any): void {
  const type = String(rule?.type);
  if (!Object.hasOwn(keywords, type) || Object.keys(rule).some(key => !['type', 'description', ...keywords[type]].includes(key)))
    throw new Error('工具参数使用了不支持的类型或约束。');
  if (rule.items !== undefined) assertSupported(rule.items);
}

function matches(value: unknown, rule: any): boolean {
  const { type } = rule;
  const typed = type === 'integer' ? Number.isSafeInteger(value) : type === 'number' ? Number.isFinite(value)
    : type === 'array' ? Array.isArray(value) : typeof value === type;
  if (!typed || (rule.enum && !rule.enum.includes(value))) return false;
  if (Array.isArray(value)) {
    return !(value.length < rule.minItems || value.length > rule.maxItems) && value.every(item => !rule.items || matches(item, rule.items));
  }
  // JSON Schema 按码点计算字符串长度。
  const length = typeof value === 'string' ? [...value].length : 0;
  const n = Number(value);
  return !(length < rule.minLength || length > rule.maxLength || n < rule.minimum || n > rule.maximum ||
    n <= rule.exclusiveMinimum || n >= rule.exclusiveMaximum);
}

/**
 * 一个业务模块的全部模型工具。每个模块各建一个实例，不同实例互相看不到对方的工具。
 * 创建后不能增删，发给模型的顺序与声明顺序一致。
 */
export class ToolRegistry<Context, Result, Name extends string = string> {
  readonly #module: string;
  readonly #specs = new Map<string, Readonly<ToolSpec<Context, Result, Name>>>();
  readonly #rejected: string;

  /** rejected 是调用被拒绝时的提示。module 只用于开发时定位错误。 */
  constructor(module: string, specs: readonly ToolSpec<Context, Result, Name>[], rejected = defaultBadReply) {
    this.#module = module;
    this.#rejected = rejected;
    for (const spec of specs) {
      assertModelLevel(spec.level);
      if (this.#specs.has(spec.name)) throw new Error(`${module} 重复注册了工具 ${spec.name}。`);
      const { parameters } = spec;
      this.#specs.set(spec.name, Object.freeze({ ...spec, parameters: typeof parameters === 'function' ? parameters : structuredClone(parameters) }));
    }
  }

  /** 按声明顺序返回工具名，可以只取某一级别。 */
  names(level?: ModelLevel): Name[] {
    return [...this.#specs.values()].filter(spec => !level || spec.level === level).map(spec => spec.name);
  }

  /** 每次请求建一个。open 在每轮开始时调用，返回这一轮开放的工具，省略时全部开放。 */
  session(context: Context, open: () => Iterable<Name> = () => this.names()): ToolSession<Result, Name> {
    let round = new Map<string, ToolParameters>();
    return {
      tools: () => {
        // 先关闭上一轮，后面任何一步出错都不会留下仍可执行的工具。
        round = new Map();
        const allowed = new Set<string>(open());
        for (const name of allowed) if (!this.#specs.has(name)) throw new Error(`${this.#module} 没有注册工具 ${name}。`);
        const tools = [...this.#specs.values()].filter(spec => allowed.has(spec.name)).map(({ name, description, parameters }) => ({
          type: 'function' as const,
          function: {
            name,
            description: typeof description === 'function' ? description(context) : description,
            parameters: structuredClone(typeof parameters === 'function' ? parameters(context) : parameters),
          },
        }));
        for (const tool of tools) Object.values(tool.function.parameters.properties).forEach(assertSupported);
        // 校验用另一份副本，调用方改动返回的定义不会放宽限制。
        round = new Map(tools.map(tool => [tool.function.name, structuredClone(tool.function.parameters)]));
        return tools;
      },

      execute: async ({ name, args }, signal) => {
        const reject = (reason: ToolRejectedError['reason']) => new ToolRejectedError(this.#rejected, reason);
        const spec = this.#specs.get(name);
        const parameters = round.get(name);
        round = new Map();
        if (!spec) throw reject('unknown');
        if (!parameters) throw reject('closed');
        const { properties, required } = parameters;
        if (Object.keys(args).some(key => !Object.hasOwn(properties, key))) throw reject('arguments');
        const valid = required.every(key => Object.hasOwn(args, key)) &&
          Object.entries(args).every(([key, value]) => matches(value, properties[key]));
        const call = { name: spec.name, args };
        if (valid) return runForModel(() => spec.run(call, context, signal));
        if (!spec.invalid) throw reject('arguments');
        return runForModel(() => spec.invalid!(call, context));
      },
    };
  }
}
