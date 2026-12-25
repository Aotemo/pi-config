# Pi 配置同步

基于 Pi 1.7.0 的插件和 skills 快照。

## 新设备

在 macOS 或 Linux 上先安装 [Pi](https://pi.dev/)（本快照使用 1.7.0）和 Node.js 22.19+（含 npm），检查源码后执行：

```bash
git clone https://github.com/Aotemo/pi-config.git ~/.config/pi-config
cd ~/.config/pi-config
bash install.sh
```

脚本会从锁文件安装依赖，编译右栏和文件树，用 `pi install` 注册本地包和 Antigravity Bridge，并补齐缺失的 agent 模板链接、皮肤配置和 Qwen Token Plan 模型配置。它不会覆盖现有的同名模板、皮肤配置或同 ID 模型配置。默认配置目录为 `~/.pi/agent`；也可通过绝对路径形式的 `PI_CODING_AGENT_DIR` 指定。

重启 Pi 或执行 `/reload`。登录凭据不随仓库迁移；在新设备用 `/login` 登录模型供应商。Antigravity Bridge 另需 Antigravity/agy，按 [上游说明](https://www.npmjs.com/package/@estebanforge/pi-antigravity-bridge/v/1.19.1) 设置。

如果设备已有同名插件，先在 `pi config` 中停用旧副本，避免重复加载。Paseo 自己安装的 skills 也无需重复启用。

## 更新

```bash
cd ~/.config/pi-config
git pull --ff-only
bash install.sh
```

保留克隆目录，Pi 从中加载本地资源。这不是自动备份；要把本地改动同步到其他设备，先更新本仓库并推送，再在其他设备拉取。

## 内容

- `extensions/`：`pi-right-pane`、`pi-diff`、`pi-tree-files`、`subagent`、`pi-subagent-viewer` 和 `pi-skins`；`install.sh` 另从 npm 装入 `@estebanforge/pi-antigravity-bridge@1.19.1`。
- [`pi-remote-bridge`](extensions/pi-remote-bridge/README.md) 已合并 `pi-clipboard-images`。Windows、macOS 和 Linux 桌面可用图片编号、`Alt+I` 和全屏点击预览。可选 Windows 或 Mac → Linux SSH 桥接需要单独安装两端服务，按服务器授权 60 分钟。
- `skills/`：`grilling`、`grill-with-docs` 及 6 个 Paseo skills；`skin-designer` 随 `pi-skins` 一起加载。
- `agents/`：`subagent` 使用的 `scout`、`planner`、`worker`、`reviewer`。
- `config/pi-skins.json`：自定义 `dracula-cool` 皮肤。现有设备可以自行合并所需配置。
- `config/qwen-token-plan-individual-cn.json`：Qwen Token Plan Individual CN 的 `deepseek-v4.1-flash-1214` 模型定义和价格（输入 0.3、输出 1.2、缓存读取 0.006 每百万 token）。`install.sh` 会把缺失的模型条目合并进 `models.json`，不覆盖已有模型。凭据不随仓库迁移，在新设备用 `/login qwen-token-plan-individual-cn` 登录，或设置 `QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY`。

`grill-with-docs` 是仅手动调用的 skill；它还引用未安装的 [domain-modeling](https://github.com/mattpocock/skills/tree/main/skills/engineering/domain-modeling)。Paseo skills 需要另行安装 [Paseo](https://paseo.sh/) 并连接相应工具。

仓库不包含笔记、凭据、个人 MCP 配置、其他模型供应商配置、设备 ID、会话、缓存、构建产物或 `node_modules`。

## 第三方来源

- `subagent` 和 agent 模板源于 [Pi 的 subagent 示例](https://github.com/earendil-works/pi/tree/v1.7.0/packages/coding-agent/examples/extensions/subagent)并做了本地修改，见 [MIT 许可证](licenses/pi-MIT.txt)。
- Paseo skills 来自 [Paseo v0.18.1](https://github.com/getpaseo/paseo/tree/v0.18.1/skills)，见 [Apache 2.0 许可证](licenses/paseo-Apache-2.0.txt)。
- `grilling`（本地修改版）和 `grill-with-docs` 来自 [mattpocock/skills](https://github.com/mattpocock/skills)，见 [MIT 许可证](licenses/mattpocock-skills-MIT.txt)。
- `pi-skins` 的 [许可证](extensions/pi-skins/LICENSE)和[第三方声明](extensions/pi-skins/THIRD_PARTY_NOTICES.md)保留在其目录内。
