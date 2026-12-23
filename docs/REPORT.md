# DSH MCP 按需加载：核查、参考分析与当前版本实现报告

> 日期：2026-12-22（Asia/Shanghai）。目标运行时：DSH Desktop **0.3.0-rc.2**（`cordis_inspect → host.Runtime.getVersion` 与 `dsh --version` 实测一致）。插件实现目录：`C:\Daily\dsh-mcp-lazy-plus`；参考仓库只读克隆：`C:\Daily\dsh-mcp-lazy-ref`。

## 1. `toolLoading: on-demand` 是否生效

### 结论先行

- **原生机制本身生效**。在安装版同版运行时（真实 Loader + Desktop CLI，隔离 `DSH_HOME`）上，开启该键的 MCP 首请求从 38 个工具 / 75,016 字节降为 27 个 / 23,689 字节，之后 `load_tools` 成功加载真实工具并被模型调用成功。
- **当前主桌面配置没有启用它**。当前 profile 与全局 MCP 配置未见 `toolLoading` 键；`dsh-mcp-client` 默认 `"eager"`，所以当前会话首个 `request/header` 实际仍注入 **333 个工具定义 / 800,487 字节**，其中 **222 个、665,169 字节（83.1%）**是 `mcp__*` 工具。
- 结论范围：**“原生能力有效”有运行时证据；“主 profile 已生效”不成立**。没有把主 profile 改成 on-demand 再测，因为那会改变所有随后会话的 MCP 可见性，属于需要确认的共享配置变更。

### 启用方式（原生）

位置：每台 MCP 服务器自己的 `config` 内，不是 profile 顶层。当前桌面用直接 `@deepseek-ai/dsh-mcp-client` 行，可改为/新增：

```yaml
- insert:
    - id: mcp-example-on-demand
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: example
        transport: stdio
        command: 'C:\path\to\server.exe'
        args: ['serve']
        toolLoading: on-demand
        # 可选：目录每条摘要的最大字符数，默认 160
        catalogDescriptionMaxLength: 160
```

也可通过 `@deepseek-ai/dsh-mcp-manager` 的 `servers.<name>.toolLoading: on-demand` 或 `@deepseek-ai/dsh-mcp-manager/server` 行设置；注意当前源码中 manager 的转发列表未包含 `catalogDescriptionMaxLength`，经 manager 走默认 160（源码读取，未单独运行 manager 变体）。修改后要重新组合/重载该 server；只为确认机制可先改一台低风险服务器并新开会话。当前 `~/.dsh/cordis.patch.yml` 的 MCP 段受 `dsh-plugin-tool-management` 管理，直接手改前应备份并确认其后续保存不会抹掉该键。

### 生效条件（源码 + 实测）

1. 服务器行 `toolLoading` 必须**精确为 `"on-demand"`**；缺省、拼错或 `"eager"` 都注册全部工具。两种 transport 的 `Config` 都含该枚举：`dsh-mcp-client/lib/index.js:1771,1788`；只有 `=== "on-demand"` 才创建 `McpToolLoader`（`:1301`）。
2. server 必须成功连接并完成 `tools/list`；目录由 loader 的 guidance 渲染为系统提示 `On-demand tools from MCP server <name>`，初始 token 成本是“1 个 loader schema + 全目录摘要文本”，不是零成本。
3. 使用者需是原生 Agent scope（本机标准 Agent 正常）。模型必须选对服务器并调用 `mcp__<server>__load_tools`，参数 `{"tools":["<raw tool name>", ...]}`；加载只在**下一步**进入声明。
4. 加载器名字被保留：server 若原始工具名恰好是 `load_tools`，原生跳过该工具。
5. Agent 存活期间已加载工具保持可见（无轮末卸载、无单工具卸载）；Agent 销毁才释放作用域。

### 可验证检查法

