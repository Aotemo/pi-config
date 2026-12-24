# Pi Remote Bridge

## Pi 内图片预览与编辑

已合并 `pi-clipboard-images`，安装仓库配置包后，Windows、macOS 和 Linux 桌面无需配对。使用 Pi 原生图片粘贴，在输入框中显示 `[图片1]` 等标签，提交时还原为真实路径。粘贴后在输入框上方自动显示一排缩略图（含编号最多 8 行），不接管键盘。支持 Kitty 或 Sixel 时使用像素预览，无法安全定位或不支持图形协议时回退至真彩色字符。全屏模式下点击缩略图或编号可在原位放大，为输入框等内容预留 8 行。展开预览优先按原图像素显示，空间不足才等比例缩小；按整格预留的位置不会拉伸图片。像素模式下编号旁会在空间足够时显示输出尺寸，再点一次收起；多图可点击 `< >` 翻页。普通模式可按 `Alt+J` 依次放大各图、恢复缩略图，快捷键由 `PI_CLIPBOARD_CYCLE_SHORTCUT` 配置。清空或发送草稿后缩略图自动消失。其他插件占用编辑器时可能显示完整路径。

仅点击「编辑」或按 `Alt+I`（`PI_CLIPBOARD_IMAGES_SHORTCUT`）才会打开全屏编辑器。支持 Kitty Graphics 或 Sixel 的终端优先显示像素图层，像素图层沿用终端背景，无法绘制时回退到真彩色字符，无需额外端口。Kitty 缩放和平移复用已上传的图像，Sixel 重新编码可见区域；绘制、裁剪按原图像素操作。拖动标注或用键盘定位时临时显示字符网格，便于对齐光标。支持静态 PNG、JPEG、WebP，最多 32 MiB、1200 万像素、单边 16384 像素。解码失败或动画图改用外部查看器。

| 操作 | 默认快捷键 |
| --- | --- |
| 上一张 / 下一张 | `[` / `]`，或适应窗口且处于平移模式时按左右键 |
| 缩放 / 适应 | 滚轮、`+` / `-`、`0` |
| 平移 | `m`，拖动或放大后用方向键 |
| 画笔 / 箭头 / 矩形 / 裁剪 | `p` / `a` / `r` / `c`，拖动，或方向键移动、回车确定起点与终点 |
| 切换颜色 / 撤销 | `v` / `u` |
| 保存 PNG 副本并替换草稿引用 | `s` 或 `Ctrl+S`，不覆盖原文件 |
| Kitty 或 Sixel / ANSI 切换 | `k`（`PI_IMAGE_KEY_KITTY`） |
| 外部打开 / 退出 | `o` / `Esc`，未保存修改需确认放弃 |

也可点击顶部工具。`PI_IMAGE_KEY_<动作名>` 可覆盖快捷键，如 `PI_IMAGE_KEY_SAVE='ctrl+s s'`。编辑依赖仓库锁定的 `@silvia-odwyer/photon-node`，更新后请同步依赖。

### Windows Terminal / Ghostty / Kitty → SSH → tmux

在远程 tmux 中用 `tmux show -gwv allow-passthrough` 检查，若关闭且信任会话内运行的程序，可在 `~/.tmux.conf` 添加 `set -g allow-passthrough on`，并执行 `tmux set -g allow-passthrough on`。插件不修改 tmux 全局选项。不要为此全局强制 Pi 的图片协议：编辑器独立处理转义和分包，其他对话内容仍走 Pi 自身的渲染逻辑。

默认检测外层终端名称 `xterm-ghostty` / `xterm-kitty` 和 tmux 的 `client_termfeatures` 中的 `sixel`，按分屏坐标、状态栏位置裁剪图层。同一 tmux 会话连接多个客户端时，只有所有客户端都显示同一窗口，且终端类型、功能列表、行列数和字符格像素尺寸一致时才启用像素预览。条件不满足、窗口大于客户端、处于复制模式或无法确定位置时使用 ANSI。工具栏 `[Kitty]` 或 `[Sixel]` 表示已选择该协议，不代表终端已确认显示。按 `k` 切换 ANSI。`PI_BRIDGE_KITTY` 和 `PI_BRIDGE_SIXEL` 设为 `0` 禁用、`1` 强制选择对应协议，仍需满足透传和定位条件。`PI_IMAGE_PROTOCOL=none` 优先禁用。

