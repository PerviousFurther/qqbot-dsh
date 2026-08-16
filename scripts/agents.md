# scripts/（测试与启动）agents.md

全部命令无构建步骤：`node scripts/<file>.mjs` 直接跑（Node 24 原生 TS
type-stripping）。除 selftest 外**全部离线**（桩掉 axios/fetch/ws，不发真实
网络请求；也不会连 QQ）。

## 使用方（调用方）

| 命令 | 验证什么 | 何时跑 |
|---|---|---|
| `pnpm selftest`（`node src/index.ts --self-test`） | 完整 boot → 真实模型轮次 → 退出 | 环境变更/首次配置后 |
| `pnpm test:manager` | 会话管理器/命令解析/挂起提问/跨版本迁移（单元） | 改 `agents.ts` 后 |
| `pnpm test:official` | 官方客户端事件解析/close（离线） | 改 `official.ts` 后 |
| `pnpm test:hot-reload` | 热重载 E2E：代码/配置改动、坏代码拒绝、恢复 | 改 `hot-reload.ts` 或插件入口后 |
| `pnpm test:no-duplicate` | **重复回复/多开回归**：多轮重载后每消息恰好 1 ack + 1 回复、网关恒为 1 连接、提问挂起跨重载 | 改热重载/网关/迁移代码后 |
| `pnpm test:auth-failure` | 凭据被拒回调 + setCredentials 重连 | 改 `official.ts`/`cli.ts` 后 |
| `pnpm test:cli` | 交互输入凭据 → 写回配置 | 改 `cli.ts` 后 |

不需要读测试源码也能跑；跑完看 `PASS`/`ALL PASS` 与退出码即可。

## 实现方（修改方）

规矩（违反会让测试假绿或污染仓库）：

1. **离线**：`test-no-duplicate.mjs`/`test-auth-failure.mjs` 必须桩 axios
   **两个实例**——axios v1 的 ESM build（`import axios`，official.ts 用）与
   CJS build（`createRequire(...)('axios')`，`QQBot/` 基类用）不是同一个对象。
   LLM 用桩 `globalThis.fetch` 返回 SSE（必须以 `data: [DONE]` 结尾且带
   空行，否则 `STREAM_CLOSED`）。
2. **还原文件**：`test-hot-reload.mjs`（summarize.ts + 配置）与
   `test-no-duplicate.mjs`（summarize.ts + 配置）改文件后必须在 finally 还原
   到**原内容**（配置原样 = 凭据留空）。
3. `test-no-duplicate.mjs` 在 boot 前把占位凭据写进配置（仓库配置凭据留空，
   首次启动才交互输入）；断言用 `hotState.reloadCount` 等外部可见状态，
   不读插件私有字段。
4. 连接数断言用轮询（`waitSingleConnection`）而非单次采样——重载瞬间存在
   旧连接关闭→新连接建立的正常空窗。
5. 退出码 0 = 全过；`process.exit(failed ? 1 : 0)`。
