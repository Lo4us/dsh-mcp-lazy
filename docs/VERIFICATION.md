# 验证记录（DSH Desktop 0.3.0-rc.2，2026-12-22）

本页区分：**源码读取**、**模拟测试替身**、**真实安装运行时 + 本地 mock MCP/模型**。没有调用外部模型，没有把主 `desktop` profile 改为启用本插件。字节数是请求体中实际序列化 JSON 的 UTF-8 长度，不是服务商计费 token。

## 1. 宿主与原生 `toolLoading: on-demand`

### 1.1 当前桌面基线（只读取证）

- `cordis_inspect → host.Runtime.getVersion`：`0.3.0-rc.2`。安装目录位于 `...\DeepSeek Harness\resources\app.asar\dsh`，Electron 桌面包，不是源码 checkout。
- 当前 profile/全局补丁中检索到 0 行 `toolLoading`；`dsh-mcp-client` 的两种 transport 配置默认 `toolLoading:"eager"`（`dsh-mcp-client/lib/index.js:1771,1788`），只有精确 `"on-demand"` 才创建 `McpToolLoader`（`:1301`）。
- 当前会话日志 `~/.dsh/sessions/--C-Daily--/session-33dab795-1786-4bf4-b419-e6302697b6a4/session.v4.jsonl.zstd` 的第一个 `request/header`（seq=19）解压统计：
  - 总工具 **333** 个，`tools` 序列化 **800,487** UTF-8 字节。
  - `mcp__*` 工具 **222** 个、**665,169** 字节（占工具 JSON 83.1%）；非 MCP 111 个、134,984 字节。
  - 工具字节最大的命名空间：`wps` 45 个/299,686 B、`housecarl` 30 个/212,593 B、`github` 44 个/49,111 B、`chrome-devtools` 38 个/36,600 B。
- 因此实际桌面**当前没有启用**原生 `on-demand`。这不等于原生机制坏了：下面用同一安装运行实验。

### 1.2 原生机制源码（安装包内）

- `toolLoading:"on-demand"` 的 `McpToolLoader`：`dsh-mcp-client/lib/index.js:1064-1220`。初始只把 `mcp__<server>__load_tools` 注册到工具目录，其余工具定义留在 loader 的 `offered` Map；完整目录以系统提示 section `mcp:<server>:tools` 注入（`:1104-1108,1163-1173`），描述取首行、默认最多 160 字符（`:1746,1176-1180`）。
- 模型调用加载器后，`load()` 用 `createScope(this.ctx, agent)` 把选定工具完整定义注册到**该 Agent 的作用域**（`:1183-1207`）；下一步 `ToolStep.capture` 才能声明调用新工具。工具保留到 Agent 销毁；无按轮卸载、无全局搜索/预算/显式卸载。
- 原生加载进 Agent 自有层，`tools.restrict()` 只遮蔽 inherited 工具、不遮蔽 Agent 自有层（`dsh-tools/lib/index.js:561-585,594-607`）。因此本插件根据 loader 定义的 `guidance.section="mcp:<server>:tools"` 识别原生 owner 后整组放行，不用 deny 去对抗原生；该元数据也能正确识别合法名字含 `__` 的 serverName，不把普通同名 `load_tools` 工具误判为 loader。
- `dsh-mcp-manager` 托管行也暴露 `toolLoading`（`lib/server-row.js:29`）；但本机实际走全局 patch 的直接 `@deepseek-ai/dsh-mcp-client` 行，且均未写该键。

### 1.3 原生对照运行（隔离 `DSH_HOME`，真实 Loader/CLI）

两组 profile 仅差异 `toolLoading`，同一本地 mock MCP 返回 12 个带冗余 schema 的工具，同一本地 OpenAI-compatible mock 模型按状态调用工具，未访问外网模型。记录位于 `C:\Daily\dsh-mcp-lazy-plus-lab\runs\native-eager-v3` 与 `native-ondemand-v3`。

