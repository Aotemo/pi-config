# Pi Remote Bridge

## 本地图片预览

已合并 `pi-clipboard-images`，安装仓库配置包后，Windows、macOS 和 Linux 桌面无需配对。使用 Pi 原生图片粘贴，在输入框中显示 `[图片1]` 等标签，提交时还原为真实路径。按 `Alt+I` 或在全屏模式点击编号预览。快捷键由 `PI_CLIPBOARD_IMAGES_SHORTCUT` 配置。其他插件占用编辑器时可能显示完整路径。

- Windows：独立预览窗口，保留画图编辑和切回刷新。默认粘贴键为 `Alt+V` 或 `Ctrl+V`。
- macOS：`open` 打开默认图片查看器。Linux 图形桌面：`xdg-open`。仅识别 Pi 生成的 `pi-clipboard-<UUID>` 图片，不转换任意本地文件路径。
- 远程 Linux：启用下方桥接后，选中截图生成可点击的浏览器链接，临时目录仅接受当前用户的私有截图。不要把 `/tmp` 加入素材目录。

## 可选安装：Mac → SSH → Linux（支持 tmux）

1. Linux 端先按[仓库说明](../../README.md)安装 Pi 配置包。需要 Python 3.10+、systemd 用户服务、空闲的服务端口 18943 和 SSH 转发权限。若已手动安装 `remote-paste.ts`、`media-preview.ts`，在 `pi config` 停用旧副本，避免重复加载。以普通用户在仓库根目录运行：

   ```bash
   bash extensions/pi-remote-bridge/linux/install.sh
   ```

2. Mac 端需要 Xcode Command Line Tools。在 Mac 上克隆同一仓库，进入仓库根目录执行（`dev` 为 SSH 别名）：

   ```bash
   bash extensions/pi-remote-bridge/macos/install.sh dev
   ```

   安装脚本会编译 Swift 服务、注册登录自启并经 SSH 配对。重新安装会更换该服务器的密钥并重启 Mac 服务。每个远程账号同时只保存一个 Mac 的令牌。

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
- `/preview ~/Videos/demo.mp4` 生成浏览器链接，也会自动识别回复中的本地素材路径。支持 MP4、WebM、PNG、JPEG、GIF、WebP、PDF。`~/.config/pi-preview/roots.txt` 每行一个允许目录，默认 `~/Videos`、`~/Pictures`。链接持有者可在能访问服务的环境中读取文件，最长 24 小时，服务重启即失效。不要分享链接。重新加载 Pi 后可用 `/preview` 重新生成。

## 其他应用的链接

预览隧道只处理 18943，不自动代理其他应用。例如 `http://127.0.0.1:8080/api/...` 需要在上面的专用隧道命令中额外添加 `-L 127.0.0.1:8080:127.0.0.1:8080`，然后在浏览器登录原应用。应用的访问控制仍然生效。

## 端口冲突

若 Mac 提示 `bind [127.0.0.1]:18943: Address already in use`，执行 `lsof -nP -iTCP:18943 -sTCP:LISTEN` 查占用者。先用 `ssh -o ClearAllForwardings=yes dev` 登录，不要直接结束未知进程。若占用者是连接同一台服务器的 SSH，可继续复用现有隧道。浏览器打开 `http://127.0.0.1:18943/` 可查看预览服务是否响应。远程 18944 冲突时在 Linux 检查 `ss -lnt | grep 18944`。

## 停用

关闭隧道。Linux 删除 `~/.config/pi-remote-bridge/enabled` 后在 Pi 执行 `/reload`，运行 `systemctl --user disable --now pi-preview.service pi-clipboard-clean.timer` 停止服务和清理计时器。Mac 运行 `launchctl bootout gui/$(id -u)/local.pi.clipboard` 并移走 `~/Library/LaunchAgents/local.pi.clipboard.plist` 以取消自启。配对文件位于 Linux `~/.config/pi-clipboard/token` 和 Mac `~/Library/Application Support/PiClipboard/peers/`，不要提交至仓库。
