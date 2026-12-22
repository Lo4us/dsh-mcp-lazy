# dsh-mcp-lazy-plus

为 DeepSeek Harness Desktop 设计的 MCP 工具按需披露插件。它把当前会话用不到的 MCP 工具 schema 从模型请求中收起，只保留一个固定的小路由工具 `mcp_lazy`；需要时搜索、按工具或按服务器加载，模型下一步即可调用，轮末自动隐藏（可配置）。

> 本项目是 [leaforbook/dsh-mcp-lazy](https://github.com/leaforbook/dsh-mcp-lazy) 的 fork，针对 DSH Desktop 0.3.0-rc.2 重写了自动管理路径。原项目 copyright (c) 2026 leaforbook，MIT；原仓库历史保留在 fork 中。

已验证目标：DSH Desktop `0.3.0-rc.2`（Windows，`Runtime.getVersion` 与 `dsh --version` 一致）。`engines.dsh` **精确锁定为 `0.3.0-rc.2`**：任何新 Desktop 版本都必须先运行适配门禁、通过后再把验证过的版本写入范围，避免升级后插件静默失效。流程见 [升级适配流程](docs/UPGRADE-ADAPTATION.md)。

## 解决的痛点

本机 2026-12-22 当前会话的首个 `request/header` 记录了 333 个工具定义、序列化 UTF-8 800,487 字节；其中大部分来自 13 个已启用的 MCP。原生 `toolLoading: on-demand` 本身有效，但：

- 本机原生 MCP 行没有开启它（默认 `eager`）。
- 即使开启，原生机制也是“每服务器一个 `load_tools` + 系统提示中列出该服务器全部工具摘要”，工具加载后保留到 Agent 销毁，且没有全局搜索、预算上限、显式卸载或按轮回收。
- 参考项目 `leaforbook/dsh-mcp-lazy@0.5.1` 的自动管理路径在当前 DSH 上因 `ctx.tools.schemas()` 被移除而直接退出。

## 特性与参考项目对比

| 维度 | 参考项目自动管理（0.5.1） | 本插件 |
|---|---|---|
| 当前 DSH 目录 API | 要求已移除的 `tools.schemas()`，0.3.0-rc.2 不接管 | 使用现行 `tools.getAll()` / `restrict()`，实测运行 |
| 路由输入 | 只接受非空 `query`；零分或并列不选 | `search` 支持关键词/服务器/完整工具名；空查询列服务器；Top-K 与总数 |
| 加载粒度 | 一次只能选一个服务器，整台暴露 | 可按单个/多个工具、整台服务器、跨服务器批量加载；支持完整名或 `server + 短名` |
| 可见性保留 | 每 Agent 只保留一个 `selectedServer`；加载另一台会顶掉前一台 | 每 Agent 独立Map，可同时暴露多个服务器的不同工具子集 |
| 释放策略 | 只有轮末全隐藏（自动管理） | `retention: turn|sticky`，可按次覆盖；显式 `unload` 与 `status` |
| 预算 | 无 | `maxExposedTools` 原子上限，超限不部分加载 |
| 常驻例外 | 无自动项白名单 | `alwaysVisible` 可按服务器名或完整工具名豁免 |
| 原生 `on-demand` | 视为普通工具，可能试图接管其 loader | 按原生 loader 的 `guidance.section` 元数据识别真实 server 并整段放行，避免冲突与误判 |
| 失败处理 | 当轮 fail-open、断线保活等 | 限制设置失败 fail-open 并节流日志；目录签名变化自动重试；不放宽执行权限 |
| 已存在 Agent | 只监听新建 Agent，安装前 Agent 不接管 | 安装时用 `agents.list()` 补齐现有 Agent，并监听新建/销毁 |
| 常驻提示成本 | 一个路由 schema | 一个路由 schema，无系统提示目录 |
| 连接层懒启动/保温 | 显式 server 模式支持 | 未提供；连接、超时、重试、输出校验完全复用原生 `dsh-mcp-client` |

**设计取舍**：不重写 MCP 执行器。第三方 MCP 的工具仍由原生客户端注册和执行，图片/附件投影、输出 schema 校验、撤销、重连与会话审计保持原样。期望“平时不启动 MCP 进程”的用户不在本插件自动模式覆盖范围；需要该能力可继续使用原生/参考项目的显式连接模式。

## 安装

发布到 npm 后：

```powershell
dsh plugin --profile desktop add dsh-mcp-lazy-plus
```

直接从 GitHub fork 安装：

```powershell
dsh plugin --profile desktop add github:Lo4us/dsh-mcp-lazy
```

本地开发目录：`C:\Daily\dsh-mcp-lazy-plus`，没有外部运行时依赖：

```powershell
dsh plugin --profile desktop add file:C:/Daily/dsh-mcp-lazy-plus
```

在 DSH Desktop 中也可通过 Plugins → Add plugin 安装。安装/启用会影响整个 `desktop` profile 和后续所有会话。

安装后的 bundle 默认行：

```yaml
- insert:
    - id: mcp-lazy-plus
      name: dsh-mcp-lazy-plus
      config:
        retention: turn
        maxExposedTools: 64
        searchLimit: 8
        alwaysVisible: []
```

安装后新建会话生效。禁用可在 profile overlay 写 `- id: mcp-lazy-plus\n  disabled: true`，隐藏的工具会立即由插件 disposer 恢复。

## 使用

模型自动使用 `mcp_lazy`，用户无需配置 MCP 地址或密钥：

```json
{"action":"search","query":"截图"}
```
```json
{"action":"load","tools":["mcp__windows-mcp__Screenshot"]}
```
```json
{"action":"unload","tools":["mcp__windows-mcp__Screenshot"]}
```
```json
{"action":"status"}
```

- `search` 只返回候选和截断描述，不加载、不改变可见性。
- `load` 在**下一步**生效；同一助手消息里并行调用刚加载的工具不在该步声明中，会失败。先等 `mcp_lazy` 返回，再调用目标工具。
- 默认 `turn`：本轮结束的 `agent/turn-stopping` 清除本轮临时暴露；若回合因错误/中止跳过该事件，还会在持久 `session/event` 的 `turn/end`（以及下一轮 `turn/start`）兜底清理。下一轮重新路由，已用真实 headless 两轮验证。`sticky` 保留至 `unload` 或当前存活 Agent 销毁，**不跨 Host 重启/冷启动 resume 持久化**（重新加载后回到隐藏态，由模型再加载；这是内存态，有意不把插件私有状态写进会话日志）。`load` 可带 `retention` 覆盖单次；`status` 可看每个工具的当前模式。
- `maxExposedTools` 统计当前 Agent 真实可见托管工具总数，不是调用次数；加载部分已可见工具不重复计数。
- `alwaysVisible` 示例：`["windows-mcp", "mcp__fastsh__run"]`。整台服务器或指定工具不参与隐藏。
- 当某台服务器由原生 `toolLoading: on-demand` 管理时，它会出现 `mcp__<server>__load_tools`，并带有原生 guidance 标识 `mcp:<server>:tools`；本插件依据这个元数据识别并跳过该服务器的所有工具，`status` 标记 `nativeOnDemand`，也支持 `serverName` 本身含 `__` 的合法名字。原生加载后的工具注册在 Agent 自有层，`tools.restrict()` 无法隐藏它们，因此跳过是正确边界。普通 eager server 即使真的提供名为 `load_tools` 的原始工具（无原生 guidance），仍会被正常托管。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `retention` | `turn` | `turn` 轮末隐藏；`sticky` 到当前存活 Agent 销毁或显式卸载（不跨 Host 重启） |
| `maxExposedTools` | `64` | 每 Agent 同时可见的托管 MCP 工具上限，正整数 |
| `searchLimit` | `8` | 搜索结果默认条数，1–50 |
| `alwaysVisible` | `[]` | 永不由本插件隐藏的服务器名或完整工具名数组 |

`Config` 由插件入口显式校验；拼错字段或非法值会直接报错，不静默降级。未传配置时使用默认值。

## 验证

```powershell
npm test
npm run compat:check
npm run smoke
```

- 单元测试使用真实 ESM 入口与一个遵守当前 `getAll/restrict` 语义的轻量测试替身（21 项），覆盖按 Agent 隔离、轮末与异常回合释放、sticky 保留、上限原子拒绝、目录变更、原生 guidance 准入与共存、瞬时失败重试、非法参数拒绝与卸载清理。
- `npm run compat:check` 只读检查已安装 DSH 的版本与关键源码契约。普通 Node 直接解析 `app.asar` 头部与条目读取已安装源码，不需要启动 Electron，也不依赖管理员终端权限。
- `npm run smoke` 把本包打成 tarball、安装到临时 `DSH_HOME` 的隔离 profile，使用真实 Desktop 同版 CLI + 本地 mock MCP/模型，自动验证 **eager 对照 → 初始隐藏 → 搜索不泄露 → 加载后下一步可调用 → 真实 echo 成功 → 下一轮重新隐藏**，并另起隔离 profile 验证 **`serverName` 含 `__` 的原生 on-demand loader 共存**。不访问外部模型、不改主 profile；默认清理临时目录，`-- --keep` 保留原始请求日志。
- 最近一次实测数字和边界见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。

## 发布与双端同步

GitHub fork 为 [Lo4us/dsh-mcp-lazy](https://github.com/Lo4us/dsh-mcp-lazy)，最新 Release 附件是同一份可安装 tarball；目标 npm 包名为 `dsh-mcp-lazy-plus`。当前本机已登录 npm，但发布账号要求写操作 2FA，npm 发布待在交互终端运行 `npm run release` 并输入一次验证器 OTP；当前可直接用上面的 GitHub 或 tarball 方式安装。完成 OTP 后每次更新先在旧版 Desktop 上完成适配和全部门禁，再运行 `npm run release` 同步推送 GitHub `main`、创建 `v<version>` tag 与 GitHub Release，并发布同一份 tarball 到 npm；脚本最后会核对两端版本。完整步骤和回滚方式见 [docs/RELEASING.md](docs/RELEASING.md)。升级 Desktop 前的前置适配见 [docs/UPGRADE-ADAPTATION.md](docs/UPGRADE-ADAPTATION.md)。

## 目录

- [index.js](index.js)：Cordis 函数插件、可见性状态机与 `mcp_lazy` 四个 action。
- [lib/core.js](lib/core.js)：纯逻辑——目录分组、原生准入、搜索打分、加载目标解析。
- [docs/UPGRADE-ADAPTATION.md](docs/UPGRADE-ADAPTATION.md)：升级前适配的检查点、门禁流程、回滚。
- [docs/VERIFICATION.md](docs/VERIFICATION.md)：本机证据与限制。
- [docs/DETAIL.md](docs/DETAIL.md)：Plugins 页显示的功能说明。
- [docs/RELEASING.md](docs/RELEASING.md)：GitHub 与 npm 双端同步发布、校验和回滚。
