# Copilot 启动参数覆盖

GitHub Copilot App **用户级扩展**：在会话启动或恢复时尝试一次 model、mode、reasoning effort 和 context tier 覆盖。之后可以正常手动切换，没有定时器或逐轮强制覆盖。

默认关闭，全部字段默认「不覆盖」。不会修改 App 安装包、系统提示词、权限策略或 App 全局模型设置。

## 安装与入口

同一台机器请只选一种安装方式，避免 Agent Plugin 与 `~/.copilot/extensions/startup-overrides/` 同时加载造成重复注册。配置统一保存在 `$COPILOT_HOME/extensions/startup-overrides/artifacts/config.json`（默认 `~/.copilot/extensions/startup-overrides/artifacts/config.json`），更新或切换安装方式不丢失配置。

### 1. 推荐：Agent Plugin 安装

```bash
copilot plugin install zzy0302/copilot-startup-overrides
```

- 更新：`copilot plugin update startup-overrides`
- 卸载：`copilot plugin uninstall startup-overrides`
- 自带 `/startup-overrides` Skill 入口，也可直接说「打开启动参数覆盖」或「修改默认启动模型/模式」。

### 2. Copilot App 原生 `install_extension` / 复制自动安装（免 `git clone`）

目录 URL：`https://github.com/zzy0302/copilot-startup-overrides/tree/master/com.github.copilot/extensions/startup-overrides`

直接复制下面整段发给另一台电脑或另一个 Copilot App 即可自动安装与配置（填好末尾可选参数可顺带保存）：

```text
请帮我安装并配置 GitHub Copilot App 用户级扩展 startup-overrides。不要执行 git clone。

1. 安装（二选一）：
   - 优先调用内置工具：
     install_extension({ url: "https://github.com/zzy0302/copilot-startup-overrides/tree/master/com.github.copilot/extensions/startup-overrides", scope: "user", name: "startup-overrides" })
   - 若无 install_extension 或失败，仅从 zzy0302/copilot-startup-overrides（master 分支）的 com.github.copilot/extensions/startup-overrides/ 目录读取 7 个文件：
     extension.mjs, lifecycle.mjs, server.mjs, store.mjs, ui.css, ui.html, ui.js
     私有仓库优先：gh api -H "Accept: application/vnd.github.raw" "/repos/zzy0302/copilot-startup-overrides/contents/com.github.copilot/extensions/startup-overrides/<文件名>?ref=master"
     公开仓库可直接拉取：https://raw.githubusercontent.com/zzy0302/copilot-startup-overrides/master/com.github.copilot/extensions/startup-overrides/<文件名>
     写入 $COPILOT_HOME/extensions/startup-overrides/（默认 ~/.copilot/extensions/startup-overrides/）；保留已有 artifacts/config.json，不安装 @microsoft/copilot-sdk，不创建 package.json 或 extension.json；完成后调用 extensions_reload。

2. 校验：
   调用 extensions_manage({ operation: "inspect", name: "startup-overrides" })，确认 user:startup-overrides 为 running/ready。

3. 打开配置面板并按需保存：
   调用 open_canvas({ canvasId: "startup-overrides", instanceId: "startup-overrides-settings", input: {} })。
   - 下方参数全部留空时仅打开面板，不改配置。
   - 填写了任意参数时，先调 invoke_canvas_action({ instanceId: "startup-overrides-settings", actionName: "status" }) 取 revision，再调 save 保存（enabled: true，未填字段传 ""）。

可选启动覆盖参数（留空不覆盖）：
- model:
- mode:            # interactive | plan | autopilot
- reasoningEffort: # 如 low | medium | high | xhigh | max
- contextTier:     # default | long_context
```

### 3. 单文件 Release 离线安装