Sixel 用于缩略图、展开预览及编辑器，预览量化至 256 色，不改变保存的 PNG。超过渲染预算时回退到 ANSI。tmux 使用客户端报告的字符格像素尺寸；如果图像过小或越界，可在当前窗格用 `tmux set-option -p @pi-bridge-sixel-cell 9x17` 指定实测字符格宽高（示例值），用 `tmux set-option -pu @pi-bridge-sixel-cell` 恢复自动检测。启动时指定的 `PI_BRIDGE_SIXEL_CELL=9x18 pi` 优先。如果终端还会对 Sixel 重采样，可另用 `tmux set-option -p @pi-bridge-sixel-grid 10x20` 指定缩略图和编辑器每个字符格对应的 Sixel 输入像素数（示例值），不改变布局，展开预览不使用该补偿。用 `tmux set-option -pu @pi-bridge-sixel-grid` 取消该补偿。没有 tmux 时可自动识别本地 `WT_SESSION` 或查询终端 DA1 是否包含 Sixel 属性；直连 SSH 无法自动识别时仍可用 `PI_BRIDGE_SIXEL=1 pi` 强制启用。

### 外部查看器与回退

- Windows：独立预览窗口，保留画图编辑和切回刷新。默认粘贴键为 `Alt+V` 或 `Ctrl+V`。
- macOS：`open` 打开默认图片查看器。Linux 图形桌面：`xdg-open`。仅识别 Pi 生成的 `pi-clipboard-<UUID>` 图片，不转换任意本地文件路径。
- 远程 Linux：选择外部打开时，通过当前 SSH 连接的反向隧道在 Windows 的 Pi Preview 或 Mac「预览」打开刚才粘贴的图片。旧版服务、缓存失效或打开失败时改为提供浏览器链接（需要 18943）。`/preview` 仍然只生成链接。不要把 `/tmp` 加入素材目录。

## 可选安装：Windows → SSH → Linux（支持 tmux）

Linux 端按下方 Mac 说明第 1 步安装一次。Windows 10/11 需要 OpenSSH 客户端、Windows PowerShell 5.1 和 .NET Framework 4.8，不需要管理员权限。先确认 `ssh dev` 能登录目标账号。以下 `dev` 是示例别名。

### SSH 配置（Windows 和 Mac 通用）

编辑 Windows 的 `$HOME\.ssh\config` 或 Mac 的 `~/.ssh/config`。在原有 `Host dev` 内替换旧的剪贴板转发，保留主机、账号、密钥等配置。先配置再配对。不要叠加旧的 `RemoteForward`。

```sshconfig
Host dev
    HostName 服务器地址
    User dev
    RemoteForward 127.0.0.1:0 127.0.0.1:18944
    ServerAliveInterval 30
    ServerAliveCountMax 3
    # 可选：浏览器预览，同一电脑仅需一个连接提供此转发
    LocalForward 127.0.0.1:18943 127.0.0.1:18943
```

