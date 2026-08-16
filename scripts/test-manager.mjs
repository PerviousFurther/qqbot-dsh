// Unit test for the qqbot-host ConversationManager settings and the
// /settings /cwd /model /think /defaults command parsing (no harness, no QQ).
// Run: node scripts/test-manager.mjs
import { mkdtempSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ConversationManager } from '../packages/qqbot-host/src/agents.ts';
import { parseCommand, parseModelArg } from '../packages/qqbot-host/src/index.ts';
import { ThinkingReporter } from '../packages/qqbot-host/src/progress.ts';
import { renderQuestion } from '../packages/qqbot-host/src/agents.ts';

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) {
    console.log(`ok   ${name}`);
  } else {
    failures++;
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
async function throws(name, fn, wantSubstr) {
  try {
    await fn();
    failures++;
    console.error(`FAIL ${name} — expected throw${wantSubstr ? ` containing ${wantSubstr}` : ''}`);
  } catch (err) {
    const ok = !wantSubstr || String(err.message).includes(wantSubstr);
    if (ok) console.log(`ok   ${name}`);
    else {
      failures++;
      console.error(`FAIL ${name} — threw "${err.message}", wanted "${wantSubstr}"`);
    }
  }
}

const tmpDir = mkdtempSync(join(tmpdir(), 'qqbot-host-test-'));
const selection = { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: undefined };
const created = [];
const handles = [];
const deps = {
  agentDefaultModel: { currentSelection: () => ({ ...selection }) },
  sessions: { flush: async () => {} },
  llm: {
    listModels: async (provider) => {
      if (provider === 'deepseek-official') return [{ id: 'deepseek-v4-flash', name: 'Flash' }, { id: 'deepseek-v4-pro', name: 'Pro' }];
      throw new Error(`no adapter registered for provider "${provider}"`);
    },
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }, { id: 'high' }, { id: 'max' }] } }),
  },
  agents: {
    resume: async () => { throw new Error('no persisted session'); },
    create: async (opts) => {
      created.push(opts);
      const session = {
        seq: 0,
        events: [],
        header: { id: String(opts.sessionId) },
        append(type, data) {
          session.events.push({ type, data, seq: session.events.length });
        },
      };
      const handle = {
        agent: { session, followup: () => {}, whenIdle: async () => {} },
        dispose: async () => {},
      };
      handles.push(handle);
      return handle;
    },
  },
};

const m = new ConversationManager(deps);

// --- parseCommand ---
check('parseCommand /settings', parseCommand('/settings')?.name === 'settings' && parseCommand('/settings').arg === '');
check('parseCommand /think max', parseCommand('/think max').arg === 'max');
check('parseCommand /cwd keeps spaces', parseCommand('/cwd D:\\My Projects\\src').arg === 'D:\\My Projects\\src');
check('parseCommand plain text undefined', parseCommand('hello world') === undefined);
check('parseCommand case-insensitive', parseCommand('/THINK off').name === 'think');

// --- parseModelArg ---
check('parseModelArg bare', JSON.stringify(parseModelArg('deepseek-v4-pro', 'deepseek-official')) === '{"provider":"deepseek-official","model":"deepseek-v4-pro"}');
check('parseModelArg provider/model', JSON.stringify(parseModelArg('pi-ai/gpt-4o', 'deepseek-official')) === '{"provider":"pi-ai","model":"gpt-4o"}');

// --- defaults ---
check('defaults provider/model', m.settingsFor('u1').provider === 'deepseek-official' && m.settingsFor('u1').model === 'deepseek-v4-flash');
check('defaults effort undefined', m.settingsFor('u1').reasoningEffort === undefined);
check('defaults cwd undefined', m.settingsFor('u1').cwd === undefined);
check('effectiveCwd defaults to process.cwd()', m.effectiveCwd('u1') === process.cwd());

// --- defaultCwd from deps ---
const m2 = new ConversationManager({ ...deps, defaultCwd: 'D:\\virtual-workspace' });
check('effectiveCwd uses deps.defaultCwd', m2.effectiveCwd('u1') === 'D:\\virtual-workspace');
check('setCwd overrides deps.defaultCwd', (await m2.setCwd('u1', tmpDir)).cwd === tmpDir);
check('effectiveCwd after override', m2.effectiveCwd('u1') === tmpDir);

