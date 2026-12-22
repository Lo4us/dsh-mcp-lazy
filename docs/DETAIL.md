# MCP 按需加载（dsh-mcp-lazy-plus）

为 DeepSeek Harness Desktop 减少常驻 MCP 工具 schema 占用。

- 自动发现当前可见的、以 `mcp__<server>__<tool>` 命名的 MCP 工具。
- 只向模型保留一个 `mcp_lazy` 路由；模型用 `search` 查目录，用 `load` 按需加载，用 `unload` 收起，用 `status` 检查状态。
- 默认在当前轮结束自动收起；可配置 `sticky` 保留到当前存活 Agent 销毁，或配置 `alwaysVisible` 豁免特定服务器/工具。
- 每 Agent 独立可见性，按工具子集加载，`maxExposedTools` 防止一次加载过多。
- 根据原生 loader 的 guidance 元数据识别已有 `mcp__<server>__load_tools` 的服务器并整台跳过，不与 `toolLoading: on-demand` 冲突，也支持 serverName 含 `__`。
- 不接管连接与执行；MCP 仍由 `dsh-mcp-client` 连接，输出校验、附件投影、撤销与重连保持原生行为。

已在本机 DSH Desktop 0.3.0-rc.2 验证；详细的操作说明、配置与限制见项目 README。
