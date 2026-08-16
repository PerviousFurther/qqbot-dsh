# src/（启动壳）agents.md

进程入口 + harness 组合 + 热重载器 + 凭据 CLI。**修改本目录必须重启进程**
（热重载只覆盖 `packages/qqbot-host/` 与配置文件）。

## 使用方（调用方）

你只需要调用启动壳，**不要读源码**。需要知道的全部：

- `bootBot()`（`boot.ts`）— 组合并启动整棵 harness 树（与 `dsh` CLI 同链路），
  返回 `{ ctx }`。测试脚本直接 import 它即可获得真实 harness。
- `startHotReload(ctx, enabled)` / `readLiveConfig()`（`hot-reload.ts`）—
  开启/关闭热重载、读当前配置。测试里 `hotState` 的计数在
  `packages/qqbot-host/src/state.ts`。
- `ensureQqCredentials(skip)` / `promptCredentials(...)` /
  `writeQqCredentialsToConfig(...)`（`cli.ts`）— 凭据交互输入与写回配置。
  启动壳在 boot 前调用；插件在凭据被拒时调用。
- 入口 `src/index.ts`：`node src/index.ts`（`--self-test` 跑离线自测）。
  启动顺序 = 注册热重载 hooks（第一行 import）→ 凭据检查/输入 → boot →
  启动 watcher → 常驻。

## 实现方（修改方）

改之前必读：根 `agents.md` 的铁律。

| 文件 | 职责 |
|---|---|
| `index.ts` | main：`ensureQqCredentials` → `bootBot` → `startHotReload` → 常驻；`--self-test` 自测；进程退出清理 |
| `boot.ts` | `bootBot`：bundle patch 层（base + headless + 本项目 `config/qqbot.patch.yml`）→ `@deepseek-ai/dsh-app-boot` 的 `boot()` |
| `hot-reload.ts` | 热重载器：`registerHooks` resolve hook 给插件源码 URL 追加 `?v=N`（`state.ts` 除外）；fs.watch 插件目录 + 配置文件（300ms 防抖）；串行重载（旧实例 disposer → 新实例 apply → 失败回滚） |
| `cli.ts` | 凭据交互：读/写 `config/qqbot.patch.yml`（**行级文本替换，禁止 js-yaml dump 整文件**——会丢中文注释）；单 readline 复用 + EOF 兜底；30s 节流 + 串行锁 |

不变量：

1. `src/index.ts` **第一行**必须 import `./hot-reload.ts`：resolve hook 要在
   Cordis loader 加载插件之前注册。
2. resolve hook 只重写 parent 在 `packages/qqbot-host/` 内、且位于
   `.../packages/qqbot-host/src/` 的目标（除 `state.ts`）；node_modules 与
   外部包不重写。
3. 热重载串行化（`reloading`/`reloadQueued`）：同一时间至多一个重载流程，
   排队轮次空变更直接跳过（Windows fs.watch 一次保存可能触发两次事件）。
4. 重载顺序：先加载新模块 + 校验配置（失败 = 继续旧实例）→ 再 disposer
   旧实例 → apply 新实例 → 失败回滚旧模块。
5. `cli.ts` 被插件经相对路径引用且不被版本化（跨重载共享进程级输入锁）——
   不要把需要「每次重载重新求值」的代码放进 cli.ts。
