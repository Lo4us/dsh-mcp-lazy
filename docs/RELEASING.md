# GitHub 与 npm 双端同步发布

## 发布坐标

- GitHub fork：https://github.com/Lo4us/dsh-mcp-lazy （原仓库 `leaforbook/dsh-mcp-lazy`，fork 关系保留）
- npm：https://www.npmjs.com/package/dsh-mcp-lazy-plus
- 版本标签：`v<package.json version>`，例如 `v0.1.0`
- 安装：
  - npm：`dsh plugin --profile desktop add dsh-mcp-lazy-plus`
  - GitHub：`dsh plugin --profile desktop add github:Lo4us/dsh-mcp-lazy`
  - 本机源码：`dsh plugin --profile desktop add file:C:/Daily/dsh-mcp-lazy-plus`

GitHub fork 的 `main`、`v<version>` tag 与 Release 附件、npm 同版本 tarball 三者必须来自同一工作树与同一份打包字节。

## 当前状态（2026-12-23）

- GitHub：fork 已建立；`main` 已推送，`v0.1.0`、`v0.1.1`、`v0.1.2`、`v0.1.3` tag 与对应 GitHub Release 附件已发布。
- npm：`dsh-mcp-lazy-plus@0.1.0` 至 `0.1.3` 已发布，`latest=0.1.3`。发布使用账号所有者提供的具备 bypass 2FA 权限的 granular access token，只放在一次性进程环境与临时 npm 配置中，没有写入仓库或持久配置；也可用交互 OTP。
- 首次发布 `0.1.0` 时 CLI 已返回成功，但 registry 先只显示 `0.0.0-stage` 占位版本，约 4 分钟后 `0.1.0` 才可见。旧脚本只轮询 30 秒，误报验证失败。`0.1.1` 延长到 15 分钟但 npm 12 的 `npm view --json` 返回扁平键 `dist.integrity`，旧代码读嵌套 `dist.integrity` 导致一直等不到结果；`0.1.2` 修复了扁平字段读取，但又因 npm 12 把 `dist-tags` 也包在单元素数组里而在最后的 dist-tag 核对报错；`0.1.3` 对 `dist-tags` 同样做数组归一化，最终自动核对 registry integrity、dist-tag、GitHub 附件摘要与远端 main 并输出 `SYNC_OK`。
- 本机主 profile 已安装并启用插件；备份位于 `C:\Daily\dsh-mcp-lazy-plus-lab\profile-backup-20261222-235031`。

## 一次性登录

```powershell
gh auth status                 # 当前已登录 Lo4us；推送含 .github/workflows 的提交需 repo + workflow 权限
npm login --auth-type=web      # 当前机器未登录 npm；首次发布前由账号所有者完成浏览器登录/2FA
npm whoami                     # 必须输出 npm 账号名
```

不要把 npm token 写入仓库、脚本、聊天或命令行历史。发布只使用本机 npm 登录态，或账号所有者临时设置的 granular token。

## Windows 终端权限

`npm run compat:check` 用纯 Node 读取 `app.asar`，普通终端可运行。`npm run smoke` / `npm run release` 还必须启动真实的 DSH Desktop 可执行文件；若 DSH 以管理员身份运行，从普通（medium integrity）终端启动同一个 exe 会得到 `EACCES`。因此请在“以管理员身份运行”的 Windows PowerShell 中执行发布命令，并保留交互窗口以输入 npm OTP。`release` / `release:check` 在 Windows 上会先用 `whoami /groups` 检查令牌，若不在高完整性/系统上下文则在任何门禁与远端写入前直接给出该提示；`compat:check` 不要求提权。不要用跳过 smoke 的方式绕过这个环境限制；也不要把 OTP 写入脚本或聊天。

## 每次更新与发布（固定顺序）

1. 先过 DSH 升级适配门禁：见 `docs/UPGRADE-ADAPTATION.md`。修改运行代码、测试和 `engines.dsh`；更新 `docs/VERIFICATION.md` 和 `README.md` 的支持范围。
2. 手工确定并同时更新版本号：`package.json.version`、`docs/releases/v<version>.md`（必要时 CHANGELOG）。脚本不会自动决定或提升版本号。
3. 本地验证（`npm run release` 会自动重跑）：

   ```powershell
   npm test
   npm run compat:check
   npm run smoke
   npm run release:check
   ```

4. 提交代码到本地 `main`，工作树必须干净：

   ```powershell
   git add -A
   git status --short
   git commit -m "release: v0.2.0"
   ```

