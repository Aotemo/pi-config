# Pi Remote Bridge

## Pi 内图片预览与编辑

已合并 `pi-clipboard-images`，安装仓库配置包后，Windows、macOS 和 Linux 桌面无需配对。使用 Pi 原生图片粘贴，在输入框中显示 `[图片1]` 等标签，提交时还原为真实路径。粘贴后在输入框上方自动显示一排缩略图（含编号最多 8 行），不接管键盘。Kitty 可用时按像素缩放 PNG，无法安全定位或不支持图形协议时回退至真彩色字符。全屏模式下点击缩略图或编号可在原位放大，最大 96 列、22 行图像，含编号不超过终端高度的一半，再点一次收起；多图可点击 `< >` 翻页。普通模式可按 `Alt+J` 依次放大各图、恢复缩略图，快捷键由 `PI_CLIPBOARD_CYCLE_SHORTCUT` 配置。清空或发送草稿后缩略图自动消失。其他插件占用编辑器时可能显示完整路径。

仅点击「编辑」或按 `Alt+I`（`PI_CLIPBOARD_IMAGES_SHORTCUT`）才会打开全屏编辑器。支持 Kitty Graphics 的终端优先显示 PNG 图层，真彩色字符作为底图，无需额外端口。缩放和平移复用已上传的图像；绘制、裁剪按原图像素操作。拖动标注或用键盘定位时临时显示字符网格，便于对齐光标。支持静态 PNG、JPEG、WebP，最多 32 MiB、1200 万像素、单边 16384 像素。解码失败或动画图改用外部查看器。

| 操作 | 默认快捷键 |
| --- | --- |
| 上一张 / 下一张 | `[` / `]`，或适应窗口且处于平移模式时按左右键 |
| 缩放 / 适应 | 滚轮、`+` / `-`、`0` |
| 平移 | `m`，拖动或放大后用方向键 |
| 画笔 / 箭头 / 矩形 / 裁剪 | `p` / `a` / `r` / `c`，拖动，或方向键移动、回车确定起点与终点 |
| 切换颜色 / 撤销 | `v` / `u` |
| 保存 PNG 副本并替换草稿引用 | `s` 或 `Ctrl+S`，不覆盖原文件 |
| Kitty / ANSI 切换 | `k`（`PI_IMAGE_KEY_KITTY`） |
| 外部打开 / 退出 | `o` / `Esc`，未保存修改需确认放弃 |

也可点击顶部工具。`PI_IMAGE_KEY_<动作名>` 可覆盖快捷键，如 `PI_IMAGE_KEY_SAVE='ctrl+s s'`。编辑依赖仓库锁定的 `@silvia-odwyer/photon-node`，更新后请同步依赖。

### Ghostty / Kitty → SSH → tmux

在远程 tmux 中用 `tmux show -gwv allow-passthrough` 检查，若关闭且信任会话内运行的程序，可在 `~/.tmux.conf` 添加 `set -g allow-passthrough on`，并执行 `tmux set -g allow-passthrough on`。插件不修改 tmux 全局选项。不要为此全局强制 Pi 的图片协议：编辑器独立处理转义和分包，其他对话内容仍走 Pi 自身的渲染逻辑。

默认检测外层终端名称 `xterm-ghostty` / `xterm-kitty`，按分屏坐标、状态栏位置裁剪图层。一个 tmux 会话连接多个客户端、窗口大于客户端、复制模式或无法确定位置时使用 ANSI。工具栏 `[Kitty]` 表示已选择该协议，不代表终端已确认显示。若图层错位或终端不支持，按 `k` 切换，或用 `PI_BRIDGE_KITTY=0 pi` 禁用。确认外层支持但终端名称未识别时可使用 `PI_BRIDGE_KITTY=1 pi`，仍需 tmux 开启透传。`PI_IMAGE_PROTOCOL=none` 优先禁用。

### 外部查看器与回退

- Windows：独立预览窗口，保留画图编辑和切回刷新。默认粘贴键为 `Alt+V` 或 `Ctrl+V`。
- macOS：`open` 打开默认图片查看器。Linux 图形桌面：`xdg-open`。仅识别 Pi 生成的 `pi-clipboard-<UUID>` 图片，不转换任意本地文件路径。
- 远程 Linux：选择外部打开时，通过现有 18944 隧道在 Mac「预览」打开刚才粘贴的图片。旧版服务、缓存失效或打开失败时改为提供浏览器链接（需要 18943）。`/preview` 仍然只生成链接。不要把 `/tmp` 加入素材目录。

## 可选安装：Mac → SSH → Linux（支持 tmux）