// --- setModel ---
await m.setModel('u1', 'deepseek-official', 'deepseek-v4-pro');
check('setModel ok', m.settingsFor('u1').model === 'deepseek-v4-pro');
await throws('setModel unknown model throws', () => m.setModel('u1', 'deepseek-official', 'gpt-9'), '不在');
await throws('setModel unknown provider throws', () => m.setModel('u1', 'no-such-provider', 'x'), '不可用');

// --- setReasoningEffort ---
await m.setReasoningEffort('u1', 'max');
check('setReasoningEffort max', m.settingsFor('u1').reasoningEffort === 'max');
await throws('setReasoningEffort invalid throws', () => m.setReasoningEffort('u1', 'ultra'), '不被');

// --- setCwd ---
const set = await m.setCwd('u1', tmpDir);
check('setCwd canonical', set.cwd === tmpDir && m.settingsFor('u1').cwd === tmpDir);
const parent = await m.setCwd('u1', '..');
check('setCwd relative resolves against current cwd', parent.cwd === realpathSync(resolve(tmpDir, '..')));
await throws('setCwd nonexistent throws', () => m.setCwd('u1', join(tmpDir, 'nope')), '无效的工作目录');

// --- resetSettings ---
m.resetSettings('u1');
check('resetSettings restores defaults', m.settingsFor('u1').model === 'deepseek-v4-flash' && m.settingsFor('u1').reasoningEffort === undefined && m.settingsFor('u1').cwd === undefined);

// --- getOrCreate uses effective cwd + selection ---
await m.ask('u2', 'hi');
check('create received cwd', created.at(-1)?.meta?.cwd === process.cwd());
check('create received model', created.at(-1)?.agentOptions?.model === 'deepseek-v4-flash');
await m.setCwd('u2', tmpDir);
await m.ask('u2', 'hi again'); // reset happened on setCwd, so a new create runs
check('create after /cwd uses new cwd', created.at(-1)?.meta?.cwd === tmpDir);

// --- reset deletes the persisted session artifact ---
{
  const artifact = join(tmpDir, 'session.jsonl');
  writeFileSync(artifact, 'probe');
  const m3 = new ConversationManager({
    ...deps,
    persistence: { locate: (meta) => (meta.id === 'session-qq-u3' ? { path: artifact } : undefined) },
  });
  await m3.ask('u3', 'hi');
  await m3.reset('u3', { deletePersisted: true });
  check('reset(deletePersisted) removed artifact', !existsSync(artifact));
  await m3.ask('u3', 'hi again');
  check('reset(deletePersisted) drops the conversation', created.at(-1)?.meta?.cwd === process.cwd());
}

// --- ask streams session events to onEvent ---
{
  let liveAgent = null;
  const m4 = new ConversationManager({
    ...deps,
    agents: {
      resume: async () => { throw new Error('no persisted session'); },
      create: async (opts) => {
        const handle = {
          agent: {
            session: { seq: 0, events: [], header: { id: String(opts.sessionId) } },
            followup: () => {
              // simulate the harness appending events during the turn
              queueMicrotask(() => {
                liveAgent.session.events.push(
                  { seq: 0, type: 'assistant/chunk', data: { turn: 0, step: 0, chunk: { type: 'reasoning-delta', text: 'thinking…' } } },
                  { seq: 1, type: 'assistant/message', data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: 'OK' }] } } },
                  { seq: 2, type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } },
                );
              });
            },
            whenIdle: async () => { await new Promise((r) => setTimeout(r, 50)); },
          },
          dispose: async () => {},
        };
        liveAgent = handle.agent;
        return handle;
      },
    },
  });
  const seen = [];
  await m4.ask('u4', 'hi', (ev) => seen.push(ev.type));
  check('ask streams events', seen.includes('assistant/chunk') && seen.includes('assistant/message') && seen.includes('turn/end'), JSON.stringify(seen));
}

