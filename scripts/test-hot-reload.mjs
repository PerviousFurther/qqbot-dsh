// E2E for the in-process hot reload (no process restart):
// boots the harness, starts the watcher, touches a plugin source file, and
// asserts the plugin re-applies in place — fresh module instance, state.ts
// (conversation container) shared, no errors. No QQ/gateway connection needed.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// hot-reload must evaluate BEFORE boot: its side effect registers the module
// resolve hooks the loader relies on.
import { startHotReload } from '../src/hot-reload.ts';
import { bootBot } from '../src/boot.ts';
import { hotState } from '../packages/qqbot-host/src/state.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = path.join(ROOT, 'packages', 'qqbot-host', 'src', 'summarize.ts');
const MARKER = '\n// hot-reload probe\n';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForReload(targetCount, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hotState.reloadCount >= targetCount) return;
    await sleep(100);
  }
  throw new Error(`等待第 ${targetCount} 次重载超时（当前 ${hotState.reloadCount}，上次错误：${hotState.lastReloadError}）`);
}

const { ctx } = await bootBot();
console.log('[test-hot-reload] harness booted, starting watcher…');
const handle = startHotReload(ctx, true);

const original = readFileSync(TARGET, 'utf8');
let failed = false;

try {
  const disposerBefore = hotState.last?.disposer;
  const managerBefore = hotState.last?.manager;

  // 1st reload: append a probe comment to a plugin source file.
  appendFileSync(TARGET, MARKER);
  await waitForReload(1, 20000);
  if (hotState.lastReloadError) throw new Error(`第 1 次重载失败：${hotState.lastReloadError}`);
  if (hotState.last?.disposer === disposerBefore) throw new Error('重载后 disposer 未变化（插件没有重新 apply）');
  if (hotState.last?.manager === managerBefore) throw new Error('重载后 manager 未变化（预期新实例）');
  console.log('[test-hot-reload] #1 代码改动已热重载（插件重新 apply，实例已替换）');

  // 2nd reload: restore the file (config untouched, code change again).
  writeFileSync(TARGET, original);
  await waitForReload(2, 20000);
  if (hotState.lastReloadError) throw new Error(`第 2 次重载失败：${hotState.lastReloadError}`);
  console.log('[test-hot-reload] #2 还原文件已热重载');

  // 3rd phase: broken code must NOT take the bot down — reload fails, the
  // previous instance keeps running, and fixing the file resumes reloads.
  const disposerBroken = hotState.last?.disposer;
  writeFileSync(TARGET, original + '\nthis is not valid typescript !!!\n');
  await sleep(2500);
  if (hotState.reloadCount !== 2) throw new Error(`损坏代码不应计入成功重载（当前 reloadCount=${hotState.reloadCount}）`);
  if (!hotState.lastReloadError) throw new Error('损坏代码应记录 lastReloadError');
  if (hotState.last?.disposer !== disposerBroken) throw new Error('损坏代码不应替换运行中的实例');
  console.log('[test-hot-reload] #3 损坏代码已安全拒绝（继续运行上一个实例）');

  writeFileSync(TARGET, original);
  await waitForReload(3, 20000);
  if (hotState.lastReloadError) throw new Error(`第 4 次重载失败：${hotState.lastReloadError}`);
  console.log('[test-hot-reload] #4 修复后重载恢复');

  // 5th phase: config-only change (config/qqbot.patch.yml) reloads in place.
  const CONFIG_YML = path.join(ROOT, 'config', 'qqbot.patch.yml');
  const configOriginal = readFileSync(CONFIG_YML, 'utf8');
  const configTouched = configOriginal.replace('showThinking: true', 'showThinking: false');
  if (configTouched === configOriginal) throw new Error('测试配置锚点 showThinking: true 不存在');
  writeFileSync(CONFIG_YML, configTouched);
  await waitForReload(4, 20000);
  if (hotState.lastReloadError) throw new Error(`配置重载失败：${hotState.lastReloadError}`);
  console.log('[test-hot-reload] #5 配置改动已热重载');

  writeFileSync(CONFIG_YML, configOriginal);
  await waitForReload(5, 20000);
  console.log('[test-hot-reload] #6 配置还原已热重载');

  console.log('[test-hot-reload] PASS');
} catch (err) {
  failed = true;
  console.error('[test-hot-reload] FAIL:', err instanceof Error ? err.message : err);
} finally {
  handle.close();
  if (readFileSync(TARGET, 'utf8') !== original) writeFileSync(TARGET, original);
  const CONFIG_YML = path.join(ROOT, 'config', 'qqbot.patch.yml');
  const configCurrent = readFileSync(CONFIG_YML, 'utf8');
  if (configCurrent.includes('showThinking: false')) {
    writeFileSync(CONFIG_YML, configCurrent.replace('showThinking: false', 'showThinking: true'));
  }
  await ctx.fiber.dispose();
  process.exit(failed ? 1 : 0);
}