- `ssh dev` 时服务器自动分配空闲端口（左侧 `0`），断开时释放。右侧 `18944` 是桌面服务，不变。不要另开 `ssh -NT` 或复用其他连接的 ControlMaster；启用了连接复用时给这个 Host 设置 `ControlPath none`。
- 单设备无需 `SetEnv`。配对和连接时均默认使用 `default`，对应现有 `~/.config/pi-clipboard/token`，已配对的这台电脑直接重连即可。其他电脑使用独立名称，如 `SetEnv LC_PI_BRIDGE=mac`，用新版安装脚本重新配对，令牌保存为 `token.mac`。设备名限 1–48 位字母、数字、下划线或短横线。同名配对会替换原令牌。只有多设备命名时才需要 sshd 接受 `LC_PI_BRIDGE`（`AcceptEnv LC_*` 已包含），配对前用 `ssh dev 'printenv LC_PI_BRIDGE'` 确认名称，避免覆盖默认令牌。
- 保持 `GatewayPorts no`。Linux 依赖 systemd 独立会话、cgroup v2、`ss -lntpe` 的 cgroup 信息及 `/proc`。每个会话只允许一个候选 IPv4 回环反向转发；无法唯一识别时不会尝试其他端口。tmux 使用当前窗口最近活动的可写客户端；同秒并列时请稍后重试。多人同时操作同一窗口无法保证按键归属，建议分开会话。
- 重连后执行 `/reload` 和 `/bridge status`，或运行 `~/.local/bin/pi_bridge.py --status`，查看设备、端口和配对文件状态，不访问剪贴板。旧 SSH 连接不会自动获得转发，请从新连接重新附加 tmux。仅在明确使用独立旧隧道时，运行 `PI_BRIDGE_FIXED=1 pi` 强制使用远端 18944，跳过会话端口识别。

### Windows 安装、配对和使用

从仓库根目录在 Windows PowerShell 运行（或把整个 `windows` 目录复制到本机，在该目录执行 `powershell.exe -NoProfile -File .\install.ps1 dev -AutoStart`）：

```powershell
cd extensions\pi-remote-bridge\windows
powershell.exe -NoProfile -File .\install.ps1 dev -AutoStart
ssh dev
```

- 输入 `YES` 才会替换远端令牌。此 Windows 服务仅配对一个 SSH 账号，Linux 端按设备名保存令牌。密钥通过 SSH 标准输入传输，Windows 端使用当前用户的 DPAPI 保护。
- 安装后检查托盘的 Pi Clipboard。`-AutoStart` 可选，仅让剪贴板服务随用户登录启动，不自动连接 SSH。正常登录后在 Pi 中执行 `/reload`。
- 浏览器打开 `http://127.0.0.1:18943/` 验证预览。用 `Win+Shift+S` 截图，在远程 Pi 按 `Ctrl+V`，确认 Windows 授权后应出现图片编号。如果出现 Windows 文件路径，终端可能截获了按键。在 Windows Terminal「设置 → 操作」中取消 `Ctrl+V` 的粘贴绑定，保留 `Ctrl+Shift+V` 粘贴文本；也可在 Linux 的 `~/.pi/agent/keybindings.json` 为 `app.clipboard.pasteImage` 增加 `alt+v`，执行 `/reload`。也可在远程 shell 执行 `~/.local/bin/pi-fetch-image` 排除终端按键问题（会请求并保存一张截图）。
- Linux 助手收到剪贴板无图片的响应时，会等待 350 毫秒后向同一端点重试一次。拒绝授权时不重试。
- 仅传输剪贴板位图，转为 PNG，最大 32 MiB。授权固定 60 分钟，期间即使不按快捷键，配对服务器也能主动读取当前图片或打开已发送图片。授权弹窗 30 秒未确认则拒绝。外部预览仅显示最近发送的图片（内存缓存最多 16 张、64 MiB），不接收远端路径或图片内容。
- 右键托盘退出即可撤销授权。重新启动：`& "$env:LOCALAPPDATA\PiClipboard\PiClipboard.exe"`。退出后用 `powershell.exe -NoProfile -File .\install.ps1 -Update` 更新程序并保留配对。卸载时先退出，删除 `HKCU:\Software\Microsoft\Windows\CurrentVersion\Run` 下的 `PiClipboard` 值（若有）和 `%LOCALAPPDATA%\PiClipboard` 目录。

## 可选安装：Mac → SSH → Linux（支持 tmux）

