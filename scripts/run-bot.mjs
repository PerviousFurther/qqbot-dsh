// 一键启动：官方 QQ 开放平台机器人（无需 NapCat / 无需本机装 QQ）。
// 用法：
//   node scripts/run-bot.mjs
// 或直接双击根目录 start-qqbot.bat。
//
// 前提：在 config/qqbot.patch.yml → qqbot 里填好 appId / clientSecret
// （https://q.qq.com 机器人管理端 → 开发设置）。保存后进程热重载自动连接。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

console.log('[start] 启动 qqbot（官方 QQ 开放平台 API；配置见 config/qqbot.patch.yml → qqbot）…');
const bot = spawn(process.execPath, ['src/index.ts'], { cwd: ROOT, stdio: 'inherit', env: process.env });
bot.on('error', (err) => {
  console.error('[start] qqbot 启动失败：', err.message);
  process.exit(1);
});
bot.on('exit', (code) => process.exit(code ?? 1));
process.on('SIGINT', () => bot.kill('SIGTERM'));
process.on('SIGTERM', () => bot.kill('SIGTERM'));

console.log('[start] 全部就绪。Ctrl+C 退出。');
