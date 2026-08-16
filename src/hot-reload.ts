import { registerHooks } from 'node:module';
import { readFileSync, watch, type FSWatcher } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { load as loadYaml } from 'js-yaml';
import type { Context } from '@deepseek-ai/cordis';
import { hotState } from '../packages/qqbot-host/src/state.ts';

/**
 * In-process hot reload for the qqbot-host plugin (no process restart).
 *
 * How it works:
 * 1. A synchronous `registerHooks` resolve hook rewrites every import whose
 *    PARENT lives inside `packages/qqbot-host/` and whose target is a plugin
 *    source file (except state.ts) by appending `?v=<version>`. Node's module
 *    cache keys on the full URL, so a bumped version re-evaluates the plugin
 *    source while harness/node_modules modules stay cached.
 * 2. A recursive fs.watch on the plugin directory and the config file detects
 *    edits (debounced). state.ts is never re-evaluated, so the conversation
 *    manager and its maps survive every reload.
 * 3. On change: import the plugin entry under a fresh `?hot=<version>` query
 *    (fresh module), read+validate the live config from qqbot.patch.yml, then
 *    dispose the old instance (stop its gateway client, drain its queues) and
 *    apply the new one — the new apply migrates live conversations/settings
 *    out of `hotState.last` (see ConversationManager.adoptFrom).
 * 4. Any failure (syntax error, bad config, apply throw) leaves the previous
 *    instance untouched where possible, or rolls back to it otherwise.
 *
 * This module itself is the reloader and is never reloaded; editing files
 * under src/ (the boot shell) still requires a process restart.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_DIR = path.join(ROOT, 'packages', 'qqbot-host');
const ENTRY_JS = path.join(PLUGIN_DIR, 'index.js');
const CONFIG_YML = path.join(ROOT, 'config', 'qqbot.patch.yml');

const PKG_MARK = '/packages/qqbot-host/';
const SRC_MARK = '/packages/qqbot-host/src/';

let reloadVersion = 0;

/**
 * Rewrite plugin-source imports (excluding state.ts) with the current version
 * so a reload re-evaluates exactly the reloadable files. Registered at module
 * evaluation time — src/index.ts imports this module BEFORE anything else so
 * the hooks are live before the Cordis loader imports the plugin.
 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ?? '';
    if (!parent.includes(PKG_MARK)) return nextResolve(specifier, context);
    const resolved = nextResolve(specifier, context);
    const url = resolved.url;
    // state.ts is the state container: it must NEVER be re-evaluated, or the
    // conversation manager and its maps would be recreated on every reload.
    if (url.includes(SRC_MARK) && !url.endsWith('/state.ts')) {
      return { ...resolved, url: `${url}?v=${reloadVersion}` };
    }
    return resolved;
  },
});

/** Read the qqbot-host config block out of config/qqbot.patch.yml (raw, unvalidated). */
export function readLiveConfig(): Record<string, unknown> | null {
  try {
    const parsed = loadYaml(readFileSync(CONFIG_YML, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) return null;
    for (const patch of parsed) {
      const insert = (patch as { insert?: unknown })?.insert;
      if (!Array.isArray(insert)) continue;
      const row = (insert as Array<{ id?: string; config?: unknown }>).find((r) => r?.id === 'qqbot-host');
      const config = row?.config;
      if (config && typeof config === 'object') return config as Record<string, unknown>;
    }
    return null;
  } catch (err) {
    console.warn('[hot-reload] 读取配置失败:', err);
    return null;
  }
}

/** Validate raw config against the plugin's schema (same path Cordis uses). */
function validateConfig(raw: unknown, modConfig: unknown): unknown {
  if (raw === null || raw === undefined) throw new Error('配置为空（qqbot.patch.yml 里找不到 qqbot-host 的 config）');
  if (!modConfig || typeof modConfig !== 'object') return raw;
  const schema = (modConfig as { '~standard'?: { validate(data: unknown): { value?: unknown; issues?: unknown } } })['~standard'];
  if (!schema) return raw;
  const result = schema.validate(raw);
  if (result.issues) {
    throw new Error(`配置校验失败: ${JSON.stringify(result.issues).slice(0, 500)}`);
  }
  return result.value;
}

export interface HotReloadHandle {
  close(): void;
}

/** Watch plugin sources + config and hot-reload when they change. */
export function startHotReload(ctx: Context, enabled: boolean): HotReloadHandle {
  if (!enabled) {
    console.log('[hot-reload] 未开启（在 config/qqbot.patch.yml 设置 hotReload: true 后生效）');
    return { close() {} };
  }

  const watchers: FSWatcher[] = [];
  const pending = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  let closed = false;

  // NOTE: only watch the plugin package and the config file. Watching the
  // whole project root would hot-reload on every file the harness agent
  // itself creates or edits while working (its cwd IS the project root).
  const CONFIG_DIR = path.dirname(CONFIG_YML);
  const pluginRoot = normalizePath(PLUGIN_DIR) + '/';

  const makeOnChange =
    (dir: string) =>
    (_event: string, filename: string | null): void => {
      if (closed || !filename) return;
      const abs = normalizePath(path.resolve(dir, filename));
      if (abs.startsWith(pluginRoot)) {
        if (abs.includes('/node_modules/')) return;
      } else if (abs !== normalizePath(CONFIG_YML)) {
        return;
      }
      pending.add(abs);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void doReload(ctx, [...pending]);
        pending.clear();
      }, 300);
    };

  // fs.watch on Windows reports paths relative to the watched directory.
  try {
    watchers.push(watch(PLUGIN_DIR, { recursive: true }, makeOnChange(PLUGIN_DIR)));
    watchers.push(watch(CONFIG_DIR, { recursive: true }, makeOnChange(CONFIG_DIR)));
    console.log(`[hot-reload] 监听中：${PLUGIN_DIR} 与 ${CONFIG_YML}（改代码/配置后自动重载，无需重启）`);
  } catch (err) {
    console.error('[hot-reload] 无法启动文件监听:', err);
    return { close() {} };
  }

  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      for (const w of watchers) w.close();
    },
  };
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/');
}