1. Linux 端先按[仓库说明](../../README.md)安装 Pi 配置包。需要 Python 3.10+、systemd 用户服务、空闲的服务端口 18943 和 SSH 转发权限。若已手动安装 `remote-paste.ts`、`media-preview.ts`，在 `pi config` 停用旧副本，避免重复加载。以普通用户在仓库根目录运行：

   ```bash
   bash extensions/pi-remote-bridge/linux/install.sh
   ```

2. Mac 端需要 Xcode Command Line Tools。在 Mac 上克隆同一仓库，进入仓库根目录执行（`dev` 为 SSH 别名）：

   ```bash
   bash extensions/pi-remote-bridge/macos/install.sh dev
   ```

   安装脚本会编译 Swift 服务、注册登录自启并经 SSH 配对。重新配对会更换该服务器的密钥。每个远程账号同时只保存一个 Mac 的令牌。已有配对时用 `bash extensions/pi-remote-bridge/macos/install.sh --update` 升级，不更换密钥。升级后重新粘贴图片。

3. **让普通登录和隧道分开**。从 Mac `~/.ssh/config` 的 `Host dev` 中移除本插件的 `LocalForward` 和 `RemoteForward` 两行，其他转发保留。若已有旧连接在提供隧道，可先使用它；旧隧道退出后，在一个单独的 Mac 窗口运行一次：

   ```bash
   ssh -S none -NT -o ExitOnForwardFailure=yes \
     -L 127.0.0.1:18943:127.0.0.1:18943 \
     -R 127.0.0.1:18944:127.0.0.1:18944 dev
   ```

   无输出是正常的。保持该窗口运行，其他窗口直接 `ssh dev`。断线后只需重新启动一次隧道。Mac 的 18943 只能指向一台预览服务器；目标 Linux 的 18944 也只能由一个隧道占用。SSH 服务端应保持 `GatewayPorts no`。

4. 远程 Pi 执行 `/reload`。`/bridge status` 查看本地配置和程序状态，不探测网络。

## 使用与隐私

- Mac 截图到剪贴板，在远程 Pi 按图片粘贴快捷键（默认 `Ctrl+V`），路径会插入输入框，不自动提交。支持 PNG/TIFF 转 PNG，最大 32 MiB。临时目录 `/tmp/pi-clipboard-<UID>/` 权限 0700，定时器每小时检查超过一天的临时文件。
- 首次发送按服务器确认。授权固定 60 分钟，不随粘贴延长；服务重启清空授权。授权期间，持有该配对密钥且能访问隧道的进程无需按键即可请求当前剪贴板图片。仅配对可信主机。停止隧道可立即断开访问。不提供文本读取接口。
- Mac 服务仅为当前配对和本次授权提供已发送图片的原生预览。服务进程在内存中保留最近 16 张、合计最多 64 MiB，授权过期后不能再打开，重启清空。Linux 只发送经过认证的预览请求，不发送文件路径或图片内容。授权期间服务器也能主动打开已发送的图片；在 Mac 上预览时会创建私有临时副本，服务持续运行时一小时后清理。
- `/preview ~/Videos/demo.mp4` 生成浏览器链接，也会自动识别回复中的本地素材路径。支持 MP4、WebM、PNG、JPEG、GIF、WebP、PDF。`~/.config/pi-preview/roots.txt` 每行一个允许目录，默认 `~/Videos`、`~/Pictures`。链接持有者可在能访问服务的环境中读取文件，最长 24 小时，服务重启即失效。不要分享链接。重新加载 Pi 后可用 `/preview` 重新生成。

## 其他应用的链接

预览隧道只处理 18943，不自动代理其他应用。例如 `http://127.0.0.1:8080/api/...` 需要在上面的专用隧道命令中额外添加 `-L 127.0.0.1:8080:127.0.0.1:8080`，然后在浏览器登录原应用。应用的访问控制仍然生效。

## 端口冲突

若 Mac 提示 `bind [127.0.0.1]:18943: Address already in use`，执行 `lsof -nP -iTCP:18943 -sTCP:LISTEN` 查占用者。先用 `ssh -o ClearAllForwardings=yes dev` 登录，不要直接结束未知进程。若占用者是连接同一台服务器的 SSH，可继续复用现有隧道。浏览器打开 `http://127.0.0.1:18943/` 可查看预览服务是否响应。远程 18944 冲突时在 Linux 检查 `ss -lnt | grep 18944`。

## 停用

关闭隧道。Linux 删除 `~/.config/pi-remote-bridge/enabled` 后在 Pi 执行 `/reload`，运行 `systemctl --user disable --now pi-preview.service pi-clipboard-clean.timer` 停止服务和清理计时器。Mac 运行 `launchctl bootout gui/$(id -u)/local.pi.clipboard` 并移走 `~/Library/LaunchAgents/local.pi.clipboard.plist` 以取消自启。配对文件位于 Linux `~/.config/pi-clipboard/token` 和 Mac `~/Library/Application Support/PiClipboard/peers/`，不要提交至仓库。