// --- adoptFrom migrates state into a new manager (hot reload) ---
{
  const a = new ConversationManager(deps);
  await a.ask('u5', 'hi');
  await a.setModel('u5', 'deepseek-official', 'deepseek-v4-pro');
  const b = new ConversationManager(deps);
  b.adoptFrom(a);
  check('adoptFrom copies settings', b.settingsFor('u5').model === 'deepseek-v4-pro');
  check('adoptFrom keeps original (copy, not move)', a.settingsFor('u5').model === 'deepseek-v4-pro');
  // b must NOT re-create the conversation (it is already live in b now)
  const before = created.length;
  await b.ask('u5', 'hi');
  check('adoptFrom carries live conversations (no recreate)', created.length === before);
}

// --- adoptFrom across hot-reload MODULE VERSIONS (regression) ---
// 热重载会以 ?v=N 重新求值插件源码：旧 manager 是新类（不同模块实例）的实例，
// instanceof 判断会静默失败导致会话全部丢失（后续消息永久报
// "session already exists"）。adoptFrom 必须按结构判断。
{
  const oldMod = await import('../packages/qqbot-host/src/agents.ts?x=old-version');
  const newMod = await import('../packages/qqbot-host/src/agents.ts?x=new-version');
  check('模块版本化产生不同的类', oldMod.ConversationManager !== newMod.ConversationManager);
  const OldManager = oldMod.ConversationManager;
  const NewManager = newMod.ConversationManager;
  const oldMgr = new OldManager(deps);
  await oldMgr.ask('uX', 'hi');
  oldMgr.setTarget('uX', { messageType: 'private', userId: 'uX-openid' });
  const pending = oldMgr.askQuestion('uX', { id: 'qX', question: '跨版本迁移？' });
  const newMgr = new NewManager(deps);
  newMgr.adoptFrom(oldMgr);
  check('跨版本 adoptFrom 迁移设置', newMgr.settingsFor('uX').model === 'deepseek-v4-flash');
  check('跨版本 adoptFrom 迁移会话（不重建）', typeof newMgr.keyForAgent(handles.at(-1).agent) === 'string');
  check('跨版本 adoptFrom 迁移目标', newMgr.targetFor('uX')?.userId === 'uX-openid');
  check('跨版本 adoptFrom 迁移挂起提问', newMgr.isWaitingInput('uX') === true && oldMgr.isWaitingInput('uX') === false);
  check('跨版本迁移后回答正常', newMgr.tryAnswerPending('uX', '跨版本回答') === true);
  const aX = await pending;
  check('跨版本迁移的回答解析', JSON.stringify(aX) === '{"id":"qX","selected":[],"custom":"跨版本回答"}', JSON.stringify(aX));
}

// --- ThinkingReporter ---
{
  const sent = [];
  const r = new ThinkingReporter((t) => sent.push(t), 0, 1000); // throttle 0 = 立即发
  r.onEvent({ type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'reasoning-delta', text: '先想' } } });
  r.onEvent({ type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'reasoning-delta', text: '再想' } } });
  r.onEvent({ type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'text-delta', text: '（可见文本不转发）' } } });
  check('reporter: reasoning deltas flushed', sent.length === 2 && sent[0] === '先想' && sent[1] === '再想', JSON.stringify(sent));

  sent.length = 0;
  r.onEvent({ type: 'tool/call', data: { turn: 1, step: 2, callId: 'c1', name: 'read', arguments: '{"path":"a.txt"}' } });
  check('reporter: tool call inline', sent.length === 1 && sent[0].includes('我正在调用 read 工具') && sent[0].includes('path=a.txt'), JSON.stringify(sent));

  r.onEvent({ type: 'tool/result', data: { turn: 1, step: 2, message: { source: { kind: 'tool', callId: 'c1' } } } });
  check('reporter: tool result ok', sent.at(-1) === 'read 已完成', JSON.stringify(sent));

  r.onEvent({ type: 'tool/call', data: { turn: 1, step: 3, callId: 'c2', name: 'bash', arguments: 'bad json' } });
  r.onEvent({ type: 'tool/result', data: { turn: 1, step: 3, message: { source: { kind: 'tool', callId: 'c2' } }, error: { name: 'E', code: 'X' } } });
  check('reporter: tool result error', sent.at(-1) === 'bash 执行失败', JSON.stringify(sent));

  // fallback: assembled reasoning block on assistant/message (no deltas seen for the step)
  sent.length = 0;
  r.onEvent({ type: 'assistant/message', data: { turn: 2, step: 1, message: { content: [{ type: 'reasoning', text: '整段思考' }] } } });
  check('reporter: assembled reasoning fallback', sent.length === 1 && sent[0] === '整段思考', JSON.stringify(sent));

  // maxChars cap
  const capped = [];
  const r2 = new ThinkingReporter((t) => capped.push(t), 0, 10);
  r2.onEvent({ type: 'assistant/chunk', data: { turn: 3, step: 1, chunk: { type: 'reasoning-delta', text: '1234567890ABCDE' } } });
  check('reporter: maxChars cap', capped.length === 1 && capped[0] === '1234567890', JSON.stringify(capped));
  r2.finish();
  check('reporter: nothing after cap', capped.length === 1);
}