- **静态**：`dsh-mcp-client` 的 `Config` 默认值和 `McpToolLoader` 是否存在；当前 profile/全局补丁是否实际写了键。
- **黑盒请求取样**：用隔离 `DSH_HOME` 和本地 OpenAI-compatible 录制服务，把同一 mock MCP 分别设为 `eager`/`on-demand`，读取真正发往模型的 HTTP JSON 的 `tools`、`messages[].content` 与整包字节；不要只看工具列表 UI。工具数组里初始应只见 loader 不见真实工具，系统提示里应见目录；loader 返回后下一请求才出现目标工具。本仓库 `npm run smoke` 演示了自动录制方法（插件路径）；原生对照原始日志在 `C:\Daily\dsh-mcp-lazy-plus-lab\runs\native-eager-v3`、`native-ondemand-v3`。
- **主会话只读核对**：解压 `session.v4.jsonl.zstd` 多帧，解析 `request/header` 的 `data.header.tools` 计数与 `Buffer.byteLength(JSON.stringify(tools))`。本次得到 333/800,487 B；这种口径是注入工具定义的精确序列化字节，不等同计费 token。

## 2. 参考项目分析

仓库 `leaforbook/dsh-mcp-lazy`，本机 HEAD `91b68dcf`，包版本 `0.5.1`，README 自述只测过 DSH `0.1.0-rc.6/7/8`，peer 仍 `^0.1.0-rc.6`。

### 实现思路与范围

- **自动 manager**：监听 `tools/change`，把 `mcp__<server>__<tool>` 按服务器分组；给每个 Agent 安装 `agent.ctx.tools.restrict({deny})`，只暴露共享路由 `mcp__router__search_and_activate` 和选中服务器的工具；`agent/turn-stopping` 全部重新隐藏。不替换第三方 MCP 的执行器，只控制 schema 可见性。
- **显式 server 模式**：插件自己持有 MCP Client/transport（stdio 或 Streamable HTTP），轮末卸载工具但连接保温 `warmIdleMs`（默认 300s），有限重连、分页发现目录、动态刷新；提供 `mcp__<server>__activate/deactivate`。这提供参考项目独有的“连接层懒启动/保温”。
- **优点**：执行器归属清楚（自动模式不重写工具执行）；按 Agent 隔离；失败尽量 fail-open；目录刷新失败保留旧目录；连接保温与有限重连做得细；文档诚实说明可接管边界。

### 不足（对应源码）

1. **当前版本自动路径直接失效**：`lib/dsh-adapter.js:55-67` 强制 `ctx.tools.schemas()`，而 0.3.0-rc.2 的 `ToolsService` 只保留 `getAll/get/names/...`；`unsupported universal manager` 后直接 no-op。旧兼容测试 `test/dsh-version-compat.test.mjs` 用假的 `schemas()`，测不到真宿主变化。
2. **路由能力弱**：`lib/tool-router.js:214-245` 只接受必填 `query`；`selectRoute`（`:32-50`）全 0 分或并列 top 不选，冷态无法列服务器；自动项 `routingHints` 为空。描述子串打分没有工具级 Top-K 结果/总数。
3. **只能单服务器整台加载**：`selectedServer` 单值（`lib/universal-manager.js:263-271`）；`reveal` 覆盖前一个选择，无法同时暴露两个 MCP 或只加载某服务器里的一两个工具。
4. **生命周期与预算**：自动模式只有每 Agent 全隐藏，无 `sticky`、单次保留策略、显式卸载或数量上限；没有 `alwaysVisible` 白名单。
5. **只领养新 Agent**：只监听 `agent/created`，插件后启用/HMR 前已存在的 Agent 不会被隐藏。没有友好 `status` 自检面。
6. **原生 on-demand 不协调**：若混用原生 loader，参考自动路径会将它视作普通 MCP 工具；原生加载进 Agent 自有层的工具不受 deny 影响，可能造成路由/限制语义不一致。
7. **显式连接层独立复写执行链**：`lib/index.js:150-207` 仅文本投影，丢失图片/资源内容，绕开现行原生输出 schema 校验、结构化错误与重试细节；其旧 peer 依赖不能直接声明适配 0.3.0-rc.2。

## 3. 本插件的实现与改进

### 目标形态与交付位置

- 形态：**Host-only、零运行时依赖的 DSH external bundle**（`dsh.bundle.patch` + named exports `apply/name/inject`），不包含 Client UI。原因：先解决核心上下文占用与真实加载闭环，保持最小权限面和可回退；是否再做 Settings 页/发布 npm 见待确认事项。
- 源码：`C:\Daily\dsh-mcp-lazy-plus`。运行文件：`index.js`、`lib/core.js`、`cordis.patch.yml`、`locale/en.json`、`locale/zh.json`、`icon.svg`。测试：`test/plugin.test.mjs`、`test/fixtures/*`、`scripts/runtime-smoke.mjs`、`scripts/compat-check.mjs`。最终打包产物在同目录 `dsh-mcp-lazy-plus-0.1.0.tgz`（由 `npm pack` 生成，哈希见交付消息/验证记录）。

