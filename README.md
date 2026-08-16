# QQ 机器人 × DeepSeek Harness（常驻嵌入）

把 DeepSeek Harness 的 agent 运行时**直接嵌进**一个 Node 进程，由 QQ 消息驱动：
每个 QQ 会话（私聊/群）对应一个**常驻 agent**，多轮对话上下文保存在内存里，
进程生命周期内不重启、不丢记忆。

```
QQ 消息
  │
  ▼
官方 QQ 开放平台（api-v2，WebSocket 网关，QQBot/ 目录的 node-qqbot）
  │  Dispatch 事件（C2C / GROUP_AT …）
  ▼
┌────────────────────────────────────────────────────────────┐
│ 本项目（单个 Node 进程）                                     │
│  ├─ boot.ts       组合 dsh-base + dsh-headless patch 层     │
│  ├─ qqbot-host    常驻 agent 会话管理 + 官方网关客户端       │
│  │  每会话一个 agent：agent.followup(msg) → whenIdle() → 回复│
│  │  子例程调用：agent 提问时暂停轮次，QQ 回复即回答           │
│  └─ DeepSeek Harness 核心（agents/sessions/tools/模型适配器）│
└────────────────────────────────────────────────────────────┘
  │ POST /v2/users|groups/{openid}/messages（被动消息带 msg_id）
  ▼
QQ 回复
```

> 本项目只走**官方 QQ 开放平台 API**（`QQBot/` 目录下 node-qqbot 的连接层）。
> OneBot 11 / NapCat 路线已移除。

## 环境要求

- Node.js ≥ 22（开发用 24 验证过）
- pnpm ≥ 9
- 本机已有可用的 DSH 环境（`DSH_HOME`，默认 `~/.dsh`），且
  `$DSH_HOME/.credentials.yaml` 里配好了 DeepSeek API Key（web 版能用即可）
