// Must be the FIRST import: its side effect registers the module resolve
// hooks that make in-process hot reload possible (they must be live before
// the Cordis loader imports the qqbot-host plugin).
import './hot-reload.ts';
import { randomUUID } from 'node:crypto';
import { bootBot } from './boot.ts';
import { ensureQqCredentials } from './cli.ts';
import { summarize } from 'qqbot-host';
import { readLiveConfig, startHotReload } from './hot-reload.ts';

async function main(): Promise<void> {
  const selfTest = process.argv.includes('--self-test');
  // 首次启动：配置里没有 AppID/AppSecret 时交互式询问并写回配置
  // （非交互环境只告警；--self-test 不需要网关，跳过）。
  await ensureQqCredentials(selfTest);
  const { ctx } = await bootBot();

  const shutdown = async (code: number): Promise<void> => {
    try {
      await ctx.fiber.dispose();
    } catch (err) {
      console.error('[boot] dispose error:', err);
    }
    process.exit(code);
  };
  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
  process.on('unhandledRejection', (err) => {
    console.error('[boot] unhandled rejection:', err);
  });

  console.log('[boot] harness tree settled — agents, tools, and sessions are live');

  if (selfTest) {
    await runSelfTest(ctx);
    await shutdown(0);
    return;
  }

  // In-process hot reload: watches packages/qqbot-host/src and
  // config/qqbot.patch.yml; enabled via `hotReload: true` in the config.
  const raw = readLiveConfig();
  const hotReloadHandle = startHotReload(ctx, raw?.hotReload === true);
  ctx.on('dispose', () => hotReloadHandle.close());

  // The qqbot-host plugin owns the gateway connection (official QQ API)
  // and the message loop.
  await new Promise<void>(() => {});
}

/**
 * --self-test: create one agent, submit a trivial task, print the reply, and
 * exit. Validates the whole embed path (boot + model credentials + agent loop)
 * without needing a QQ connection.
 */
async function runSelfTest(ctx: any): Promise<void> {
  const agents = ctx.get('agents');
  const agentDefaultModel = ctx.get('agentDefaultModel');
  const sessions = ctx.get('sessions');
  const { installModelSelection } = await import('@deepseek-ai/dsh-agent');
  const { createUserMessage } = await import('@deepseek-ai/dsh-llm');
  const { SessionId } = await import('@deepseek-ai/dsh-session');

  const selection = agentDefaultModel.currentSelection();
  console.log(`[selftest] model selection: ${selection.provider}/${selection.model}`);

  const { agent, dispose } = await agents.create({
    sessionId: SessionId(`session-selftest-${randomUUID()}`),
    meta: { cwd: process.cwd() },
    agentOptions: { provider: selection.provider, model: selection.model },
    setup: (agentCtx: any) => {
      installModelSelection(agentCtx, { current: selection, assembled: undefined });
    },
  });
  await agent.whenIdle();

  const firstSeq = agent.session.seq;
  agent.followup(
    createUserMessage({
      content: [{ type: 'text', text: '只回复两个字：OK' }],
      source: { kind: 'user' },
    }),
  );
  await agent.whenIdle();
  await sessions.flush(agent.session);

  const outcome = summarize(agent.session.events, firstSeq);
  console.log(`[selftest] reply: ${JSON.stringify(outcome.text)}`);
  console.log(`[selftest] turn reason: ${outcome.reason?.kind ?? 'n/a'}`);
  await dispose();
}

void main().catch((err) => {
  console.error('[boot] fatal:');
  dumpError(err);
  process.exit(1);
});

function dumpError(err: any, depth = 0): void {
  const pad = '  '.repeat(depth);
  console.error(`${pad}${err?.name ?? 'Error'}: ${err?.message ?? String(err)}`);
  if (err?.cause) dumpError(err.cause, depth + 1);
  if (Array.isArray(err?.errors)) {
    for (const child of err.errors) dumpError(child, depth + 1);
  }
}
