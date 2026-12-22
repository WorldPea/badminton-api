import { main } from './index.ts';

// 终端环境可能关掉了证书校验。这里要带着模型密钥联网，显式恢复。
delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
process.exitCode = await main(process.argv.slice(2));
