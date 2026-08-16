// CLI 凭据交互测试：模拟真实 TTY 输入节奏（逐行输入，间隔 600ms），
// 验证 ensureQqCredentials 询问 AppID/AppSecret 并写回配置；结束时还原配置。
// 运行：node scripts/test-cli-prompt.mjs
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_YML = path.join(ROOT, 'config', 'qqbot.patch.yml');
const configOriginal = readFileSync(CONFIG_YML, 'utf8');

const childCode = `
Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
const cli = await import(${JSON.stringify(new URL('../src/cli.ts', import.meta.url).href)});
await cli.ensureQqCredentials(false);
const creds = cli.readQqCredentialsFromConfig();
console.log('after ensure:', JSON.stringify(creds));
process.exit(creds?.appId === 'appid-逐行一' && creds?.clientSecret === 'secret-逐行二' ? 0 : 1);
`;

const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
  stdio: ['pipe', 'inherit', 'inherit'],
});
child.stdin.write('appid-逐行一\n');
setTimeout(() => child.stdin.write('secret-逐行二\n'), 600);
setTimeout(() => child.stdin.end(), 1500);
child.on('exit', (code) => {
  writeFileSync(CONFIG_YML, configOriginal); // 还原（凭据留空）
  console.log(code === 0 ? 'PASS  交互输入凭据并写回配置' : 'FAIL  交互输入凭据');
  process.exit(code ?? 1);
});
