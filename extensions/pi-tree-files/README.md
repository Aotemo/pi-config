# Pi tree files

只读文件树与预览，作为右栏的 `tree` 页签运行。右栏本身由 `pi-right-pane` 提供，在未经修改的官方 Pi 1.7.0 全屏 TUI 上验证。分栏和本地链接接管在插件加载后接入 Pi 的内部渲染流程，不修改官方安装文件。升级后先做兼容验证。

## 使用

- 点击输入框上方的 `[tree ▸]`，或输入 `/project-files`，打开 tree 页签；再点一次收起。页签栏里的 `tree` / `diff` 可直接切换。
- 点击文件进入预览，「返回」回到目录树。点击对话的文件链接会切到 tree 页签并打开该文件。右键点击目录树里的文件或文件夹，复制其名称（带「已复制」提示）。
- 目录树第一行左侧是项目根路径（家目录自动缩写为 `~`），右侧贴边提供 `[筛选]`、`[.*]`（切换隐藏项）、`[折叠]`（有展开目录时显示一键收起）和 `[刷新]`；展开层级带缩进引导线 `│ `，目录（末尾带 `/`）、文件、符号链接与点文件分级着色，单子目录链会自动折叠显示（如 `workspace/docs/`），选中行整行高亮。
- 拖动中间分隔线调整宽度。终端少于 108 列时自动暂收；窗口变宽会恢复宽度和视图。状态只存在于当前会话。
- 右栏获得焦点时，可用方向键和翻页键浏览；Enter 打开所选项或切换 Markdown 显示方式；Esc 退出筛选、取消读取、返回文件树或把焦点交回输入框。键位沿用 Pi 的 `tui.select.*` 和 `tui.editor.cursorLeft` / `tui.editor.cursorRight` 设置。
- Git 项目以当前工作树为根，其他项目以会话启动目录为根。默认隐藏点文件（点击 `[.*]` 或在 `[筛选]` 中输入 `.` 开头关键字可见），忽略项可见，`.git` 不显示也不打开。不展开目录符号链接，不读取项目外的真实目标。
- 链接示例：`docs/report.md`、`docs/report.md#L42`、`report.md:42`、`/abs/path/to/report.md`、`file:///abs/path/to/report.md`。相对路径以会话启动目录为基准。不带扩展名且用冒号跳行时用 `./README:42`，避免和 URL 协议名冲突。
- Markdown 默认显示排版，带行号链接默认显示源码、精确定位。源码按需读取，不截断在固定字节数；过大的 Markdown 若不能排版，会退回源码。图片和 PDF 不内嵌，二进制或非 UTF‑8 文件只显示文件名、大小和提示。

## 本地维护

插件位于仓库的 `extensions/pi-tree-files`，入口是包根的 `index.js`（转发 `dist/src/index.js`）。从仓库根目录安装工作区依赖后运行 `npm run build`、`npm run check`、`npm test --workspace pi-tree-files`，不必构建 Pi 源码。在插件目录运行 `node test/smoke-tmux.mjs /absolute/path/to/pi . ../pi-right-pane ../pi-diff` 可以用临时项目和模拟对话做回归，不发起模型请求。

- `src/index.ts` 只注册 `tree` 页签，右栏、页签栏、分栏补丁和链接路由都在 `../pi-right-pane`。改完 `src/` 先 `npm run build`，再重启 Pi 或在会话里 `/reload`。自动发现的插件没有冻结副本，改动立即生效，也没有回滚。
- npm workspace 会链接 `pi-right-pane`，供类型检查和运行时解析；仓库根目录的 `npm run build` 会先构建右栏，再构建文件树。
- `pi` 直接使用官方安装脚本；`pi update` 走官方更新流程，插件不随 Pi 版本单独发版。官方升级后先做兼容验证。
- 临时禁用此插件：使用 `PI_TREE_FILES_DISABLED=1 pi`；禁用整个右栏用 `PI_RIGHT_PANE_DISABLED=1`。
