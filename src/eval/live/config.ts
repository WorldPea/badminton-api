import fs from 'node:fs';
import { agentSettings, type AgentSettings } from '../../modules/badminton/agent/index.ts';

/** 真实模型评测只从明确指定的独立文件或环境变量读取模型配置，不读取 agent.local.json。 */

export type ConfigSource = 'file' | 'env' | 'none';

export type ConfigCheck = {
  source: ConfigSource;
  configured: boolean;
  valid: boolean;
  model?: string;
  host?: string;
  error?: string;
};

export type LoadedLiveConfig = {
  check: ConfigCheck;
  settings?: AgentSettings;
};

export const ENV_NAMES = {
  config: 'LIVE_EVAL_CONFIG',
  baseUrl: 'LIVE_EVAL_BASE_URL',
  model: 'LIVE_EVAL_MODEL',
  apiKey: 'LIVE_EVAL_API_KEY',
} as const;

type Env = Record<string, string | undefined>;

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const missingError = '模型配置缺少 baseUrl 或 model';
const invalidError = '模型配置无效：远程地址需使用 HTTPS 并填写密钥，本机地址可用 HTTP，地址不能带查询参数、用户名密码或锚点';

function fromRaw(raw: Record<string, unknown>, source: ConfigSource): LoadedLiveConfig {
  const baseUrl = text(raw.baseUrl);
  const model = text(raw.model);
  if (!baseUrl || !model) {
    return { check: { source, configured: true, valid: false, error: missingError } };
  }
  try {
    const settings = agentSettings(raw);
    return {
      check: { source, configured: true, valid: true, model: settings.model, host: settings.url.host },
      settings,
    };
  } catch {
    return { check: { source, configured: true, valid: false, error: invalidError } };
  }
}

export function loadLiveConfig(options: { configPath?: string; env?: Env } = {}): LoadedLiveConfig {
  const env = options.env ?? process.env;
  const path = options.configPath ?? text(env[ENV_NAMES.config]);
  if (path) {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(path, 'utf8'));
    } catch {
      return { check: { source: 'file', configured: true, valid: false, error: '独立配置文件无法读取或不是有效 JSON' } };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { check: { source: 'file', configured: true, valid: false, error: missingError } };
    }
    return fromRaw(raw as Record<string, unknown>, 'file');
  }

  const baseUrl = text(env[ENV_NAMES.baseUrl]);
  const model = text(env[ENV_NAMES.model]);
  const apiKey = text(env[ENV_NAMES.apiKey]);
  if (!baseUrl && !model && !apiKey) {
    return { check: { source: 'none', configured: false, valid: false } };
  }
  return fromRaw({ baseUrl, model, apiKey: apiKey ?? '' }, 'env');
}