### 做了哪些相对改进

| 问题 | 本插件实现 |
|---|---|
| 无法在 0.3.0-rc.2 自动接管 | 改用 `ctx.tools.getAll()` 发现、`agent.ctx.tools.restrict({deny})` 每 Agent 遮蔽；对非 MCP、已有其他工具零改动 |
| 原生/参考要逐服务器配置或列目录 | 自动发现当前所有 eager `mcp__*` 工具；模型只多一个固定 `mcp_lazy`，不往系统提示写全目录 |
| 参考只能单服务器整台 | `mcp_lazy {action:"search", query}` 工具级 Top-K；`load` 可传多个完整名、`server`+短名、或整台；`unload` 按工具/服务器/全部 |
| 轮末必须全清 | 默认 `turn` 自动清；每 Agent 可 `sticky` 保留到存活 Agent 销毁或显式 `unload`；不持久化内存态，Host 重启回隐藏 |
| 无预算与例外 | `maxExposedTools` 超限原子上限；`alwaysVisible` 按服务器或完整名豁免；`searchLimit` 可配 |
| 原生混用冲突 | 依据原生 loader 的 `guidance.section="mcp:<server>:tools"` 识别真实 owner 并整段 namespace 放行，列入 `status.nativeOnDemand`；支持含 `__` 的合法 serverName，也不误伤名为 `load_tools` 的普通 eager 工具 |
| 诊断与清理 | `status` 给目录数/字节/已暴露模式/是否因异常 bypass；安装领养已有 Agent，销毁/dispose 释放；失败 fail-open 并节流日志，目录签名变化自动重试 |
| 执行安全边界 | 插件只注册一个路由；加载是移除对应继承工具的 deny，不放行执行守卫/审批；第三方工具继续走原生 executor 与输出校验，不重写连接/图片投影 |

明确取舍：**没有移植参考项目的显式连接层懒启动/保温**。原生 `toolLoading` 和本插件都只减少上下文，不关闭 MCP 进程；需要“平时不启动 server”的用户应保留/使用连接层方案。这是本版有意收窄的范围，不宣称功能超集。

### 使用（启用后）

```json
{"action":"search","query":"截图"}
{"action":"load","tools":["mcp__windows-mcp__Screenshot"]}
{"action":"unload","tools":["mcp__windows-mcp__Screenshot"]}
{"action":"status"}
```

新加载工具**下一步**才可调用，不要在同一个助手消息里与 `mcp_lazy` 并发调用刚加载工具。配置项：`retention: turn|sticky`（默认 `turn`）、`maxExposedTools`（默认 64）、`searchLimit`（默认 8）、`alwaysVisible`（默认 `[]`）。包没有外部 npm 依赖，可 `dsh plugin --profile desktop add file:C:/Daily/dsh-mcp-lazy-plus` 或在 Plugins → Add plugin 选择目录；此操作影响主 profile；该安装随后已按用户确认执行，见文末后续执行记录。

### 真实验证与数字

- `npm test`：21/21 通过（替身覆盖状态机边界，含 guidance 准入、错误/中止回合的 `turn/end` 清理、瞬时失败重试与非法参数拒绝）。
- `npm run compat:check`：CONTRACTS_OK（真实安装 asar 只读；无副作用）。
- `npm run smoke -- --keep`：**打包成 tgz → 安装到隔离 profile → 真实 Desktop 0.3.0-rc.2 Electron/CLI → 本地 mock MCP 实现 tools/list/call → 本地 mock LLM 录制实际请求**。结果：

| 阶段 | 请求工具数 | 工具 JSON 字节 | 观察 |
|---|---:|---:|---|
| 无插件 eager 基线 | 38 | 75,016 | 12 个 lab 工具全部可见 |
| 插件初始 | 27 | 24,723 | lab 工具 0 个，只有 `mcp_lazy` 路由 |
| `search` 后 | 27 | 24,723 | 返回候选，字节完全不变 |
| `load` 后下一步 | 28 | 25,810 | 仅新增 `mcp__lab__echo_probe` |
| 下一轮冷 resume | 27 | 24,723 | 自动重新隐藏 |