// --- sandbox mode override (per-session, stored in the session log) ---
{
  const m5 = new ConversationManager(deps);
  const before = await m5.sandboxMode('u9', 'read-only');
  check('sandboxMode falls back to deployment default', before.mode === 'read-only' && !before.overridden);
  await m5.setSandboxMode('u9', 'workspace-write');
  const after = await m5.sandboxMode('u9', 'read-only');
  check('sandboxMode reflects session override', after.mode === 'workspace-write' && after.overridden);
  await m5.setSandboxMode('u9', 'danger-full-access');
  const escalated = await m5.sandboxMode('u9', 'read-only');
  check('sandboxMode allows full access', escalated.mode === 'danger-full-access');
  await throws('setSandboxMode invalid throws', () => m5.setSandboxMode('u9', 'everything'), '无效的沙盒模式');
  // override lives on the session log (resume/replay sees it)
  const session = handles.at(-1).agent.session;
  const modes = session.events.filter((e) => e.type === 'sandbox/mode').map((e) => e.data.mode);
  check('sandbox override appended to session log', JSON.stringify(modes) === '["workspace-write","danger-full-access"]', JSON.stringify(modes));
}

// --- 子例程调用：挂起提问（userQuestions provider 的支撑） ---
{
  const m6 = new ConversationManager(deps);
  await m6.ask('u6', 'hi'); // 先建会话，才有 agent 可反查
  const handle = handles.at(-1);
  m6.setTarget('u6', { messageType: 'private', userId: 'u6-openid', messageId: 'm1' });
  check('targetFor returns latest target', m6.targetFor('u6')?.userId === 'u6-openid');
  check('keyForAgent finds live agent', m6.keyForAgent(handle.agent) === 'u6');
  check('no pending initially', m6.isWaitingInput('u6') === false && m6.tryAnswerPending('u6', 'hi') === false);

  // 按选项编号回答
  const q1 = { id: 'q1', question: '要继续吗？', options: [{ label: '继续' }, { label: '停止' }] };
  const p1 = m6.askQuestion('u6', q1, { timeoutMs: 5000 });
  check('isWaitingInput after ask', m6.isWaitingInput('u6') === true);
  check('answer by option number', m6.tryAnswerPending('u6', '1') === true);
  const a1 = await p1;
  check('option answer resolved', JSON.stringify(a1) === '{"id":"q1","selected":["继续"]}', JSON.stringify(a1));
  check('pending cleared after answer', m6.isWaitingInput('u6') === false);

  // 自定义文本（单选：custom 覆盖选项）
  const p2 = m6.askQuestion('u6', { id: 'q2', question: '说说看？' });
  check('custom answer consumes message', m6.tryAnswerPending('u6', '我的自定义回答') === true);
  const a2 = await p2;
  check('custom answer resolved', JSON.stringify(a2) === '{"id":"q2","selected":[],"custom":"我的自定义回答"}', JSON.stringify(a2));

  // 回复「取消」中止提问
  const p3 = m6.askQuestion('u6', { id: 'q3', question: '要取消吗？' });
  check('cancel consumes message', m6.tryAnswerPending('u6', '取消') === true);
  await throws('cancel rejects the question', () => p3, '取消');

  // 超时 reject
  const p4 = m6.askQuestion('u6', { id: 'q4', question: '超时测试？' }, { timeoutMs: 50 });
  await throws('timeout rejects the question', () => p4, '超时');
  check('pending cleared after timeout', m6.isWaitingInput('u6') === false);

  // 渲染格式
  const rendered = renderQuestion({ id: 'r1', question: '测试问题', options: [{ label: '甲' }, { label: '乙', description: '带说明' }] });
  check('renderQuestion: question + numbered options + hint',
    rendered.includes('❓ 测试问题') && rendered.includes('1. 甲') && rendered.includes('2. 乙（带说明）') && rendered.includes('取消'));

  // 挂起提问随热重载迁移（adoptFrom）
  const m7 = new ConversationManager(deps);
  await m7.ask('u7', 'hi');
  m7.setTarget('u7', { messageType: 'private', userId: 'u7-openid' });
  const pMigrated = m7.askQuestion('u7', { id: 'qa', question: '迁移测试？' });
  const m8 = new ConversationManager(deps);
  m8.adoptFrom(m7);
  check('pending migrated to new manager', m8.isWaitingInput('u7') === true);
  check('old manager no longer owns pending', m7.isWaitingInput('u7') === false);
  check('target migrated', m8.targetFor('u7')?.userId === 'u7-openid');
  check('agent migrated (keyForAgent works)', typeof m8.keyForAgent(handles.at(-1).agent) === 'string');
  check('answer after adopt resolves', m8.tryAnswerPending('u7', '迁移后的回答') === true);
  const aMigrated = await pMigrated;
  check('migrated question answered', JSON.stringify(aMigrated) === '{"id":"qa","selected":[],"custom":"迁移后的回答"}', JSON.stringify(aMigrated));
  check('pending cleared in new manager', m8.isWaitingInput('u7') === false);
}