| 指标（主请求，过滤掉 0 工具的后台标题请求） | eager | on-demand |
|---|---:|---:|
| 初始 `tools` 数量 | 38 | 27 |
| 初始 `tools` JSON 字节 | 75,016 | 23,689 |
| 初始整请求体字节 | 88,284 | 38,137 |
| 初始系统提示字节 | 3,560 | 4,815 |
| 初始 MCP 工具 | `mcp__lab__echo_probe` 等 12 个 | 仅 `mcp__lab__load_tools` |
| 调用 loader 后下一步 | n/a | 28 个工具/24,776 B，出现 `mcp__lab__echo_probe` |
| 实际工具调用 | `ECHO:hello`，退出 0 | `ECHO:hello`，退出 0 |

实测 `load_tools` 返回 `Loaded: mcp__lab__echo_probe.`，随后实际 `mcp__lab__echo_probe` 调用成功；mock 模型最终输出成功标记。结论：**原生 `on-demand` 在 0.3.0-rc.2 生效**；当前桌面只是未配置。对同一 12 工具实验，原生完整首请求比插件约大 146 B（原生 loader schema 更小，但系统提示目录多出约 1.25 KB）；原生目录随工具数线性增长，插件固定只留一个路由且无系统目录。

## 2. 参考项目审查（静态，源码为本机克隆）

- 仓库 `https://github.com/leaforbook/dsh-mcp-lazy`，包 `@yilinxiao/dsh-mcp-lazy@0.5.1`，HEAD `91b68dcf3e0291bea6acc336720e9b6d305a79a5`（2026-08-20），克隆于 `C:\Daily\dsh-mcp-lazy-ref`。
- 自动 manager 入口 `lib/index.js:235-246` → `dsh-adapter.js:51-67` 强制检查 `ctx.tools.schemas()`；当前 0.3.0-rc.2 的 `ToolsService` 无该方法，只有 `getAll/get/names`，因此自动接管路径直接返回不支持，不隐藏任何工具。
- 自动 manager 能工作时的范围：一 Agent 只选一个 server；仅按名称/描述做 5 词级子串打分、无命中不选；轮末全隐藏；只接手新建 Agent，不领养已存在 Agent；未豁免任何服务器，原生 loader 会被当普通工具。它保留原 MCP executor（优点），有目录刷新失败保留旧目录等稳健逻辑。
- 显式 server 模式独立实现 MCP 连接、工具 schema、轮末卸载+连接保温、分页、有限重连；但该路径不通过原生输出校验/图片附件投影/会话重建重试，只保留文本投影，且其旧 peer 版本（`^0.1.0-rc.6`）与依赖未在此版验证。它的**连接层懒启动**是真实差别：原生与本插件都只减少 schema，不阻止 MCP 进程启动。

## 3. 本插件验证

### 3.1 已执行

1. `npm test`：**21/21 通过**（Node 24.18.1）。使用真实插件入口 + 符合当前 `getAll/restrict`/事件语义的测试替身；覆盖按 Agent 隔离、轮末、sticky、上限原子拒绝、目录变化、原生 guidance 准入（含 `__` serverName 与同名 eager `load_tools`）、失败回退（同目录、目录变更、轮末、`turn/end` 与 `turn/start` 重试）、非法 `server/tools/query` 拒绝、旧 Agent 领养、dispose。
2. `npm run compat:check`：**CONTRACTS_OK**，全部静态检查通过，包含 `ToolsService.getAll/restrict/register`、事件、工具投影、原生 loader、manager 行、`engines.dsh=0.3.0-rc.2` 精确匹配。仅静态，不代替运行。
3. `npm run smoke -- --keep`：把工作树 `npm pack` 为 tarball，安装到临时 `DSH_HOME` 的隔离 profile，用真实 Electron/CLI（runtime `0.3.0-rc.2`）运行；之后又以最终源码（含精确 `engines`）重跑 `npm run smoke`，均 **exit 0**。最终运行数字：

