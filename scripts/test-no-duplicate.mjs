// E2E: hot reload must never cause duplicate replies ("多开" regression test).
//
// Boots the REAL harness + qqbot-host plugin, but with every network hop
// stubbed to local fakes:
//   - axios  : /app/getAppAccessToken -> fake token; /gateway/bot -> local ws;
//              POST /v2/.../messages -> recorded (this is how we observe
//              outgoing messages without QQ).
//   - fetch  : DeepSeek chat/completions -> canned SSE (reasoning + text,
//              finish=stop, [DONE]) so a full agent turn completes locally.
//   - ws     : a local WebSocketServer plays the QQ gateway and pushes
//              C2C_MESSAGE_CREATE Dispatch frames; it also counts live
//              connections, so a leaked (zombie) gateway client after a hot
//              reload is detectable.
//
// For every user message and every reload cycle we assert:
//   - exactly ONE ack and ONE final reply per user message,
//   - after each reload exactly ONE live ws connection (no multi-open).
//
// Run: node scripts/test-no-duplicate.mjs
import axios from 'axios';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

// ── network stubs (must be installed BEFORE boot) ─────────────────────────
// NOTE: axios v1 ships separate ESM/CJS builds. official.ts (ESM import) and
// the QQBot/ layer (CJS require) hold DIFFERENT instances — patch both so the
// whole test stays offline.
import { createRequire } from 'node:module';

let gatewayPort = 0;
let outgoing = []; // { url, pack } recorded POST /messages
let msgCounter = 0;
let gatewayFetches = 0;

const axiosGet = async (url) => {
  if (url.includes('/gateway/bot')) {
    gatewayFetches++;
    return {
      data: {
        url: `ws://127.0.0.1:${gatewayPort}`,
        shards: 1,
        session_start_limit: { total: 100, remaining: 99, reset_after: 3600000, max_concurrency: 1 },
      },
    };
  }
  throw new Error(`[stub] unexpected axios.get ${url}`);
};
const axiosPost = async (url, pack) => {
  if (url.includes('getAppAccessToken')) {
    return { data: { access_token: 'fake-token', expires_in: 7200 } };
  }
  if (url.endsWith('/messages')) {
    outgoing.push({ url, pack: { ...pack } });
    return { data: { id: `fake-msg-${++msgCounter}` } };
  }
  throw new Error(`[stub] unexpected axios.post ${url}`);
};
axios.get = axiosGet;
axios.post = axiosPost;
const cjsAxios = createRequire(import.meta.url)('axios');
cjsAxios.get = axiosGet;
cjsAxios.post = axiosPost;

const sseText = [
  'data: {"id":"c1","choices":[{"index":0,"delta":{"reasoning_content":"思考中"},"finish_reason":null}]}',
  '',
  'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"这是"},"finish_reason":null}]}',
  '',
  'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"测试回复"},"finish_reason":null}]}',
  '',
  'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  '',
  'data: {"id":"c1","usage":{"prompt_tokens":10,"completion_tokens":5,"completion_tokens_details":{"reasoning_tokens":1}}}',
  '',
  'data: [DONE]',
  '',
  '',
].join('\n');

// Force the model to present a plan via exit_plan_mode (sub-routine question).
const sseTool = [
  'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_plan_1","type":"function","function":{"name":"exit_plan_mode","arguments":""}}]},"finish_reason":null}]}',
  '',
  'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"plan\\":\\"# Test Plan\\\\n\\\\nDo it.\\"}"}}]},"finish_reason":null}]}',
  '',
  'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
  '',
  'data: {"id":"c1","usage":{"prompt_tokens":10,"completion_tokens":5,"completion_tokens_details":{"reasoning_tokens":1}}}',
  '',
  'data: [DONE]',
  '',
  '',
].join('\n');

let stubMode = 'text'; // 'text' | 'tool'

const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (typeof url === 'string' && url.includes('/chat/completions')) {
    const isTitle =
      typeof init?.body === 'string' &&
      (init.body.includes('Create a concise title') || init.body.includes('session title'));
    const sse = stubMode === 'tool' && !isTitle ? sseTool : sseText;
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(sse));
        controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      body,
    };
  }
  return origFetch(url, init);
};

// ── local fake QQ gateway ─────────────────────────────────────────────────