async function doReload(ctx: Context, changed: string[]): Promise<void> {
  const codeChanged = changed.some((f) => f.includes('/packages/qqbot-host/') && !f.includes('/node_modules/'));
  const configChanged = changed.includes(normalizePath(CONFIG_YML));
  if (!codeChanged && !configChanged) return;

  // 串行化：同一时间只允许一个重载流程在跑。热重载可能耗时较长（要等
  // 当前轮次结束），期间用户又保存文件时，把新变更排队、当前流程结束后
  // 立即再跑一轮。否则两个并发 apply 会各自创建网关客户端并连接，旧实例
  // 无法被正确关闭 —— 多条消息同时被多个实例处理，造成重复回复（多开）。
  if (reloading) {
    reloadQueued = true;
    return;
  }
  reloading = true;
  try {
    for (;;) {
      await doReloadOnce(ctx, changed);
      changed = [];
      if (!reloadQueued) break;
      reloadQueued = false;
      console.log('[hot-reload] 重载期间又有新变更，继续重载…');
    }
  } finally {
    reloading = false;
  }
}

let reloading = false;
let reloadQueued = false;

async function doReloadOnce(ctx: Context, changed: string[]): Promise<void> {
  const codeChanged = changed.some((f) => f.includes('/packages/qqbot-host/') && !f.includes('/node_modules/'));
  const configChanged = changed.includes(normalizePath(CONFIG_YML));
  // 排队轮次可能带空变更列表（Windows 上一次保存常触发两次 watch 事件，
  // 第一轮已消费掉全部变更）：空变更直接跳过，避免无意义的 dispose+apply。
  if (!codeChanged && !configChanged) return;
  const what = `${codeChanged ? '代码' : ''}${codeChanged && configChanged ? ' + ' : ''}${configChanged ? '配置' : ''}`;
  console.log(`[hot-reload] 检测到变更（${what}），重新加载…`);

  // 1. Load the fresh module and config BEFORE touching the running instance:
  //    a syntax/config error must never take the bot down.
  let fresh: { apply: (ctx: Context, config: unknown) => () => Promise<void>; Config?: unknown };
  try {
    reloadVersion += 1;
    const entryUrl = pathToFileURL(ENTRY_JS).href + `?hot=${reloadVersion}`;
    const mod = (await import(entryUrl)) as {
      apply: (ctx: Context, config: unknown) => () => Promise<void>;
      Config?: unknown;
    };
    if (typeof mod.apply !== 'function') throw new Error('插件入口没有导出 apply()');
    fresh = mod;
  } catch (err) {
    hotState.lastReloadError = describe(err);
    console.error(`[hot-reload] 加载新代码失败，继续运行当前实例:\n${hotState.lastReloadError}`);
    return;
  }

  const raw = readLiveConfig();
  let config: unknown;
  try {
    config = validateConfig(raw, fresh.Config);
  } catch (err) {
    hotState.lastReloadError = describe(err);
    console.error(`[hot-reload] 新配置无效，继续运行当前实例:\n${hotState.lastReloadError}`);
    return;
  }

  // 2. Swap: stop the old instance (bot client + queues), apply the new one.
  //    The new apply reads hotState.last and migrates conversations/settings.
  const previous = hotState.last;
  try {
    if (previous) await previous.disposer();
  } catch (err) {
    console.error('[hot-reload] 关闭旧实例失败（继续尝试应用新实例）:', err);
  }

  try {
    fresh.apply(ctx, config);
    hotState.reloadCount += 1;
    hotState.lastReloadError = null;
    console.log(`[hot-reload] #${hotState.reloadCount} 重载成功（${what}；会话与参数已保留）`);
  } catch (err) {
    hotState.lastReloadError = describe(err);
    console.error(`[hot-reload] 应用新实例失败:\n${hotState.lastReloadError}`);
    // 3. Rollback: re-apply the previous module+config so the bot keeps running.
    if (previous) {
      try {
        const prevMod = previous.module as { apply: (ctx: Context, config: unknown) => () => Promise<void> };
        prevMod.apply(ctx, previous.config);
        console.log('[hot-reload] 已回滚到上一个可用实例');
      } catch (rollbackErr) {
        console.error('[hot-reload] 回滚失败，机器人已停止响应，请手动重启:', rollbackErr);
      }
    }
  }
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.stack ?? err.message;
  return String(err);
}