| 阶段 | 模型请求工具数 | 工具 JSON 字节 | MCP 工具 |
|---|---:|---:|---|
| eager 基线（无插件） | 38 | 75,016 | 12 个，含 `mcp__lab__echo_probe` |
| 插件初始 | 27 | 24,723 | 无；含 `mcp_lazy` |
| 插件 `search` 后 | 27 | 24,723 | 无（字节完全不变） |
| 插件 `load` 后下一步 | 28 | 25,810 | 仅新增 `mcp__lab__echo_probe` |
| 下一轮重入（新轮/冷 resume） | 27 | 24,723 | 无，重新隐藏 |

   相对 eager 基线，初始工具数 38→27（少 11 个），工具字节 75,016→24,723（**-50,293 B，-67.0%**）。在保留原始请求体的那次运行中，整请求体 88,284→37,991 B（**-50,293 B，-57.0%**），系统提示字节两者均为 3,560。`search` 后整请求体因多了工具结果消息为 39,599 B；`load` 后 41,125 B。模型实际调用 `mcp__lab__echo_probe` 得到 `ECHO:hello` 并输出 `PLUGIN_OK router=true`。

4. **原生共存现已包含在最终 `npm run smoke` 自动门禁中**：另起隔离 profile `smoke-coexist`，其中 lab 为 eager、`serverName: foo__bar` 为原生 on-demand（合法名字含 `__`）。最终产物运行输出 `PLUGIN_OK router=true nativeLoader=true`：初始 28 工具，MCP 工具仅 `mcp__foo__bar__load_tools`；搜索后仍是它；加载 lab echo 后 29 工具，MCP 工具并存为 `mcp__foo__bar__load_tools` 与 `mcp__lab__echo_probe`。确认原生 loader 既未被隐藏也未被本插件接管，并实测了 review 指出的 `__` serverName 边界。
5. 最初隔离验证阶段主 profile 未改动，后续已按用户授权安装并验证（见第 4 节）；未调用真实模型提供方。全量主 profile 的整请求字节收益仍是**投影**：按当前 header 的 222 个 MCP 工具/665,169 B 全部可由本插件管理、保留 111 个非 MCP 工具估算，工具 JSON 从 800,487 B → 约 134,984 B + 实测路由 schema 1,415 B = **136,399 B，约 -83.0%**，工具数 333→112。实际值受 native 豁免、alwaysVisible 和运行中其他插件动态改动影响；第 4 节的 `mcp_lazy.status` 已实测隐藏 222 个、665,169 B，但主会话尚未重新抓整包字节，因此 136,399 B 不是整包实测。

### 3.2 未覆盖 / 限制

- 主 `desktop` profile：后续已安装启用并由主会话 `mcp_lazy.status` 确认运行；尚未验证插件管理页实际标题/图标渲染、全部 40+ 插件的 GUI 回归以及真实模型请求。
- 未连接真实模型 API；验证的是实际出站请求体与真实 DSH 工具调度，不评估具体模型路由对工具新增消息的兼容。当前 pi-ai OpenAI-completions 路由在每次请求发送完整当前工具列表，DSH 也会记录工具增删；若换到不支持中途声明变化的协议，应追加相应 smoke。
- `sticky` 在同一存活 Agent 的跨轮保留仅单元测试验证（headless 一进程只跑一轮后退出，无法用多次 headless 进程模拟同一存活 Agent）；已实测的是默认 `turn` 的下一次冷 resume 重新隐藏，以及发现 Host 重启后内存态不会保留，因此命名不用 `session` 避免误解。错误/中止回合不触发 `agent/turn-stopping` 的情况由 `session/event` 的持久 `turn/end` + 下一轮 `turn/start` 兜底，已由单元事件替身覆盖；真实模型的失败/取消注入未纳入本次自动 smoke。
- 不提供连接层懒启动/进程保温（原生 `dsh-mcp-client` 持有连接与执行）；不是 Docker/Linux/macOS/其他 DSH 版本的兼容声明。
- `maxExposedTools` 只限制本插件托管工具的可见数量，不限制原生 `alwaysVisible` 或原生 on-demand 加载到 Agent 自有层的工具。

## 4. 主 profile 实际安装验证（2026-12-22 后续）

