# DSH Desktop 升级前的插件适配机制

## 0. 原则与触发条件

**触发条件**：每次准备更新 DSH Desktop（含补丁、正式版、换通道）之前；或启动日志出现 skipped bundle / incompatible-version / 原插件行未挂载时。

**硬门禁**：本仓库 `package.json#engines.dsh` 目前**精确锁定 `0.3.0-rc.2`**。未完成下面 1–6 步并更新支持范围之前，不把新 Desktop 当作可投产环境。不要给不兼容插件申请 `runtimeVersion` 豁免；豁免只绕过检查，不校验行为。

**边界**：只改插件仓库，不改 `resources/app.asar`、不手改主 profile 的依赖区、不删除用户其他插件。验证只写隔离 `DSH_HOME`；主 profile 的安装/启用要用户另行确认。

## 1. 基线冻结与取证

在旧版仍可用时记录：

- Desktop 版本：应用中询问模型调用 `cordis_inspect → host.Runtime.getVersion`，终端用 `dsh --version`。本机当前两者都是 `0.3.0-rc.2`。
- 安装指纹：`resources/app.asar` 的 SHA256（只读）、实际 `DSH_INSTALL_DIR`、`DSH_NODE_EXECUTABLE`（Electron 作为 Node 时的 `process.versions.node`）。
- 本插件：Git 已知良好提交/tag、`package.json.version`、打包产物 `*.tgz` 的 SHA256、`docs/VERIFICATION.md` 最近一次通过日期与数字。建议先创建 tag：`git tag v0.1.0-host-0.3.0-rc.2`（仓库启用 Git 后执行）。
- 保留**上一版 Desktop 安装包/副本**作为回滚目标；不要把旧版插件包只留在应用缓存里。

## 2. 新版本变更对账（静态）

1. 阅读新安装目录内 `dsh/docs/upgrade-guide/README.md`，按“旧版本 → 新版本”逐条选相关指南；再用官方发行说明/发布差异补充。
2. 只对插件实际耦合的包做变更台账：`@deepseek-ai/dsh-tools`、`dsh-mcp-client`、`dsh-mcp-manager`、`dsh-agent-loop`、`dsh-agent`、`dsh-llm-pi-ai`（仅测试夹具）、Cordis Loader/插件清单。
3. 把每项归为 `breaking` / `behavior` / `capability`，写清证据路径与对应测试。未知项标 `unverified`，不能写“应该兼容”。

命令（只读）：

```powershell
cd C:\Daily\dsh-mcp-lazy-plus
npm run compat:check
```

脚本在普通 Node 下直接只读解析 `app.asar`，不启动 Electron，因此不依赖桌面进程权限或提权终端。预期对新版本首先出现 `FAIL plugin declares compatibility...`（精确锁定起作用）；其余契约若 FAIL，定位到下表的具体接缝。

## 3. 七个升级检查点与本插件的具体判据

