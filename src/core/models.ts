import type { JsonObject } from './types.ts';

const fields = ['defaultProfile', 'profiles', 'moduleProfiles'];

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// 由宿主提供。单独使用核心时没有注册表，不限定模块标识。
let knownModuleIds: ReadonlySet<string> | undefined;

/**
 * 宿主启动时传入全部已注册模块的标识，包括暂未启用的。之后 moduleProfiles 出现其他标识就拒绝读取，
 * 避免名称拼错的业务悄悄改用默认地址。这里只登记，不读取模型配置，配置有误不会影响宿主启动。
 */
export function setKnownModuleIds(ids: readonly string[]) {
  knownModuleIds = new Set(ids);
}

/**
 * 从 agent.local.json 的内容中取出一份模型配置。没有多配置字段时按原有单模型结构整份返回。
 * 只做选择，不合并字段，也不在选中的配置有误时换用另一份。
 */
export function selectProfile(raw: JsonObject, moduleId?: string): unknown {
  if (!fields.some(key => Object.hasOwn(raw, key))) return raw;
  const { defaultProfile, profiles, moduleProfiles = {} } = raw;
  if (Object.keys(raw).some(key => !fields.includes(key)) || !isObject(profiles) || !isObject(moduleProfiles))
    throw new Error('多模型配置结构有误');
  if (Object.keys(moduleProfiles).some(id => knownModuleIds?.has(id) === false)) throw new Error('模块未注册');
  // 只要写了该模块就以所写内容为准，值无效时拒绝，不改用默认配置。
  const name = moduleId !== undefined && Object.hasOwn(moduleProfiles, moduleId) ? moduleProfiles[moduleId] : defaultProfile;
  if (typeof name !== 'string' || !Object.hasOwn(profiles, name)) throw new Error('所选模型配置不存在');
  return profiles[name];
}