- 用户明确授权直接安装后，先备份 `desktop` profile 的 manifest/lock/patch 到 `C:\Daily\dsh-mcp-lazy-plus-lab\profile-backup-20261222-235031`，再调用 `plugin_manager install_bundle`（target 为插件工作目录）。返回 `version: 0.1.0`、`application: applied`、`warnings: []`。
- 实际 profile manifest 已包含 bundle `dsh-mcp-lazy-plus` 和依赖 `link:C:/Daily/dsh-mcp-lazy-plus`；安装目录内 `index.js` / `lib/core.js` 与源码 SHA256 一致。
- 在当前主会话实际调用新工具 `mcp_lazy {action:"status"}` 返回：`managedServers=15, managedTools=222, schemaBytes=665169, retention=turn, maxExposedTools=64`，`agentExposed (0)`，`agentHidden: 222`。这证明当前主 profile 中插件已经加载并把实际 15 台/222 个 MCP 工具隐藏，先前“预计可收起 222 个”从投影变成当前运行状态；主会话尚未在新请求里重新抓整包字节，因此不把 136,399 B 的投影写成主会话实测。
- 该安装是跟随本地源码目录的链接；源码更新后仍需重新启用/重载插件行并复验，发布产物与本地源码要从同一提交打出。
- 主会话加载后实际调用：`mcp_lazy {action:"search", query:"argus get_overview", limit:3}` 返回候选但不暴露 schema；`mcp_lazy {action:"load", tools:["mcp__argus__get_overview"]}` 返回已暴露 1/64；下一步真实调用 `mcp__argus__get_overview` 成功，返回本机 CPU/内存/磁盘/网络/GPU 等实时数据。
- GitHub 消费验证：从已推送的 fork 在隔离 profile `gh-consumer` 执行 `dsh plugin --profile gh-consumer add github:Lo4us/dsh-mcp-lazy` 退出 0，安装包版本 0.1.0、repository 指向 fork；真实 headless 通过本地 mock MCP/LLM 运行退出 0，输出 `PLUGIN_OK router=true nativeLoader=true`，初始 28 工具仅见原生 loader，加载后 29 工具含 lab echo 且实际调用成功。下载的 GitHub Release tarball 与本地最终构建 SHA256 一致。
- npm：直接用 web 登录态发布会返回 `E403`（写操作需要 OTP 或具备 bypass 2FA 的 granular token）。发布脚本已支持交互隐藏输入 OTP；最终由账号所有者提供的 granular token 在临时进程配置中完成上传，凭据未写入文件或日志。

## 5. npm 实际发布与 registry 延迟验证（2026-12-23）

- `0.1.0` 上传时 npm CLI 输出 `+ dsh-mcp-lazy-plus@0.1.0` 并返回 0，但 registry 当时只显示 `0.0.0-stage` 占位版本，`npm view dsh-mcp-lazy-plus@0.1.0` 仍为 404，导致旧脚本 30 秒轮询误报失败。约 4 分钟后版本可见，`dist-tags.latest=0.1.0`，`dist.integrity=sha512-X27vgqi8tgQLeVOLuSFNuRsGqeoy7FF9/pIcwFJcou9mOCx9DbgGDKIiAA/mojZwTXNgCUxEWtunwvZt6ReAJA==`。
- 从 npm 下载 `dsh-mcp-lazy-plus@0.1.0` tarball，SHA256 为 `f3383a6110c05ba04a833af2f811b57748fa424e263af8cf5de68a88f3b3c367`，与 GitHub Release 附件及本地已验收字节完全一致。
- 因此发布工具修复为：registry 回读默认最多等待 15 分钟；若再次发布遇 `Cannot publish over previously staged version` 不重复提交，只继续等待。`0.1.1` 已通过 token 上传并可见，但旧验证仍误读字段名，所以继续以 `0.1.2` 修正验证器：npm 12 的 `npm view ... --json` 返回扁平键 `dist.integrity` / `dist.tarball`（如 `0.1.1` 的 `sha512-C29RMJyU...`），修复后的脚本同时支持扁平与嵌套两种形状。`0.1.2` 随后又暴露 `dist-tags --json` 同样被单元素数组包裹，最终标签核对读错；`0.1.3` 修正为统一数组归一化，作为最终确认 `SYNC_OK` 的版本；产物哈希和发布回读见 GitHub Release 摘要与交付消息。
