# Copilot 启动参数覆盖

GitHub Copilot App **用户级扩展**：在会话启动或恢复时尝试一次 model、mode、reasoning effort 和 context tier 覆盖。之后可以正常手动切换，没有定时器或逐轮强制覆盖。

默认关闭，全部字段默认「不覆盖」。不会修改 App 安装包、系统提示词、权限策略或 App 全局模型设置。

## 安装与入口

需要支持扩展、canvas、session model/mode RPC 的 GitHub Copilot App，以及运行测试用的 Node.js 22+。SDK 由 App 注入，不要自行安装 `@microsoft/copilot-sdk`。

在仓库目录用 PowerShell 执行：

```powershell
.\install.ps1
```

默认安装到 `%USERPROFILE%\.copilot\extensions\startup-overrides`；设置了 `COPILOT_HOME` 时遵循该目录，也可使用 `.\install.ps1 -CopilotHome <目录>`。安装只复制列出的代码文件，保留已有用户配置。安装/更新后，在 App 中调用 `extensions_reload`，或重新启动/恢复会话。

配置入口：

- 请 Copilot「打开启动参数覆盖」，对应 `canvasId: startup-overrides`、`extensionId: user:startup-overrides`。
- 支持扩展 slash command 的宿主中使用 `/startup-overrides`；App 是否把它展示在命令选择器中由宿主决定，canvas 是已验证的入口。
- Canvas 内勾选启用，填入需要覆盖的字段，点击「保存，下次启动/恢复生效」。空白字段保持运行时原行为；关闭开关不会回滚已经应用的参数。
- 「手动应用已保存配置一次」是显式试用入口，只作用于当前会话，不产生后台循环。未保存的表单内容不会被应用。

模型目录由当前会话的 `session.rpc.model.list()` 提供。模型 ID 允许手填；是否可选、effort 取值和长上下文支持由运行时、账户权益、托管策略最终校验，不会静默换成别的模型。无 model 覆盖时，effort/context 应用于当前已选模型并保留其 provider。未指定 context 时保留当前 tier。

| 字段 | 可选值 |
|---|---|
| model | 空白或运行时支持的模型 ID |
| mode | 空白、`interactive`、`plan`、`autopilot` |
| reasoning effort | 空白或模型支持的字符串，例如 `low`、`high`；不硬编码未来模型枚举 |
| context tier | 空白、`default`、`long_context` |

选择 `autopilot` 只调用正常 `session.rpc.mode.set`，**不注册自动批准权限的处理器**，也不批准计划、压缩、文件操作或原生提示。需要宿主接续或确认的结果会报错交回 App 原生界面，不使用其他路径绕过。

## 生命周期与边界

扩展采用 eager loading，刻意不提供 request-driven `extension.json`：只在打开配置时才加载的扩展无法处理启动。

`joinSession()` 完成后先订阅 `session.start` / `session.resume`，再读取官方会话事件历史补齐已发生的启动事件。初始化时只取最近一次生命周期，随后只处理新的启动/恢复事件；不监听用户消息来强制参数。SDK 自身 join 默认抑制合成 resume 事件，避免递归。

每个生命周期事件 ID 在用户目录先写入一次性 receipt，再执行 RPC。重复事件、重复加载、重复打开 canvas 都不重试；首次加载到一个尚无 receipt 的现有会话，会补尝试其最近生命周期一次。**因此首次安装时保持默认关闭，先让现有会话加载扩展，再启用配置**，可避免这些现有会话首次加载时补应用。宿主仅切换面板但没有真实恢复事件时，不重新应用。

应用先 mode 后 model，避免 mode 切换附带的模型恢复覆盖用户选择。修改不是事务：后一步失败时前一步可能已经生效，不自动回滚覆盖用户操作。状态区读取真实 model/mode；失败显示具体原因。RPC 请求若被排队，结果是 `queued`，不是已生效；原生队列最终决定何时应用。插件不轮询、不重复发请求。

扩展只能在获准连接后修改会话，无法先于宿主创建会话，也不保证抢在宿主的第一条模型请求之前。宿主后续显式配置仍可覆盖本扩展。若 runtime 不暴露生命周期事件，明确报错，不用每轮 hook 假装支持。

receipt 在 RPC 之前落盘，实现 **at-most-once attempt**，不是“保证成功”：进程恰好在 claim 后崩溃可能跳过本次；失败也不在 reload 后重试。用户可修正配置后显式手动应用，或等下次真实恢复。不支持不具备这些官方接口的旧版宿主。

## 配置与并发

全局配置：`$COPILOT_HOME/extensions/startup-overrides/artifacts/config.json`，默认 `$COPILOT_HOME` 为 `~/.copilot`。receipt 位于同目录的 `receipts` 子目录，不随仓库发布；会话 ID 仅用于本地去重。

配置使用临时文件、文件同步与原子 rename，跨进程独占锁及 revision 乐观并发控制。两个面板同时保存时后者会收到冲突错误，必须重新读取再保存，不会悄悄覆盖前者。非法 JSON/字段会明确报错而非恢复默认值。运行时对不可用的模型配置可能在实际应用时才报错。

Windows 强制终止进程可能留下 `.lock`：先关闭所有相关写入进程，确认是残留锁后，只移除错误信息指定的锁文件。插件不会按超时擅自打断其他写入者。receipt 不应为了测试 reload 而删除，否则可能重应用。

Canvas 服务器仅绑定 `127.0.0.1` 随机端口，API 使用随机 bearer token、Host/Origin 检查和请求大小限制，无 CORS 开放；token 在 canvas URL fragment 中，不作为 HTTP 查询参数发送。关闭 canvas 会关闭对应服务器。配置无远程上报，不读取凭据。

## 开发与验证

```powershell
node --test tests\startup.test.mjs
```

无额外依赖。测试覆盖启动/恢复一次、reload 去重、手动切换保留、默认不覆盖、非法配置、RPC 拒绝/压缩/队列结果、跨进程并发保存、loopback API 与前端模型目录处理。

真实 App 验收已确认：用户扩展 eager 加载、canvas 打开和 actions 路由成功；另一会话首次加载根据 `session.resume` 实际把 reasoning effort 切为 `high`，原 `interactive` mode 保持不变，结果由 `getCurrent` 读回。重复 reload 没有重新应用已领取的生命周期。验收后全局配置恢复关闭和空值。

mode 三种值、context tier、拒绝及压缩分支有模拟 RPC 回归测试，未在真实宿主上执行模式切换、长上下文切换或压缩确认。当前无可用的浏览器连接，未做像素级/浏览器交互验收；loopback 页面和脚本 HTTP、前端目录逻辑已验证。App 完整退出再启动未单独演练；真实恢复/首次加载和跨进程 receipt 持久化分别验证。

正式源码在 `extension` 目录，安装脚本复制到用户扩展目录；不要把它同时放入项目的 `.github/extensions/startup-overrides`，以免与用户级安装发生身份冲突。不要提交 `artifacts`、本机配置、会话数据或 SDK 文件。