const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
const live = new Set();
let dispatchSeq = 0;
wss.on('connection', (socket) => {
  live.add(socket);
  console.log(`[fake-gw] +connection (live=${live.size})`);
  socket.on('close', () => {
    live.delete(socket);
    console.log(`[fake-gw] -connection (live=${live.size})`);
  });
  socket.on('error', (err) => console.log(`[fake-gw] socket error: ${err.message}`));
});
await new Promise((resolve) => wss.on('listening', resolve));
gatewayPort = wss.address().port;

function pushMessage(text) {
  const frame = {
    op: 0,
    s: ++dispatchSeq,
    t: 'C2C_MESSAGE_CREATE',
    d: {
      id: `m-${dispatchSeq}`,
      author: { user_openid: 'user-openid-1' },
      content: text,
    },
  };
  for (const socket of live) socket.send(JSON.stringify(frame));
}

// ── boot the real stack ───────────────────────────────────────────────────

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = path.join(ROOT, 'packages', 'qqbot-host', 'src', 'summarize.ts');
const MARKER = '\n// no-duplicate probe\n';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 仓库配置里的凭据留空（首次启动交互输入）；本测试需要网关客户端真的被创建
// 来跑消息回路 —— 所有网络请求都已被桩掉，填任意占位值即可。
const CONFIG_YML = path.join(ROOT, 'config', 'qqbot.patch.yml');
const configOriginal = readFileSync(CONFIG_YML, 'utf8');
if (!configOriginal.includes("appId: 'test-app-id'")) {
  writeFileSync(
    CONFIG_YML,
    configOriginal
      .replace(/appId: '[^']*'/, "appId: 'test-app-id'")
      .replace(/clientSecret: '[^']*'/, "clientSecret: 'test-secret'"),
  );
}

const { startHotReload } = await import('../src/hot-reload.ts');
const { bootBot } = await import('../src/boot.ts');
const { hotState } = await import('../packages/qqbot-host/src/state.ts');

const { ctx } = await bootBot();
const handle = startHotReload(ctx, true);

// wait for the first gateway connection
const deadline = Date.now() + 20000;
while (live.size === 0 && Date.now() < deadline) await sleep(50);
if (live.size !== 1) {
  console.error(`FAIL 网关未连接（live=${live.size}）`);
  process.exit(1);
}
console.log(`ok    网关已连接（live=${live.size}）`);

let failed = false;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!cond) failed = true;
};

/** Send one user message and wait for its final reply; returns the new outgoing slice. */
async function sendAndCollect(text, tag) {
  const start = outgoing.length;
  const expected = '这是测试回复';
  pushMessage(text);
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (outgoing.slice(start).some((m) => String(m.pack.content ?? '').includes(expected))) break;
    await sleep(100);
  }
  await sleep(800); // settle window: any duplicate would land here
  const slice = outgoing.slice(start);
  const finals = slice.filter((m) => String(m.pack.content ?? '').includes(expected));
  const acks = slice.filter((m) => String(m.pack.content ?? '').includes('正在处理'));
  check(`[${tag}] 恰好 1 条最终回复`, finals.length === 1, `实际 ${finals.length}`);
  check(`[${tag}] 恰好 1 条 ack`, acks.length === 1, `实际 ${acks.length}`);
  if (slice.some((m) => String(m.pack.content ?? '').includes('处理失败'))) {
    console.log(`  [${tag}] 内容：${slice.map((m) => String(m.pack.content ?? '').slice(0, 120)).join(' | ')}`);
  }
  return slice;
}

/** Wait until exactly one live gateway connection (old closed, new connected). */
async function waitSingleConnection(timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (live.size === 1) return true;
    await sleep(100);
  }
  return live.size === 1;
}

/** Touch a plugin source file and wait for the reload counter to advance. */
async function reloadOnce(tag) {
  const before = hotState.reloadCount;
  appendFileSync(TARGET, MARKER);
  const deadline = Date.now() + 20000;
  while (hotState.reloadCount <= before && Date.now() < deadline) await sleep(100);
  if (hotState.lastReloadError) {
    check(`[${tag}] 重载无错误`, false, hotState.lastReloadError);
    return;
  }
  check(`[${tag}] 重载成功（#${hotState.reloadCount}）`, hotState.reloadCount > before);
  check(`[${tag}] 网关连接数 = 1（无多开）`, await waitSingleConnection(), `实际 ${live.size}（网关拉取次数 ${gatewayFetches}）`);
}

const original = readFileSync(TARGET, 'utf8');