| 接缝 | 当前依赖（0.3.0-rc.2 证据） | 新版本必查 | 失败时改哪里 |
|---|---|---|---|
| #1 工具目录来源 | `ctx.tools.getAll()` 无 scope；`ToolsService` 导出 | 返回的是全局全部注册，而非只看当前默认 profile/某 scope | `index.js reconcile()`：改为新读取接口，保持“只枚举，不修改” |
| #2 可见性原语 | `agent.ctx.tools.restrict({deny})`；restriction 只遮蔽 inherited，Agent 自有注册不被遮蔽 | `restrict` 调用上下文要求、deny 未知名行为、自有层例外是否变化 | `applyVisibility()`：若语义变化，必须调整准入，禁止用其隐藏 native Agent 自注册工具 |
| #3 事件 | `tools/change` emit；`agent/created` serial；`agent/turn-stopping` serial；`agent/disposed` emit；根 `session/event` 的持久 `turn/end`/`turn/start` | 名称、payload.agent、属性/监听时机、session.id 对应关系、是否仍有 `tools/change` | `install()` 中 `ctx.on`；`turn/end`+下一轮 `turn/start` 兜底清理错误/中止跳过 turn-stopping 的轮时曝光；兼容测试增加真实 payload |
| #4 工具定义与输出 | plain `{name,description,parameters,output:{schema,render},execute}`；参数使用 enum/min/max/items/required | raw JSON Schema 子集是否仍接受这些关键字；输出校验/render 返回约定 | `makeRouterTool()`；`npm test` 的返回包裹与真实 smoke 都要过 |
| #5 下一步生效语义 | Agent 每步 `ToolStep.capture`；router 执行中改 restriction，下一步才声明新工具 | 捕获时机；工具新增/移除投影；OpenAI-completions 等适配器下一请求是否带新声明 | `executeLoad()` 的提示语和 smoke 请求序列；不可承诺同一步并发调用刚加载工具 |
| #6 原生 MCP on-demand | `toolLoading: eager|on-demand`；`load_tools`；loader 定义带 `guidance.section="mcp:<server>:tools"`；`McpToolLoader` 用 `createScope(ctx,agent)` 注册到 Agent 自有层 | loader 名/枚举值/**guidance 元数据**/提示注入/注册层/释放时机；manager row 是否仍接受 `toolLoading`；含 `__` 的合法 serverName | `lib/core.js buildCatalog()`：先用 guidance 识别原生 owner，再按该 owner 整组放行；不要退回仅看短名 `load_tools`，会误伤同名 eager 工具或漏掉 `mcp__foo__bar__load_tools` |
| #7 清单、运行与清理 | `dsh.bundle.patch`、named exports `apply/name/inject`、`engines.dsh`；Windows Electron/Node；无外部依赖；`ctx.effect` 清理 | manifest 字段、exports、包安装路径、Node 版本、Electron asar 读取；卸载后 router/restriction 清除 | `package.json`、`cordis.patch.yml`、`index.js install()` 返回 disposer；更新 `scripts/compat-check.mjs` 断言 |

另查不在热路径但会破坏验证的：本地 `llm-pi-ai` 的 OpenAI-compatible 请求/流式响应、mock MCP stdio 协议；它们只属于 `scripts/runtime-smoke.mjs` 夹具，坏了先修夹具，不改生产运行路径。

## 4. 判定与适配

| 结果 | 处理 |
|---|---|
| 全部契约不变、真实 smoke 通过 | 只扩展 `engines.dsh` 与验证记录；例如确认整条 0.3.x 后写 `>=0.3.0-rc.2 <0.4.0`，不要无测试直接放开 0.4 |
| 兼容但行为/性能变化 | 在插件侧加回归测试并适配；版本号 minor/patch；记录旧版仍支持与否 |
| 破坏性 API 改变 | 修改插件适配层/重写相应接缝；不要改主程序或复制旧包到 profile 覆盖宿主；若无法保持旧版兼容，升 major 并明确支持矩阵 |
| 原生能力已覆盖插件 | 标记弃用路径或缩小插件职责；保留 fail-open/迁移说明 |

变更代码后，在 `package.json` 提升插件版本，并在同一次交付中修改 `engines.dsh` 与 `docs/upgrade-reports/v<new>-from-<old>.md`（写明每项检查、改动、测试证据、剩余限制、回滚）。本插件**不把未测试版本写进范围**。不要使用 `workspace:` 或空/非法范围。

## 5. 四层验证门禁

### L1 单元：状态机与边界

```powershell
npm test
```

必须全绿（当前 21 项）：配置校验、目录分组与 guidance 原生准入（含 `__` serverName 与同名 eager 工具）、搜索排序、目标解析原子性、每 Agent 隔离、`turn`/`sticky`、预算上限、目录变更剪枝、已有 Agent 领养、dispose 清理、restrict 临时失败同目录重试、`turn/end`/`turn/start` 兜底清理、非法参数拒绝、空目录。

### L2 静态契约：精确安装版本

```powershell
npm run compat:check
```

必须 `CONTRACTS_OK` 且退出 0。它只是静态前置，不代替 L3/L4。

### L3 打包产物真实运行（核心，不可跳过）

```powershell
npm run smoke -- --keep
```

脚本会：`npm pack` 当前工作树 → 在系统临时目录建隔离 `DSH_HOME` 与两个新 profile → 真实 Desktop 同版 CLI 加载 → 用本地 mock MCP（12 个带冗余 schema 的工具）和 mock LLM 录下实际出站请求 → 自动断言并退出 0。必须看到：