5. 一条命令同步：

   ```powershell
   npm run release
   ```

`scripts/release.mjs` 的行为：

- 前置：必须位于 `main`、无未提交的 tracked 改动、`origin/main` 是当前 HEAD 的祖先、`npm whoami` 成功、同版本 tag 不存在或指向同一提交。npm 未登录时在**任何远端写入前**退出。`git fetch`、推送与远端 main 回读遇连接超时/重置等瞬时网络错误自动重试最多 3 次（间隔 2s、4s）；非网络错误立即失败并保留原始 stderr。
- 门禁：`npm test` → `npm run compat:check` → `npm run smoke`（Windows Desktop；真实打包产物 + 隔离 `DSH_HOME`，需要在能启动 Desktop exe 的管理员终端运行）。失败则不发任何远端。
- 打包：在可丢弃目录 `.release/` 重新 `npm pack`，检查不含 `node_modules`、`.env`、临时目录；记录 tarball SHA256 与 npm integrity。
- 版本保护：若 npm 同版本已存在，只有 integrity 与本次 tarball 一致才跳过；不一致立即失败，要求发布新版本。所有 `npm view --json` 结果按 npm 12 实际形状归一化（数组包装、点号扁平键）。稳定版发布前查询 `dist-tags.latest`，拒绝把 latest 退回旧 semver；带 `-` 的预发布版只走 `next` 且 GitHub Release 标记 prerelease。
- GitHub：必要时创建 annotated tag，`git push --atomic origin HEAD:refs/heads/main refs/tags/v<version>`；用 `gh release create` 创建对应 Release 并上传同一 tarball 附件。已有同状态 Release 时只补缺的附件，可安全重试。
- npm：`npm publish .release/<tarball> --access public --tag <latest|next> --ignore-scripts`。遇到 2FA 要求时在交互终端隐藏输入 OTP，并通过子进程环境变量 `npm_config_otp` 仅传给本次 publish；不写配置、不打印 OTP、不重新打包，确保字节与 GitHub 附件一致。
- registry 回读：新版本发布后可能短暂不可见（首次发布看到 `0.0.0-stage` 占位），最多等待 15 分钟；每 10 次轮询打印一次剩余时间。超时会保留 tarball 并提示稍后重跑继续核对，不覆盖已发布版本。
- 回读验证：查询 npm 同版本 version/dist.integrity/dist-tags/tarball（兼容 npm 12 返回的扁平点号键与嵌套对象）、GitHub Release 附件 digest 与远端 main commit；全部匹配后写 `.release/release-manifest.json`（含 commit、URLs、SHA256、integrity）。最终输出 `SYNC_OK`。
- 半途失败：脚本可重试。Git 已推/Release 已建而 npm 仍在校验，不会重复上传；同版本字节匹配则跳过 npm publish，继续核对两端；若 npm 返回已暂存该版本，则只等待验证完成。若 npm 已有同版本不同字节，不覆盖，提升版本重发。

## 本机安装与更新

本次安装由 `plugin_manager install_bundle` 完成，profile manifest 指向 `file:C:/Daily/dsh-mcp-lazy-plus`（本地源码链接）。源码更新后：

```powershell
# 改完并验证后，让当前 profile 重新加载同一条已安装插件行
```

通过 `plugin_manager set_plugin` 或插件管理页重新启用 `dsh-mcp-lazy-plus`；它应返回 `application: applied`。本地运行文件与发版 tarball 来自同一工作树。npm/GitHub 用户则订阅已发布版本；升级宿主前先按适配流程发布兼容版本，再更新 Desktop。

## 回滚

- 未推送/未发布前失败：删除本地 `.release/` 与本地 tag 后修正重试。
- GitHub：`gh release delete v<version> --repo Lo4us/dsh-mcp-lazy --yes`，删除错误 tag 并 revert 到上一提交；若只是草稿 Release 可直接删除。
- npm：优先 `npm deprecate dsh-mcp-lazy-plus@<bad-version> "原因"` 并发布修复版本；不要覆盖已发布版本。确需撤下时在 npm 账号网页或 `npm unpublish` 按 registry 规则操作，并同步删除/标注 GitHub Release，保持两端一致。
- 本机插件：在 profile overlay 将 `mcp-lazy-plus` 设为 `disabled: true`，或恢复本次备份 `C:\Daily\dsh-mcp-lazy-plus-lab\profile-backup-20261222-235031` 的对应文件；禁用它后原生 MCP 工具立即恢复可见。