- 一个**官方 QQ 开放平台机器人**（[https://q.qq.com](https://q.qq.com) 创建），
  拿到 `AppID` / `AppSecret`（开发设置里生成）。**不需要**装 QQ 客户端、
  不需要 NapCat。

> 凭据默认留空：**首次启动**（双击 `start-qqbot.bat` 或 `node scripts/run-bot.mjs`）
> 会在控制台交互输入 AppID / AppSecret 并自动写回 `config/qqbot.patch.yml`；
> 之后启动不再询问。若凭据被服务器拒绝（HTTP 400/401/403，如已失效），
> 机器人会在控制台**重新询问**并立即用新凭据重连（热重载开启时写回配置即
> 自动生效）。非交互环境（服务/CI）不询问，直接看日志提示手动填写配置。

> 模型配置复用 web 版的同一套：`$DSH_HOME/settings.yaml` + `.credentials.yaml`，
> 所以 bot 与 web 用同一个模型/凭据。**`$DSH_HOME` 必须可写**（会话持久化、
> storage 都写在那里）。建议不要与 `dsh web` 同时运行，避免 storages/sessions
> 写盘争用。

## 安装

```sh
pnpm install
```

> 依赖基本全部复用本机 pnpm 全局 store（`pnpm-workspace.yaml` 里 `storeDir` 指向
> `C:/Users/86133/AppData/Local/pnpm/store`），一般不需要联网下载。
> 本项目**无构建步骤**：直接用 Node 24 内置的 TS type-stripping 运行 `.ts` 源码，
> 插件入口是 `packages/qqbot-host/index.js` 一行 ESM wrapper。
> `pnpm-workspace.yaml` 里的 `hoistPattern: ['*']` 是必须的：DSH 的 Cordis loader
> 从配置目录向上做 Node 解析裸包名，不提升就找不到 bundle 的传递依赖。

## 自测（不需要 QQ / 网关）

```sh
pnpm selftest                     # 完整 boot harness → 真实模型轮次 → 退出
pnpm test:manager                 # ConversationManager / 指令解析 / 挂起提问 / 跨版本迁移 单元测试
pnpm test:official                # 官方 API 客户端解析/关闭测试
pnpm test:hot-reload              # 热重载端到端测试（改代码→自动重载；坏代码→安全拒绝）
pnpm test:no-duplicate            # 重复回复/多开回归（多轮重载后每消息恰好 1 回复、网关恒为 1 连接、提问挂起跨重载）
pnpm test:auth-failure            # 凭据被拒回调 + setCredentials 重连
pnpm test:cli                     # 交互输入 AppID/AppSecret → 写回配置
```

`selftest` 会 boot 整棵 harness 树 → 创建一个 agent → 提交「只回复两个字：OK」→
打印模型回复 → 退出。任何一步失败都会给出具体报错。除 `selftest` 外的测试
全部离线（桩掉 axios/fetch/ws，不发真实网络请求）。

> 每个模块目录都有 `agents.md`，区分**使用方**（怎么调用、哪些文件不用读）
> 与**实现方**（改哪里、必须保持的不变量），给人和 LLM 看，避免过度思考。

## 接入 QQ（官方开放平台 API）

正向 WebSocket 网关（`api.sgroup.qq.com`），AppID/AppSecret 鉴权，不需要
QQ 客户端、不需要第三方协议端。

1. 到 [https://q.qq.com](https://q.qq.com) 注册并创建机器人（机器人管理端 →
   开发 → 开发设置），拿到 `机器人QQ号`、`AppID`、`AppSecret`。
2. 三种方式之一提供凭据（AppID + AppSecret）：
   - 首次启动时在控制台交互输入（自动写回配置）；或
   - 直接编辑 `config/qqbot.patch.yml → qqbot` 的 `appId` / `clientSecret`；
     填好**保存文件即热重载自动连接**，无需重启。
   - 运行中凭据被拒（HTTP 400/401/403）时，控制台会自动重新询问并重连。
3. 开发阶段保持 `sandbox: true`（沙箱环境，无需公网域名；只有你在管理端
   添加的**体验成员**能跟机器人互动）。正式上线：`sandbox: false`。

### 关键语义（openid）

- 用户/群标识是 **openid**（不是 QQ 号），白名单 `allowlist` 填 openid
  （首次运行看控制台「忽略白名单外消息」日志抄自己的）。
- 回复消息：被动消息须带 `msg_id`，限被回复后约 5 分钟内；超时自动降级为
  主动消息（48h 内有互动即可）。
- 群消息：公域群只收 `GROUP_AT_MESSAGE_CREATE`（必须 @ 机器人）；私域群才有
  不带 @ 的消息。
- 消息里的 URL 必须是管理端配置过的消息 URL，否则发送被拒。
- 官方协议，无封号风险。

### 一键启动

双击根目录 `start-qqbot.bat`（或命令行 `node scripts/run-bot.mjs`）：
直接启动本项目机器人（`node src/index.ts`）。首次启动若配置里没有凭据，
会在控制台提示输入 AppID / AppSecret（直接回车可放弃）；输入后自动写回
配置并连接官方网关。
**无需**设置 `BOT_QQ`（QQ 号只在配置里作日志用）。

### 配置 `config/qqbot.patch.yml`

```yaml
- insert:
    - id: qqbot-host
      name: qqbot-host
      config:
        qqbot:
          qq: '2033677945'          # 机器人 QQ 号（仅日志用）
          appId: ''                 # ★ AppID（留空 = 首次启动时控制台交互输入，自动写回）
          clientSecret: ''          # ★ AppSecret（同上；运行中凭据被拒也会重新询问）
          sandbox: true             # 沙箱环境（正式上线改 false）
          reconnectDelayMs: 5000
        allowlist: []               # 官方 API 下填 openid；留空 = 所有人
        requireAt: false            # 群聊中仅在机器人被 @ 时回复
        privateOnly: true           # 只响应私聊消息（群聊消息一律忽略）
        ack: 收到，正在处理…
        maxReplyChars: 4000         # 单条消息最大长度，超出自动分片
        # —— 模型提问（子例程调用）——
        questionTimeoutMs: 600000   # 模型提问最长等待（毫秒）；0 = 不限时
        # —— 思考过程 ——
        showThinking: true          # 把模型思考流式转发到 QQ（💭 前缀）
        thinkingThrottleMs: 2000    # 思考转发节流（毫秒）
        thinkingMaxChars: 4000      # 每轮最多转发多少字符的思考内容
        # —— 工作区 ——
        # defaultCwd: 'D:/work'     # 默认工作区；不设 = 进程启动目录
        # —— 热重载 ——
        hotReload: true             # 进程内热重载（改代码/配置自动重载）
```

## 用法

- 私聊发消息 → 机器人先回「收到，正在处理…」，若模型在思考，思考内容会
  **流式**转发，工具调用显示「我正在调用 xxx 工具：…」/「xxx 已完成」；
  最终回复与所有其他消息**直接发送**（无人工延迟），同一会话内严格按序，
  超长自动分片（代码块 fence 保持闭合）。
- **子例程调用（模型提问）**：当模型需要向你确认时（如 `exit_plan_mode`
  提交计划待审、工具询问），当前轮次会**暂停**，问题以 ❓ 发到会话；
  你的下一条回复直接作为回答喂回模型并继续（**等待不消耗 token**，不产生
  新的模型轮次）。回复**选项编号**或自由文本；回复「取消」可中止提问。
  提问在 `questionTimeoutMs` 内未回答会超时，模型收到超时提示。
- `/reset` — 丢弃当前会话上下文**及持久化历史**，下次消息开全新 agent
- `/settings` — 查看当前会话的调用参数（工作目录 / 模型 / 思考深度 / 思考转发）
- `/cwd <路径>` — 切换本会话的工作目录（相对路径基于当前工作目录解析）。
  **会重置会话上下文并删除其持久化历史**：工作目录是会话级参数，存在会话头里，
  切换即删旧会话、下一条消息以新目录建新会话
- `/model <模型>` — 切换模型，如 `deepseek-v4-pro`，或 `provider/model`；
  无参数时列出当前 provider 的可用模型
- `/think <off|high|max>` — 调整思考深度（DeepSeek reasoning effort；
  `off` 关闭思考）。模型和思考深度对**已存在的会话**也即时生效（下一轮对话起）
- `/sandbox <read-only|workspace-write|danger-full-access>` — 切换本会话的
  沙盒访问权限（默认 `read-only`；`workspace-write` 允许在工作区内写文件，
  `danger-full-access` 完全访问）。权限写入会话日志（`sandbox/mode` 事件），
  重启后依然生效；无参数时显示当前模式
- `/defaults` — 恢复默认参数（模型/思考深度回到 `agentDefaultModel` 的
  composition 默认，工作目录回到默认工作区）
- `/stop` — **强制停止**当前正在进行的模型调用（不排队、立即生效）：
  中止正在运行的轮次（底层 LLM 请求被取消）与挂起中的提问；agent 仍存活，
  下一条消息照常开新一轮，不重建会话、不丢上下文。没有任务时回复提示
- `/help` — 命令说明

> 这些参数指令是**本地指令**，不调用 harness（不产生模型轮次）；`/model`、
> `/think` 通过修改挂在 agent 上的 live model selection 在下一轮生效，
> `/sandbox` 通过往会话日志追加 `sandbox/mode` 事件生效（harness 的
> sandbox-policy 每次调用都按「批准覆盖 > 会话覆盖 > 部署默认」解析），
> `/cwd`/`/reset` 因为与会话绑定会 dispose 当前 agent 并**删除其持久化会话
> 文件**（否则 harness 的 resume 会把旧会话（含旧 cwd）原样恢复，切换根本
> 不生效）。参数只保存在进程内存（每个 QQ 会话独立一份），重启进程后恢复
> 默认值；已持久化的会话上下文不受影响（重启后 resume 恢复的是会话里的
> cwd 和历史）。

每个会话按 QQ 号/群号串行处理（同会话消息排队，不交错）。所有回复超过
`maxReplyChars` 自动分片，代码块 fence 会保持闭合。

## 热重载（改代码不重启）

`hotReload: true`（默认已开）时，进程内监听两个位置：

- `packages/qqbot-host/src/**` 与 `packages/qqbot-host/index.js` —— 插件代码
- `config/qqbot.patch.yml` —— 插件配置

保存文件后 **300ms** 内自动重载：重新导入插件源码（Node `registerHooks`
按版本号重求值插件模块，harness 核心保持缓存）→ 重读并校验配置 → 停掉旧
实例（旧网关连接、排空在途队列）→ 应用新实例。**会话、agent、参数全部
保留**（`ConversationManager` 的状态迁移到新实例，包括**挂起中的提问**：
回答仍由新实例接收）。重载失败（语法错误、配置非法）会回滚到上一个可用
实例并继续运行，机器人不会掉线。

- 控制台会打印 `[hot-reload] #N 重载成功…`，失败原因见 `[hot-reload] 重载失败…`。
- **重载串行执行**：同一时间只有一个重载流程在跑；若重载期间（可能因等待
  当前轮次结束而较久）又有新的保存，新变更会排队，当前流程结束后立即再跑
  一轮。这保证了任何时候**至多一个网关实例在连接**——不会出现新旧实例
  同时收消息导致的重复回复（多开）。
- 会话迁移是**结构化**拷贝（跨重载模块版本，`instanceof` 会静默失效——
  曾导致重载后会话丢失、消息永久报 `session already exists`，已修复并有
  `pnpm test:no-duplicate` 与 `test:manager` 的跨版本用例回归保护）。
- 重载会等**正在运行**的轮次跑完再切换；正在**等待用户回答提问**的轮次不
  算运行中（提问随新实例迁移，回答由新实例接收、旧实例收尾发送）。
- 修改 `src/`（启动壳：boot 组合、热重载器、凭据输入）仍需要重启进程。
- 若在重载期间代码一直语法错误，机器人会一直运行**上一个**可用版本，修好后
  再次保存即恢复热重载。

## 配置层说明

本项目复刻了 `dsh` CLI 的 profile 组合逻辑：

- 配置根：`config/cordis.root.yml`（空条目列表）
- bundle 层：`@deepseek-ai/dsh-base` → `@deepseek-ai/dsh-headless`
  （后者提供编码 persona、工具模式、Code Mode worker）
- 覆盖层：`config/qqbot.patch.yml` —— 禁用 headless 的一次性 runner
  （`headless-startup`/`headless-runner`），挂载常驻插件 `qqbot-host`

想换 persona（例如改成聊天助手的语气），在 `config/qqbot.patch.yml` 里
覆盖 `system-prompt` 行的 `persona`（文件里有注释示例）。

## 工作原理（关键 API）

核心配方取自 DSH 自带的 headless runner（`@deepseek-ai/dsh-headless`），
差别是**不退出进程**、**复用 agent**：

```ts
const { agent } = await agents.create({
  sessionId: SessionId(`session-qq-${key}`),
  meta: { cwd: process.cwd() },
  agentOptions: { provider, model },       // 来自 agentDefaultModel.currentSelection()
  setup: (agentCtx) => installModelSelection(agentCtx, { current: selection, assembled: undefined }),
});
await agent.whenIdle();
const firstSeq = agent.session.seq;        // 本轮起点
agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }));
await agent.whenIdle();                    // 等整轮完全停稳（含工具/子代理）
await sessions.flush(agent.session);
// 从 agent.session.events 中 seq >= firstSeq 的区间取最后一条非空 assistant 文本
```

**子例程调用（暂停/恢复）**：`qqbot-host` 通过
`ctx.userQuestions.registerProvider({ ask })` 接入 dsh 的 user-questions 服务。
模型工具（如 `exit_plan_mode`）调用 `ctx.userQuestions.ask()` 时，当前轮次
挂起（`whenIdle()` 不返回，不消耗 token）；provider 把问题发到对应 QQ 会话
并等待——用户的下一条消息被路由为回答（`tryAnswerPending`），喂回挂起的
工具调用，agent 从暂停处继续。挂起中的提问存在 `ConversationManager` 里，
**随热重载迁移**（新实例的 provider 继续接收回答）。

boot 入口是 `@deepseek-ai/dsh-app-boot` 的 `boot(binName, configPath, patches, prepare, bareModuleBaseUrl)`，
与 `dsh` CLI 完全同一条链路（见 `src/boot.ts`）。

**重启续聊**：bot 每次收消息先 `agents.resume({ resumeSessionId })` 恢复已持久化的
会话（`$DSH_HOME/sessions`），没有才 `agents.create`——所以进程重启后，每个 QQ
会话的多轮上下文自动续上。`/reset` 与 `/cwd` 在 dispose agent **之后**还会通过
`sessionPersistence.locate()` 找到并删除该会话的持久化文件——否则 harness 的
resume 会把旧会话（连同旧 cwd）原样恢复，重置/切目录根本不会生效。

## 安全与合规提醒

- 官方 QQ 开放平台 API 合规、无封号风险；不要改用非官方协议端（违反 QQ
  用户协议）。
- 群里其他成员的消息对 agent 是天然的 prompt injection 源：
  建议开 `requireAt`、配 `allowlist`，别让机器人执行陌生人的危险指令。
- agent 拥有完整工具（文件、shell），等同于让 QQ 消息里的人间接操作你的电脑——
  白名单要保守。官方 API 下白名单填的是 **openid**，首次运行可从控制台
  「忽略白名单外消息」日志里抄到自己的 openid。
