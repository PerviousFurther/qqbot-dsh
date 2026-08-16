# agents.md（项目地图）

把 DeepSeek Harness 嵌入单个 Node 进程，由 QQ 消息驱动常驻 agent：
每个 QQ 会话一个常驻 agent（多轮上下文在内存），官方 QQ 开放平台 API
（WebSocket 网关），无 NapCat、无人工发送延迟、模型提问以子例程暂停等待回答。

## 先读这里（30 秒定位）

| 你要做什么 | 去哪 |
|---|---|
| 启动机器人 | `node scripts/run-bot.mjs`（或双击 `start-qqbot.bat`）；首次启动会在控制台交互输入 AppID/AppSecret |
| 改插件代码（网关/消息/命令/会话管理） | `packages/qqbot-host/`（改完保存即热重载，无需重启） |
| 改启动壳（boot 组合/热重载器/凭据输入） | `src/`（改完**必须重启进程**） |
| 跑测试 | `scripts/`（全部离线/本地，除 selftest 用真实模型） |
| 改 QQ 官方连接层 | **不要动** `QQBot/`（见该目录 agents.md） |

## 每个模块的 agents.md 都有两节

- **使用方（调用方）**：只需要调用模块的人/LLM。只列「怎么用」，并明确
  **哪些文件不用读**——别为用不到的实现细节浪费 token。
- **实现方（修改方）**：需要改模块的人/LLM。列文件职责、必须保持的不变量
  （尤其热重载与单网关语义）。

## 铁律（全项目通用，任何 agent 都要遵守）

1. **热重载语义**：`packages/qqbot-host/src/**` 与 `config/qqbot.patch.yml`
   保存即热重载；`src/` 与 `scripts/` 的改动**不**热重载，需要重启。
2. **单网关**：任何时候至多一个网关连接；热重载串行执行，旧实例先 close
   新实例才 apply。测试断言 `网关连接数 = 1`。
3. **state.ts 永不重载**：会话管理器等跨重载状态只放 `state.ts`
   （热重载 resolve hook 显式排除它）。
4. **跨版本迁移必须结构化判断**：热重载后新旧模块是不同的类实例，
   `instanceof` 会静默失效（曾导致会话丢失 + `session already exists` 永久报错）。
5. **发送只有一条路径**：所有外发消息走 `Sender`（官方 API 直发、同会话
   FIFO、超长分片）；不新增人工延迟。
6. **测试不许碰真实网络**（除 selftest 的真实模型调用）；测试改过的文件
   必须还原。

## 踩坑记录（本仓库真实踩过，改相关代码前先看）

| # | 坑 | 现象 | 根因 | 处理/避免 |
|---|---|---|---|---|
| 1 | **热重载后会话迁移静默失效** | 重载后每条消息报 `session "…" already exists`，机器人"处理失败" | `adoptFrom` 用 `instanceof ConversationManager` 判断来源；热重载以 `?v=N` 重求值插件源码，新旧 manager 是**不同类**，instanceof 恒 false → 会话全丢，旧 agent 仍存活占着 session | 结构化判断（只检查 Map 字段），见 `agents.ts` 的 `adoptFrom`；回归：`test:manager` 跨版本用例 + `test:no-duplicate` |
| 2 | **axios v1 有 ESM/CJS 两个实例** | 测试桩了 `import axios` 的 post，token 请求仍打真实网络（返回 `{code:100007}` 这类 2xx 错误体，`accessToken` 变 undefined、`expires` 变 NaN） | `QQBot/` 基类用 `require('axios').default`（CJS build），official.ts 用 `import axios from 'axios'`（ESM build），**不是同一个对象** | 测试必须同时桩两个：`createRequire(import.meta.url)('axios')` 拿到 CJS 实例再桩一遍（见 `test-no-duplicate.mjs`/`test-auth-failure.mjs`） |
| 3 | **SSE 桩末尾 `[DONE]` 必须带空行** | 桩 LLM 的轮次"完成"了却没有 `assistant/message`，`turn/end` reason 是 `STREAM_CLOSED`，回复为空 | `EventSourceParserStream` 不 flush EOF 处的未终止事件：`data: [DONE]` 后必须有 `\n\n` | SSE 文本以 `data: [DONE]\n\n` 收尾（数组 join 时末尾多留一个空元素） |
| 4 | **Windows fs.watch 一次保存触发两次事件** | 一次保存产生两次重载，第二次是空变更的全量 dispose+apply（还可能在两次重载的空窗里看到"连接数 0"） | 写入文件触发 rename+change 双事件，且间隔可能超过 300ms 防抖 | 排队轮次带空变更列表直接跳过（`hot-reload.ts` 的 `doReloadOnce` 开头）；连接数断言用**轮询**（`waitSingleConnection`），不用单次采样 |
| 5 | **readline 反复 close/新建丢输入** | 交互输入第二问收不到（管道输入/挂起） | 第一个 `rl.close()` 后新建的 interface 收不到剩余输入；管道 EOF 时挂起的 question 永不 resolve | 复用**同一个** readline interface；监听 `close` 事件把挂起的提问 resolve 为空串（EOF 兜底），见 `src/cli.ts` |
| 6 | **js-yaml dump 会丢注释** | 写回 `config/qqbot.patch.yml` 后中文注释全没了 | dump 序列化不保留注释 | 凭据写回用**行级文本替换**（`src/cli.ts` 的 `setConfigValue`），禁止整文件 dump |
| 7 | **基类构造期间就调用 `this.init()`** | 子类字段还没赋值，init 提前跑 | `QQBot` 基类构造函数尾部 `this.init()`（异步不等待）；此时子类 `opts` 等字段尚未初始化 | 子类 `init` 先 `while (!this.opts) await sleep(10)` 等字段就绪；**新加字段记得在构造函数里赋值**（`onAuthFailure` 忘赋会导致凭据被拒回调永不触发，测试直接 FAIL） |
| 8 | **CJS require 绕过热重载版本化** | 热重载后基类还是旧逻辑 | `QQBot/` 经 `createRequire` 以 CJS 加载，模块缓存只一份，resolve hook 管不到 | 这是**有意**设计：热重载只重建连接不重建基类；改 `QQBot/` 必须重启进程 |
| 9 | **PowerShell 下看测试退出码被误导** | `2>&1` 把 stderr 包装成 ErrorRecord，明明 PASS 却显示 `[exit code: 1]` | PowerShell 对原生命令 stderr 的处理 | 用 `*>&1 \| Out-String` 再查 `$LASTEXITCODE`（node 进程真实退出码） |
| 10 | **创建 agent 后失败路径不 dispose 会泄漏 session** | 某条消息后该会话永久 `already exists` | create 成功（session 已入 store）但后续步骤抛错且没走 `handle.dispose()` | 任何 create/resume 之后的操作失败都要 dispose 句柄；`getOrCreate` 只在 `whenIdle` 成功后入 map |