try {
  // message before any reload: baseline
  await sendAndCollect('你好', 'baseline');

  // 4 full reload cycles: message → reload → message
  for (let i = 1; i <= 4; i++) {
    await reloadOnce(`cycle${i}`);
    await sendAndCollect(`第 ${i} 轮重载后的消息`, `cycle${i}`);
  }

  // config reload (the second watch path). Baseline is the SEEDED config
  // (credentials must stay set so the reloaded instance still connects).
  const seededConfig = readFileSync(CONFIG_YML, 'utf8');
  const configTouched = seededConfig.replace('showThinking: true', 'showThinking: false');
  if (configTouched === seededConfig) throw new Error('测试配置锚点 showThinking: true 不存在');
  writeFileSync(CONFIG_YML, configTouched);
  const before = hotState.reloadCount;
  const deadline = Date.now() + 20000;
  while (hotState.reloadCount <= before && Date.now() < deadline) await sleep(100);
  check('配置重载成功', hotState.reloadCount > before && !hotState.lastReloadError);
  check('配置重载后网关连接数 = 1', await waitSingleConnection(), `实际 ${live.size}`);
  writeFileSync(CONFIG_YML, seededConfig);
  await waitSingleConnection(); // 等还原配置的重载完成、网关就绪

  await sendAndCollect('配置重载后的消息', 'config-reload');

  // ── 子例程调用：模型提问（挂起）跨热重载 ────────────────────────────
  // 1) 让会话进入 plan mode；2) 模型调用 exit_plan_mode → 提问发到会话，
  //    轮次挂起；3) 热重载（提问随新实例迁移）；4) 回复「1」= Approve →
  //    答案喂回挂起的工具调用，agent 从暂停处继续，恰好产生 1 条最终回复。
  {
    const { SessionId } = await import('@deepseek-ai/dsh-session');
    const planMode = ctx.get('planMode');
    const agent = ctx.get('agents').get(SessionId('session-qq-uuser-openid-1'));
    if (!planMode || !agent) {
      check('[question] planMode 服务与会话 agent 可用', false, `planMode=${!!planMode} agent=${!!agent}`);
    } else {
      planMode.set(agent, true);
      stubMode = 'tool';
      const start = outgoing.length;
      pushMessage('请提交计划');
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        if (outgoing.slice(start).some((m) => String(m.pack.content ?? '').includes('❓'))) break;
        await sleep(100);
      }
      await sleep(500);
      const qSlice = outgoing.slice(start);
      const questions = qSlice.filter((m) => String(m.pack.content ?? '').includes('❓'));
      check('[question] 收到模型提问（❓）', questions.length === 1, `实际 ${questions.length}`);
      check('[question] 提问挂起期间无最终回复', !qSlice.some((m) => String(m.pack.content ?? '').includes('这是测试回复')));

      // 提问挂起时热重载：挂起的提问必须迁移到新实例
      await reloadOnce('question-reload');

      // 回答：选项编号 1 = Approve（答案不产生新轮次，无 ack）
      stubMode = 'text';
      const ansStart = outgoing.length;
      pushMessage('1');
      const deadline2 = Date.now() + 30000;
      while (Date.now() < deadline2) {
        if (outgoing.slice(ansStart).some((m) => String(m.pack.content ?? '').includes('这是测试回复'))) break;
        await sleep(100);
      }
      await sleep(800);
      const ansSlice = outgoing.slice(ansStart);
      const finals = ansSlice.filter((m) => String(m.pack.content ?? '').includes('这是测试回复'));
      const acks = ansSlice.filter((m) => String(m.pack.content ?? '').includes('正在处理'));
      check('[question] 回答后恰好 1 条最终回复', finals.length === 1, `实际 ${finals.length}`);
      check('[question] 回答被消费（无新 ack / 无新轮次）', acks.length === 0, `实际 ${acks.length}`);
    }
  }

  console.log(failed ? '\n== 有失败项 ==' : '\n== 全部通过（无重复回复、无多开、提问挂起可跨热重载） ==');
} finally {
  handle.close();
  if (readFileSync(TARGET, 'utf8') !== original) writeFileSync(TARGET, original);
  writeFileSync(CONFIG_YML, configOriginal); // 还原仓库原配置（凭据留空）
  for (const socket of live) socket.terminate();
  wss.close();
  await ctx.fiber.dispose();
  process.exit(failed ? 1 : 0);
}