模型实际调用加载出的 MCP echo 工具得到 `ECHO:hello`，最终退出 0 输出 `PLUGIN_OK router=true`。初始工具字节下降 50,293 B（67.0%），整请求体 88,284→37,991 B（57.0%）。同一自动 smoke 另起 profile 验证原生共存：一台合法名字 `serverName: foo__bar` 的原生 on-demand 服务器初始仅显示 `mcp__foo__bar__load_tools`（28 个工具）；加载 lab echo 后为 29 个，两个原生/插件 MCP 工具并存，loader 未被隐藏或接管。全部原始证据与未覆盖范围见 `docs/VERIFICATION.md`。**主 profile 后续安装后 `mcp_lazy.status` 已实测隐藏 222 个、665,169 B**；整包工具字节 136,399 B 仍是从捕获 header 做的投影，不是主会话重新抓包值。

## 4. 升级适配机制

完整可执行手册在 `docs/UPGRADE-ADAPTATION.md`，核心是“**先验收插件，再更新 Desktop**”且用精确 `engines.dsh` 强制门禁：

1. **冻结基线**：记录旧/新 Desktop 精确版本、`app.asar` 指纹、已验证插件 tarball SHA256 与上一版 Desktop 回滚副本；当前 `engines.dsh` 精确锁 `0.3.0-rc.2`，新版本未验收会被拒绝加载而非静默跑坏。
2. **读升级指南 + 七检查点对账**：`getAll/restrict` 工具服务；生命周期事件（`tools/change`、`agent/created`、`agent/turn-stopping`、`agent/disposed`，以及兜底用的持久 `session/event` `turn/end`/`turn/start`）；工具定义/输出投影及下一步生效；原生 `toolLoading/load_tools/guidance.section/Agent 自有层` 语义；manifest/exports/Windows Electron 与 disposer 清理；夹具协议。先跑 `npm run compat:check`，任何 FAIL 先归因。
3. **分类与改动**：`breaking` 改插件适配层并加回归；`behavior` 加测试；无变化才扩展 `engines.dsh` 到实测范围；不能通过豁免/覆盖宿主旧包绕过。改插件版本并写升级记录。
4. **四层验证**：`npm test` → `npm run compat:check` → `npm run smoke -- --keep`（真实打包产物在同版 CLI 完成 eager 对照/隐藏/搜索/加载/调用/下一轮；失败非 0）→ 升级后 GUI/并发 Agent/原生共存/回滚观察。明确记录未覆盖边界。
5. **发布/回滚**：先交付已验 tarball，再升级 Desktop；不行就禁用 `mcp-lazy-plus` 行或回退旧 Desktop+旧插件。没有持久化数据迁移，禁用它即恢复所有原生 MCP 工具。

### 后续执行记录

- **部署目标已确认并执行**：用户要求直接安装到当前 profile。`plugin_manager install_bundle` 返回 `application: applied`；主会话 `mcp_lazy.status` 实测 `managedServers=15, managedTools=222, hidden=222`，并保留安装前 profile 备份。
- **发布形态已确认并部分执行**：用户指定 fork 原仓库并同步发布 GitHub 与 npm。GitHub fork `Lo4us/dsh-mcp-lazy` 与 npm 包 `dsh-mcp-lazy-plus` 均已发布：`0.1.0` 已上线并核对 integrity 与下载 tarball，随后以 `0.1.1` 修正 registry 新包校验等待时间。Client 设置页/斜杠命令不在此版本。
- **主会话真实调用通过**：搜索 `argus get_overview` 不暴露 schema；加载 `mcp__argus__get_overview` 后下一步实际调用成功返回本机实时系统数据。GitHub fork 安装到另一个隔离 profile 也通过真实 mock smoke（`PLUGIN_OK router=true nativeLoader=true`）。npm 发布已完成：`0.1.0` 至 `0.1.3` 已上线；`0.1.0` 的 registry tarball 与 GitHub Release 附件逐字节哈希一致，发布工具在 `0.1.1`–`0.1.3` 中依次修正 registry 校验等待、npm 12 扁平点号字段与数组包装解析，`0.1.3` 完成自动 `SYNC_OK`。
- 已知但非阻塞：`sticky` 不跨 Host 重启持久化；未做连接层懒启动；真实模型 API、插件管理页渲染与全部 40+ 插件 GUI 回归未做端到端验收。
