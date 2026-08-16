import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load as loadYaml } from 'js-yaml';

/**
 * 命令行交互：QQ 开放平台机器人凭据（AppID / AppSecret）的输入与写回。
 *
 * 两个触发点（见调用方）：
 * 1. 首次启动：config/qqbot.patch.yml 里凭据为空时，启动壳（src/index.ts）
 *    在 boot 之前交互式询问并写回配置（后续启动不再询问）。
 * 2. 凭据被服务器拒绝：网关客户端（official.ts）收到 HTTP 400/401/403 时，
 *    插件回调这里重新询问并写回配置（热重载自动生效；hotReload 关闭时插件
 *    直接调用 setCredentials 重连）。
 *
 * 本模块位于 src/（不属于热重载范围），且被插件通过相对路径引用时也不会被
 * 版本化（热重载的 resolve hook 只重写 packages/qqbot-host/ 内的源码），
 * 因此跨重载只有一份实例 —— 输入流程的串行锁与节流在这里是进程级的。
 *
 * 注意：写回配置是「行级文本替换」（js-yaml 的 dump 会丢掉文件里的中文注释，
 * 绝不能整体重写文件）。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONFIG_YML = path.join(ROOT, 'config', 'qqbot.patch.yml');

export interface QqCredentials {
  appId: string;
  clientSecret: string;
}

/** 进程是否可交互（stdin/stdout 都是 TTY；管道/测试环境下返回 false）。 */
export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/** 从 config/qqbot.patch.yml 读取 qqbot-host → qqbot 块的凭据；缺失或为空返回 null。 */
export function readQqCredentialsFromConfig(): QqCredentials | null {
  try {
    const parsed = loadYaml(readFileSync(CONFIG_YML, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) return null;
    for (const patch of parsed) {
      const insert = (patch as { insert?: unknown })?.insert;
      if (!Array.isArray(insert)) continue;
      const row = (insert as Array<{ id?: string; config?: unknown }>).find((r) => r?.id === 'qqbot-host');
      const qqbot = (row?.config as { qqbot?: { appId?: unknown; clientSecret?: unknown } } | undefined)?.qqbot;
      const appId = typeof qqbot?.appId === 'string' ? qqbot.appId.trim() : '';
      const clientSecret = typeof qqbot?.clientSecret === 'string' ? qqbot.clientSecret.trim() : '';
      return { appId, clientSecret };
    }
    return null;
  } catch (err) {
    console.warn('[cli] 读取配置失败:', err);
    return null;
  }
}

/**
 * 把凭据写回 config/qqbot.patch.yml（行级文本替换，保留注释）。
 * 写文件本身会触发热重载（配置被监听），插件凭据失效后重新输入即自动生效。
 */
export function writeQqCredentialsToConfig(appId: string, clientSecret: string): void {
  let content = readFileSync(CONFIG_YML, 'utf8');
  content = setConfigValue(content, 'appId', appId);
  content = setConfigValue(content, 'clientSecret', clientSecret);
  writeFileSync(CONFIG_YML, content);
}

/** 单行交互输入（明文回显；本地机器使用，保持简单）。 */
let rl: ReturnType<typeof createInterface> | null = null;
let pendingResolver: ((answer: string) => void) | null = null;

function promptLine(prompt: string): Promise<string> {
  // 复用同一个 readline 实例：反复 close/新建接口会丢掉未读的管道输入。
  if (!rl) {
    rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.on('close', () => {
      // stdin 关闭（EOF/进程退出）：放掉挂起的输入，避免进程悬挂。
      rl = null;
      pendingResolver?.('');
      pendingResolver = null;
    });
  }
  return new Promise((resolve) => {
    pendingResolver = resolve;
    rl!.question(prompt, (answer) => {
      pendingResolver = null;
      resolve(answer.trim());
    });
  });
}

let prompting: Promise<QqCredentials | null> | null = null;
let lastPromptAt = 0;
/** 两次凭据询问之间的最小间隔（毫秒）：凭据持续被拒时避免每 3 秒打扰一次。 */
const PROMPT_THROTTLE_MS = 30_000;

/**
 * 交互式询问 AppID / AppSecret。串行（同一时间只有一个输入流程在跑，
 * 重载产生的新实例不会叠加第二个提示）；30 秒内不重复询问；非交互环境
 * 直接返回 null。用户输入为空（直接回车）视为放弃，返回 null。
 */
export function promptCredentials(context: string): Promise<QqCredentials | null> {
  const now = Date.now();
  if (now - lastPromptAt < PROMPT_THROTTLE_MS) return Promise.resolve(null);
  if (prompting) return prompting;
  prompting = (async (): Promise<QqCredentials | null> => {
    lastPromptAt = Date.now();
    if (!isInteractive()) {
      console.warn('[cli] 当前不是交互式终端，跳过凭据询问；请填写 config/qqbot.patch.yml → qqbot 后重启。');
      return null;
    }
    console.log(`\n${context}`);
    console.log('（直接回车 = 放弃，不写入配置）');
    const appId = await promptLine('AppID（机器人 AppID）: ');
    if (!appId) return null;
    const clientSecret = await promptLine('AppSecret（机器人 AppSecret）: ');
    if (!clientSecret) return null;
    return { appId, clientSecret };
  })().finally(() => {
    prompting = null;
  });
  return prompting;
}

/**
 * 首次启动兜底：配置里没有凭据时询问并写回（幂等）。
 * 非交互环境（测试/CI）只告警不阻塞。--self-test 等不需要网关的模式跳过。
 */
export async function ensureQqCredentials(skip = false): Promise<void> {
  if (skip) return;
  const existing = readQqCredentialsFromConfig();
  if (existing?.appId && existing.clientSecret) {
    console.log('[cli] 已从配置读取 QQ 凭据（appId=' + existing.appId + '）');
    return;
  }
  const creds = await promptCredentials('首次启动：配置里没有 QQ 开放平台凭据，请输入');
  if (!creds) return;
  writeQqCredentialsToConfig(creds.appId, creds.clientSecret);
  console.log('[cli] 凭据已写入 config/qqbot.patch.yml（后续启动不再询问；保存文件也会热重载生效）。');
}

/** 行级替换 `key: value`（value 到行尾第一个空白/# 为止），保留行内注释。 */
function setConfigValue(content: string, key: string, value: string): string {
  const re = new RegExp(`^(\\s*${key}:\\s*)[^\\s#]+`, 'm');
  const match = re.exec(content);
  if (!match) throw new Error(`config/qqbot.patch.yml 中找不到 ${key}: 行`);
  const escaped = value.replace(/'/g, "''"); // YAML 单引号转义
  return `${content.slice(0, match.index)}${match[1]}'${escaped}'${content.slice(match.index + match[0].length)}`;
}
