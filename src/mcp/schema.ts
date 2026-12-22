import type { FunctionTool, JsonObject } from '../core/types.ts';
import type { AllowedTool } from './config.ts';

type Parameters = FunctionTool['function']['parameters'];

const maxText = 500;
const notes = ['title', 'description', 'default', 'examples', '$comment'];
const limits: Record<string, string[]> = {
  string: ['minLength', 'maxLength'],
  number: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'],
  integer: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'],
  boolean: [],
};

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasType = (value: unknown, type: string) =>
  type === 'integer' ? Number.isSafeInteger(value) : type === 'number' ? Number.isFinite(value) : typeof value === type;

/** 重建一个字段的定义。遇到不认识的约束返回 undefined，避免漏掉远端的限制。 */
function field(raw: unknown): JsonObject | undefined {
  if (!isObject(raw) || typeof raw.type !== 'string' || !Object.hasOwn(limits, raw.type)) return undefined;
  const { type } = raw;
  const clean: JsonObject = { type };
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'type' || notes.includes(key)) continue;
    if (key === 'enum' && type !== 'boolean') {
      // 枚举值会发给模型，只接受短文本，不能夹带换行等控制字符。
      if (!Array.isArray(value) || !value.length || value.length > 50 ||
          value.some(v => !hasType(v, type) || (typeof v === 'string' && !/^[^\p{Cc}\p{Cf}]{1,64}$/u.test(v)))) return undefined;
    } else if (!limits[type].includes(key) || !Number.isFinite(value)) return undefined;
    else if (type === 'string' && (!Number.isSafeInteger(value) || Number(value) < 0)) return undefined;
    clean[key] = value;
  }
  if (type === 'string') clean.maxLength = Math.min(Number(clean.maxLength ?? maxText), maxText);
  return clean;
}

/** 只支持字段均为简单类型的对象。远端的说明文字不会保留。 */
export function safeParameters(raw: unknown): Parameters | undefined {
  if (!isObject(raw) || raw.type !== 'object') return undefined;
  const { properties = {}, required = [], additionalProperties = false } = raw;
  const known = ['$schema', 'type', 'properties', 'required', 'additionalProperties', ...notes];
  if (Object.keys(raw).some(k => !known.includes(k)) || typeof additionalProperties !== 'boolean' ||
      !isObject(properties) || Object.keys(properties).length > 20 || !Array.isArray(required) ||
      required.some(k => typeof k !== 'string' || !Object.hasOwn(properties, k))) return undefined;
  const clean: JsonObject = {};
  for (const [name, value] of Object.entries(properties)) {
    const definition = field(value);
    if (!/^[A-Za-z][\w-]{0,63}$/.test(name) || !definition) return undefined;
    clean[name] = definition;
  }
  return { type: 'object', properties: clean, required: [...new Set(required)], additionalProperties: false };
}

/** 本地白名单和远端只读声明缺一不可。提示只用于排除工具，不能证明工具真的只读。 */
export function selectTools(allowed: AllowedTool[], remote: JsonObject[]): FunctionTool[] {
  return allowed.flatMap(({ name, description }) => {
    const found = remote.filter(tool => tool.name === name);
    if (found.length !== 1) return [];
    const [{ annotations, execution, inputSchema }] = found;
    if (!isObject(annotations) || annotations.readOnlyHint !== true ||
        (annotations.destructiveHint !== undefined && annotations.destructiveHint !== false)) return [];
    // 只能以异步任务方式调用的工具不在支持范围内。
    if (isObject(execution) && execution.taskSupport === 'required') return [];
    const parameters = safeParameters(inputSchema);
    return parameters ? [{ type: 'function' as const, function: { name, description, parameters } }] : [];
  });
}

export function validArgs({ properties, required }: Parameters, args: JsonObject): boolean {
  return required.every(k => Object.hasOwn(args, k)) && Object.entries(args).every(([key, value]) => {
    if (!Object.hasOwn(properties, key)) return false;
    const rule = properties[key] as any;
    if (!hasType(value, rule.type) || (rule.enum && !rule.enum.includes(value))) return false;
    // JSON Schema 按码点计算字符串长度。
    const length = typeof value === 'string' ? [...value].length : 0;
    const n = Number(value);
    return !(length < rule.minLength || length > rule.maxLength || n < rule.minimum || n > rule.maximum ||
      n <= rule.exclusiveMinimum || n >= rule.exclusiveMaximum);
  });
}