- `runtime` 等于待升级目标 X（不是旧版）。
- `eagerBaseline` 首请求含 `mcp__lab__echo_probe` 等真实工具。
- `plugin.initial.mcpTools` 为空且含 `mcp_lazy`；`afterSearch` 工具数与字节数完全不变。
- `afterLoad` 只增加所请求的 `mcp__lab__echo_probe`，随后实际 echo 结果 `ECHO:hello`、最终 `PLUGIN_OK router=true`。
- `turnTwoInitial` 回到隐藏态（新轮/冷 resume 重新路由）。
- `nativeCoexistence`：另起隔离 profile，一台 `serverName: foo__bar` 的原生 on-demand 服务器初始仅显示 `mcp__foo__bar__load_tools`；插件搜索/加载 lab 工具后该 loader 始终保留，且原生命名空间未被托管。
- 以上失败时退出非 0，不得带病更新 Desktop。

保留的临时目录内有 `runs/smoke-base/req-*.json`、`runs/smoke-plugin/req-*.json`、`runs/smoke-plugin-turn2/req-*.json` 原始请求体，可作为审计证据；验收后可按需清理自己创建的临时目录。

还需人工/独立冒烟检查自动化未覆盖项（至少在候选版本上做一次）：

1. 安装后确认 bundle 行的 `application`/加载状态，无 incompatible-version、无未处理异常；查看插件管理页中文/英文标题/描述/图标（当前 0.3.0-rc.2 的已验证范围仅 headless，不冒充 GUI 已验收）。
2. 两个并发 Agent：A 加载工具不影响 B；A 销毁后 B 仍隐藏。
3. `sticky` 在同一存活 Agent 多轮保留、`unload` 后隐藏；Host 重启后回到隐藏态。
4. `alwaysVisible`、`maxExposedTools` 超限错误、MCP 工具目录变化/断线后的刷新与恢复。
5. 同时配置一台原生 `toolLoading: on-demand`：插件初始请求应仍见其 `load_tools`，插件隐藏/恢复不得影响该 server；原生加载出的工具不得被误接管。

### L4 升级后生产观察（有限、可回滚）

- 新 Desktop 首次启动先看启动日志/插件列表本插件是否激活；新开一个会话调用 `mcp_lazy {action:"status"}`，核对 `managedTools`、`nativeOnDemand`、当前 `agentExposed`。
- 真实任务完成一次“搜索 → 加载 → 调用 → 下一轮重新加载”的闭环；看服务端 `prompt_tokens` 与实际响应质量，不把本地字节数直接当账单。
- 若出现隐藏工具不可用/可见性残留：在 profile overlay 把 `mcp-lazy-plus` 设 `disabled: true` 或回退到旧版 Desktop+旧插件包；原生 MCP 工具应恢复可见。保留日志，不在主 profile 临时改宿主安装文件。

## 6. 发布与回滚顺序

1. 在目标 X 的隔离环境通过 L1–L3；记录 `docs/VERIFICATION.md`（X、日期、产物 SHA256、关键数字、未覆盖边界）。
2. `npm pack` 生成 tarball；检查 `npm pack --dry-run --json` 文件清单；记录 SHA256；提交并 tag（如 `v0.1.1-host-0.3.1`）。
3. 先发布插件包，再更新本机/团队的 Desktop。安装包应指向已验收的 tarball 或 registry 精确版本，不用工作树未提交改动代替产物。
4. 回滚：Desktop 回到已验证版本；插件回到上一已验收 tarball/版本；`engines.dsh` 不兼容时应拒绝加载而不是绕过。本插件是纯宿主行和内存可见性限制，dispose/禁用即可恢复全部 MCP 工具，无持久化数据迁移。

## 7. 每次升级记录模板

```markdown
# Host OLD → NEW 适配记录（YYYY-MM-DD）
- 旧版精确版本 / asar SHA256：
- 新版精确版本 / asar SHA256：
- 官方升级指南条目：…（未读/不适用需说明）
- 七检查点：#1.. #7 每项 结论(通过/改动/不适用) + 源码行或运行证据
- 代码改动与插件新版本：
- engines.dsh 前后：
- `npm test`：通过数/失败数
- `npm run compat:check`：CONTRACTS_OK / 失败项
- `npm run smoke -- --keep`：runtime、产物 SHA256、各阶段工具数/字节数、退出码
- 人工边界：GUI/并发 Agent/原生共存/sticky/主 profile 是否覆盖
- 未覆盖/剩余风险：
- 回滚包与恢复命令：
```
