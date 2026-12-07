# pi-right-pane

Pi 全屏 TUI 的右栏宿主。它把渲染器切成 对话 | 分隔线 | 右栏，在输入框上方为每个已注册页签渲染一个开关按钮，并把键盘、鼠标和对话里的文件链接路由给当前页签。

其他插件只负责注册页签；布局和页签栏由这个包统一维护。

## 使用

- 点击输入框上方的开关按钮（`[tree ▸]`、`[diff ▸]`）打开对应页签；再点当前页签的按钮收起右栏，或用页签栏右侧的 `[关闭]`。
- 右栏有焦点时用 `Tab` 循环切换页签（页签正在编辑文本时不抢 `Tab`）。也可以直接点页签栏里的标签切换。
- 拖动中间的分隔线调整宽度。终端少于 108 列时右栏暂收，开关行显示 `窗口太窄，右栏暂收`；窗口变宽后恢复宽度和视图。
- 右栏内的按键沿用 Pi 的 `tui.select.*` 和 `tui.editor.cursorLeft` / `tui.editor.cursorRight` 设置。当前页签没有可取消的操作时，`Esc` 把焦点交回输入框。
- 点击对话里的本地文件链接，会切到声明了该链接的页签并打开文件。
- 状态只存在于当前会话。

## 编写页签

```ts
import { registerRightPaneTab, rightPane } from "pi-right-pane";

const dispose = registerRightPaneTab({
	id: "example",
	title: "example",
	order: 30,
	create: (context) => new ExampleView(context), // RightPaneView
	matchesLink: (href) => href.startsWith("example:"), // 可选
});

rightPane()?.toggle("example"); // 在命令里调用
```

视图需要实现 pi-tui 的 `render(width)` 和 `invalidate()`，并按需实现 `resize(width, rows)`、`handleInput`、`handleMouse`、`wantsKeys`、`activate`、`deactivate`、`openLink`、`dispose`。宿主在每次渲染前调用 `resize`，传入页签栏下方可用的行数，随后只渲染这么多行。

注册表挂在 `globalThis` 上，用 `Symbol.for` 作键。原因是 Pi 用 jiti 加载每个插件、各自是独立的模块图：如果两个插件分别 import 这个包，会得到两份注册表。因此页签可以在模块加载时注册，先后顺序无关。

## 本地维护

包位于仓库的 `extensions/pi-right-pane`，由根 `package.json` 的 `pi.extensions` 注册，入口是 `index.js`（转发 `dist/src/index.js`）。从仓库根目录用 `npm ci --include=dev --ignore-scripts` 安装工作区依赖，先 `npm run build` 再 `npm run check`；消费方 import 的是构建产物 `dist/src/registry.js`。单独跑本包回归用 `npm test --workspace pi-right-pane`。

分栏补丁对 Pi 版本敏感：它改写全屏渲染器的 `doRender`、`getMountedRoots`、`handleSelectionMouseEvent` 和 `openUrl`，并依赖 Pi 内部的 layout node 协议。升级 Pi 之后，先跑这两个回归再依赖右栏：

```
node ../pi-tree-files/test/smoke-tmux.mjs /abs/path/to/pi . ../pi-right-pane ../pi-diff
node ../pi-diff/test/smoke-tmux.mjs /abs/path/to/pi
```

用 `PI_RIGHT_PANE_DISABLED=1` 可整体禁用右栏（各页签插件随之失效）。