// --- /stop 强制中止（agent.cancel） ---
{
  // 1) 中止正在运行的轮次：cancel 被调用、whenIdle settle、ask 以 aborted 返回
  const cancelled = [];
  const mStop = new ConversationManager({
    ...deps,
    agents: {
      resume: async () => { throw new Error('no persisted session'); },
      create: async (opts) => {
        const state = { started: false };
        let idlePromise = null;
        let idleResolve = null;
        const agent = {
          session: { seq: 0, events: [], header: { id: String(opts.sessionId) } },
          followup: () => { state.started = true; /* turn starts; busy until cancelled */ },
          whenIdle: () => {
            // 创建后立即 idle（getOrCreate 内）；followup 之后挂起直到 cancel
            if (!state.started) return Promise.resolve();
            if (!idlePromise) idlePromise = new Promise((r) => { idleResolve = r; });
            return idlePromise;
          },
          cancel: (cause) => {
            cancelled.push(cause);
            // 模拟 harness：取消后 turn 以 aborted 结束，whenIdle settle
            agent.session.events.push({ seq: 0, type: 'turn/start', data: {} });
            agent.session.events.push({ seq: 1, type: 'turn/end', data: { turn: 0, reason: { kind: 'aborted' } } });
            idleResolve?.();
          },
        };
        return { agent, dispose: async () => {} };
      },
    },
  });
  check('abort with no activity returns false', mStop.abort('u8') === false);
  const askPromise = mStop.ask('u8', '跑一个很长的任务');
  await new Promise((r) => setTimeout(r, 20)); // 让 ask 进入 whenIdle 挂起
  check('abort running turn returns true', mStop.abort('u8') === true);
  check('cancel called once with user cause', cancelled.length === 1 && cancelled[0]?.kind === 'user');
  const outcome = await askPromise;
  check('ask settles with aborted reason', outcome.reason?.kind === 'aborted' && outcome.text === '', JSON.stringify(outcome));

  // 2) 中止挂起中的提问（无 cancel 方法的 agent 也不崩溃）
  const mStop2 = new ConversationManager(deps);
  await mStop2.ask('u9', 'hi'); // deps 的默认 mock agent 没有 cancel
  const qStop = mStop2.askQuestion('u9', { id: 'qstop', question: '等回答？' });
  check('abort with pending question returns true', mStop2.abort('u9') === true);
  await throws('pending question rejected on /stop', () => qStop, '/stop');
  check('pending cleared after /stop', mStop2.isWaitingInput('u9') === false);
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