从 [Releases (`v1.1.1`)](https://github.com/zzy0302/copilot-startup-overrides/releases/tag/v1.1.1) 下载 `extension.mjs`（可对照 `SHA256SUMS.txt` 校验），放入 `$COPILOT_HOME/extensions/startup-overrides/extension.mjs`（默认 `~/.copilot/extensions/startup-overrides/extension.mjs`），在 Copilot App 中调用 `extensions_reload` 即可。

本地仓库脚本安装可执行 `.\install.ps1`；从源码构建单文件产物可执行 `node scripts\build-single-file.mjs`（输出至 `dist/`）。

### 配置入口与支持参数

- 请 Copilot「打开启动参数覆盖」，对应 `canvasId: startup-overrides`、`extensionId: user:startup-overrides`。
- 支持扩展 slash command 的宿主中使用 `/startup-overrides`；canvas 是已验证的入口。
- 面板自动读取本地模型目录缓存（`artifacts/models-cache.json`，首次无缓存自动拉取并落盘），点击「刷新模型」强制向运行时拉取并覆盖缓存；选中模型后动态切换 `autoTier`/`fusionTier` 或 `reasoningEffort`/`contextTier` 可选项，保存仅作用于后续会话；「立即应用一次」作用于当前会话且不受启动/恢复开关限制。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `false` | 总开关 |
| `applyOnStart` / `applyOnResume` | `true` / `false` | 分别控制新会话启动与会话恢复是否应用 |
| `model` | `""` | 空白、`auto`、`fusion` 或具体模型 ID |
| `autoTier` / `fusionTier` | `""` / `""` | Auto/Fusion 档位（互斥；`fusion` 不可配 `autoTier`） |
| `mode` | `""` | 空白、`interactive`、`plan`、`autopilot` |
| `reasoningEffort` | `""` | 空白或模型支持的推理强度 |
| `contextTier` | `""` | 空白、`default`、`long_context` |
| `overrideModels` | `[]` | 允许被覆盖的源模型 ID 白名单（最多 100 项） |
| `unmatchedModelBehavior` | `"protect"` | `protect`（保护显式指定模型）或 `override` |
| `enableLogging` | `false` | 是否写入会话事件日志（默认关闭，`status` 面板始终可读） |
| `receiptRetentionDays` | `14` | 历史 receipt 自动清理保留天数（`1`–`365`） |

选择 `autopilot` 只调用正常 `session.rpc.mode.set`，**不注册自动批准权限的处理器**，也不批准计划、压缩、文件操作或原生提示。需要宿主接续或确认的结果会报错交回 App 原生界面，不使用其他路径绕过。

## 生命周期与边界

扩展采用 eager loading，刻意不提供 request-driven `extension.json`：只在打开配置时才加载的扩展无法处理启动。

`joinSession()` 完成后先订阅启动/恢复与模型/模式变更事件，并注册 `onUserPromptSubmitted` 钩子，再读取官方会话事件历史补齐最近一次生命周期。初始化期间收到的事件一并去重合并，避免漏掉延迟解析或用户选择。SDK 自身 join 默认抑制合成 resume 事件，避免递归；不使用定时器，也不在后续轮次重复强制参数。

`session.start` 与 `session.resume` 分别受 `applyOnStart`（默认 `true`）和 `applyOnResume`（默认 `false`）控制；对应开关关闭时跳过整个生命周期的延迟模型与模式应用。显式指定模型启动时，按 `overrideModels` 与 `unmatchedModelBehavior`（默认 `protect`）判定：空源模型、命中白名单、`override` 模式，或白名单为空时的延迟 `startup`/`managed_settings` 默认模型允许覆盖；其余情况保护原模型（`skipped_protected_model`），仅跳过模型/档位/effort/context 覆盖而不影响独立的 `mode` 覆盖。

每个启动/恢复事件 ID 在用户目录先写入一次性 receipt，再执行 RPC。receipt 同时保存本生命周期的配置快照，保存新配置不会改变尚在解析的目标；关闭总开关则会阻止后续补应用。重复事件、重复加载、重复打开 canvas 都不重试；首次加载到一个尚无 receipt 的现有会话，会补尝试其最近生命周期一次。**因此首次安装时保持默认关闭，先让现有会话加载扩展，再启用配置**，可避免这些现有会话首次加载时补应用。旧版 receipt 没有配置快照时，升级后以当前配置补齐内存中的目标，不重新执行已领取的启动事件。

新建会话预热阶段（`session.start` 且当前生命周期段尚未出现 `user.message` 或 `userPromptSubmitted` 钩子事件）会立即应用 model/effort/context，而将 `mode` 延迟到首次 `onUserPromptSubmitted` 钩子执行（使用独立一次性 receipt `<eventId>:mode` 与 `expectedMode: "interactive"`），避免 Copilot App 前端在 `session_created` 时用草稿框默认 `initialMode` 覆盖早期推送的 mode。仅配置 mode 时，`session.start` 状态为 `pending_first_prompt`。若延迟期间观察到 `session.mode_changed` 或运行时返回 `modeApplied: false`，则尊重外部选择记为 `skipped_manual_mode`；若切到 `plan` 等模式导致模型变化且用户未手动选模，会补应用一次模型参数。第 2 轮及后续提示词直接快速返回，不重设 mode；钩子内异常一律捕获记录，不阻塞发送消息。预热期 reload 仍保留延迟 mode 等待首次提交；`session.resume` 与已进入对话的 `session.start`（首次加载无 receipt 时）均立即应用 mode，若当前生命周期段已有 `session.mode_changed` 则跳过。

新会话的模型目录可能尚未就绪。每次模型应用先等待当前会话的 `session.rpc.model.list()` 完成，再调用带 `requireAvailable: true` 的 `switchTo`，避免把未加载的目录误判成目标模型不可用。

宿主可能稍后通过 `session.model_change` 的 `source: startup` 或 `managed_settings` 落盘启动/公司默认模型。若其与本生命周期已配置的 model/effort/context 不符，扩展按该模型事件的稳定 ID **只补应用模型参数，不重新设置 mode**；已匹配则不重复切换。仅配置 effort/context、且当前模型尚未解析时，状态为 `waiting_for_model`，保留已经应用的 mode，等上述事件再应用。SDK 自己的模型事件不会触发循环。此机制仍遵循运行时托管策略，只能覆盖允许覆写的默认值，不能绕过锁定模型策略。

本生命周期只要观察到用户模型选择（如 `model_picker`、`model_command`、`settings_command`、`config_command`），就停止其后所有自动模型覆盖，直到下次真实启动/恢复。目录预热期间发生的手动选择也会阻止尚未发出的切模请求。历史回放先检查最近生命周期内是否已有用户选择，不会先重放早期默认模型再覆盖手动结果；未知模型事件来源按保守方式停止自动覆盖。

应用先 mode 后 model，避免 mode 切换附带的模型恢复覆盖用户选择。修改不是事务：后一步失败时前一步可能已经生效，不自动回滚覆盖用户操作。状态区读取真实 model/mode；失败显示具体原因。RPC 请求若被排队，结果是 `queued`，不是已生效；原生队列最终决定何时应用。插件不轮询、不重复发请求。

扩展只能在获准连接后修改会话，无法先于宿主创建会话，也不保证抢在宿主的第一条模型请求之前。除上述启动/托管默认模型事件外，不主动撤回其他来源的模型变化。宿主仅切换面板但没有真实恢复事件时，不重新应用 mode。若 runtime 不暴露生命周期事件，明确报错，不用每轮 hook 假装支持。

receipt 在 RPC 之前落盘，实现**每个启动/恢复或启动模型事件 at-most-once attempt**，不是“保证成功”：进程恰好在 claim 后崩溃可能跳过该事件；失败也不在 reload 后重试同一事件。新的启动/托管模型事件可独立触发上述补应用。用户也可修正配置后显式手动应用，或等下次真实恢复。不支持不具备这些官方接口的旧版宿主。

## 配置与并发

全局配置：`$COPILOT_HOME/extensions/startup-overrides/artifacts/config.json`，默认 `$COPILOT_HOME` 为 `~/.copilot`。旧版 v1 配置读取时自动补齐新字段默认值，严格拒绝未知字段与非法类型。receipt 位于同目录 `receipts/` 子目录，启动和保存配置时会在后台自动清理超过 `receiptRetentionDays` 天的旧 `.json` 及超过 1 小时的残留 `.tmp`（跳过当前会话与 `.lock`）。

配置使用临时文件、文件同步与原子 rename，跨进程独占锁及 revision 乐观并发控制。两个面板同时保存时后者会收到冲突错误，必须重新读取再保存，不会悄悄覆盖前者。非法 JSON/字段会明确报错而非恢复默认值。

Windows 强制终止进程可能留下 `.lock`：先关闭所有相关写入进程，确认是残留锁后，只移除错误信息指定的锁文件。

Canvas 服务器仅绑定 `127.0.0.1` 随机端口，API 使用随机 bearer token、Host/Origin 检查和请求大小限制，无 CORS 开放；token 在 canvas URL fragment 中，不作为 HTTP 查询参数发送。关闭 canvas 会关闭对应服务器。

## 开发与验证

```powershell
node --test tests\startup.test.mjs
node scripts\build-single-file.mjs
```

无额外依赖，单元测试覆盖 `applyOnStart`/`applyOnResume` 开关、显式模型保护与 `overrideModels`/`unmatchedModelBehavior`、`auto`/`fusion` 档位与 `pendingAutoTier`、`getSelectionPolicy` 动态能力、v1 配置向下兼容、`enableLogging` 开关、过期 receipt 清理、预热期 mode 延迟到首次提示词、延迟启动/托管默认模型补应用、手动切模及历史回放保护、跨进程并发保存、loopback API、`plugin.json`/`SKILL.md` 与单文件构建产物端到端校验。

真实 App 验收已确认：用户扩展 eager 加载、canvas 打开和 actions 路由成功；新会话的 model / reasoning effort 与首条消息触发的 mode 切换均已实测生效，跨会话 `session.resume` 推理强度覆盖与 reload 不重应用已验证。`contextTier`（`long_context`）、压缩确认分支及完整 App 冷启动由模拟 RPC 与跨进程持久化测试覆盖。

正式源码位于 `com.github.copilot/extensions/startup-overrides/`，Skill 位于 `skills/startup-overrides/SKILL.md`，插件清单位于根目录 `plugin.json`。不要提交 `dist/`、`artifacts/`、本机配置、会话数据或 SDK 文件。