1. Linux 端先按[仓库说明](../../README.md)安装 Pi 配置包。需要 Python 3.10+、systemd 用户服务、空闲的服务端口 18943 和 SSH 转发权限。若已手动安装 `remote-paste.ts`、`media-preview.ts`，在 `pi config` 停用旧副本，避免重复加载。以普通用户在仓库根目录运行：

   ```bash
   bash extensions/pi-remote-bridge/linux/install.sh
   ```

2. 多设备时按上方 SSH 配置设置独立设备名。Mac 端需要 Xcode Command Line Tools。在 Mac 上克隆同一仓库，进入仓库根目录执行（`dev` 为 SSH 别名）：

   ```bash
   bash extensions/pi-remote-bridge/macos/install.sh dev
   ```

   安装脚本会编译 Swift 服务、注册登录自启并经 SSH 配对。重新配对只更换该设备名对应的密钥。已有配对时用 `bash extensions/pi-remote-bridge/macos/install.sh --update` 升级，不更换密钥。升级后重新粘贴图片。

3. 执行 `ssh dev` 登录，在远程 Pi 执行 `/reload` 和 `/bridge status`。

## 使用与隐私

- Mac 截图到剪贴板，在远程 Pi 按图片粘贴快捷键（默认 `Ctrl+V`），路径会插入输入框，不自动提交。支持 PNG/TIFF 转 PNG，最大 32 MiB。临时目录 `/tmp/pi-clipboard-<UID>/` 权限 0700，定时器每小时检查超过一天的临时文件。
- 首次发送按服务器确认。授权固定 60 分钟，不随粘贴延长；服务重启清空授权。授权期间，持有该配对密钥且能访问隧道的进程无需按键即可请求当前剪贴板图片。仅配对可信主机。停止隧道可立即断开访问。不提供文本读取接口。
- Mac 服务仅为当前配对和本次授权提供已发送图片的原生预览。服务进程在内存中保留最近 16 张、合计最多 64 MiB，授权过期后不能再打开，重启清空。Linux 只发送经过认证的预览请求，不发送文件路径或图片内容。授权期间服务器也能主动打开已发送的图片；在 Mac 上预览时会创建私有临时副本，服务持续运行时一小时后清理。
- `/preview ~/Videos/demo.mp4` 生成浏览器链接，也会自动识别回复中的本地素材路径。支持 MP4、WebM、PNG、JPEG、GIF、WebP、PDF。`~/.config/pi-preview/roots.txt` 每行一个允许目录，默认 `~/Videos`、`~/Pictures`。链接持有者可在能访问服务的环境中读取文件，最长 24 小时，服务重启即失效。不要分享链接。重新加载 Pi 后可用 `/preview` 重新生成。

## 其他应用的链接

预览隧道只处理 18943，不自动代理其他应用。例如 `http://127.0.0.1:8080/api/...` 需要在 SSH 登录命令中额外添加 `-L 127.0.0.1:8080:127.0.0.1:8080`，然后在浏览器登录原应用。应用的访问控制仍然生效。

## 端口冲突

若 Mac 提示 `bind [127.0.0.1]:18943: Address already in use`，执行 `lsof -nP -iTCP:18943 -sTCP:LISTEN` 查占用者。先用 `ssh -o ClearAllForwardings=yes dev` 登录，不要直接结束未知进程。若占用者是连接同一台服务器的 SSH，可继续复用现有隧道。浏览器打开 `http://127.0.0.1:18943/` 可查看预览服务是否响应。动态端口仅用于剪贴板，不改变浏览器预览地址。

## 停用

关闭隧道。Linux 删除 `~/.config/pi-remote-bridge/enabled` 后在 Pi 执行 `/reload`，运行 `systemctl --user disable --now pi-preview.service pi-clipboard-clean.timer` 停止服务和清理计时器。Mac 运行 `launchctl bootout gui/$(id -u)/local.pi.clipboard` 并移走 `~/Library/LaunchAgents/local.pi.clipboard.plist` 以取消自启。配对文件位于 Linux `~/.config/pi-clipboard/token*` 和 Mac `~/Library/Application Support/PiClipboard/peers/`，不要提交至仓库。
