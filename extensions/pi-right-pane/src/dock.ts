import { VERSION } from "@earendil-works/pi-coding-agent";
import { type Component, getKeybindings, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";
import { createTranscriptMarkdownPatch } from "./transcript-markdown.js";

export interface RightPaneDockHost {
	isOpen(): boolean;
	isVisible(): boolean;
	isSupported(): boolean;
	setOpen(open: boolean): void;
	focus(): void;
	focusEditor(): void;
}

type ContainerNode = Component & { children: Component[] };
type Rect = { x: number; y: number; width: number; height: number };
type Box = { clip: Rect; scrollView?: Component; children: Box[] };
type Layout = { root: Box; primaryScrollView?: Component };
type SelectionMouseEvent = { x: number; y: number; release: boolean };
type RestoreTarget = { target?: Component | null };
type Renderer = TUI & {
	layoutRoot: ContainerNode;
	currentLayout?: Layout;
	doRender(): void;
	getMountedRoots(): readonly Component[];
	getFocusedComponent(): Component | null;
	readonly hasOverlayEntries: boolean;
	openUrl(href: string): void;
	handleSelectionMouseEvent(event: SelectionMouseEvent): void;
	overlayStack: { preFocus: Component | null }[];
	renderedOverlayLayouts: { col: number; row: number; width: number; height: number }[];
	overlayFocusRestore?: { status: string; resume?: RestoreTarget };
	mouseCapture?: { component: Component };
	mousePressTarget?: { component: Component };
	clearComponentMouseGesture(): void;
};
type Viewport = { root: ContainerNode; document: ContainerNode; editor: ContainerNode };
type Binding = { renderer: Renderer; viewport: Viewport; restore(): void };

export type LinkRouter = { matches(href: string): boolean; open(href: string): void };

const MIN_CONVERSATION_WIDTH = 72;
const MIN_DOCK_WIDTH = 36;
const RENDERER_PROBE = Symbol("pi-right-pane:renderer");
const OWNER = Symbol("pi-right-pane:owner");
const LAYOUT_NODE = Symbol.for("@earendil-works/pi-tui/layout-node");

function container(value: unknown): ContainerNode | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const component = value as Partial<ContainerNode>;
	return Array.isArray(component.children) && typeof component.render === "function" &&
		typeof component.invalidate === "function" ? component as ContainerNode : undefined;
}

function locateViewport(root: unknown, widget: Component): Viewport | undefined {
	const layout = container(root);
	if (!layout || typeof Reflect.get(layout, LAYOUT_NODE) !== "function") return undefined;
	const transcript = container(layout.children[0]);
	const dock = container(layout.children[1]);
	if (!transcript || !dock || Reflect.get(transcript, "primary") !== true) return undefined;
	const document = container(transcript.children[0]);
	if (!document) return undefined;
	// Use the widget itself to locate the composer dock, rather than matching component class names.
	const index = dock.children.findIndex((child) => container(child)?.children.includes(widget));
	const editor = index >= 0 ? container(dock.children[index + 1]) : undefined;
	return editor ? { root: layout, document, editor } : undefined;
}

function inPrimaryViewport(frame: Layout, x: number, y: number): boolean {
	const visit = (box: Box): boolean => {
		const clip = box.clip;
		if (x < clip.x || x >= clip.x + clip.width || y < clip.y || y >= clip.y + clip.height) return false;
		return box.scrollView === frame.primaryScrollView || box.children.some(visit);
	};
	return frame.primaryScrollView !== undefined && visit(frame.root);
}

function concreteRenderer(tui: TUI): TUI | undefined {
	// InteractiveMode supplies a proxy forwarding method calls with the active renderer as `this`.
	// Use a temporary, instance-local method to obtain that renderer without patching any prototype.
	let actual: TUI | undefined;
	try {
		if (!Reflect.set(tui, RENDERER_PROBE, function (this: TUI) { return this; })) return undefined;
		const probe = Reflect.get(tui, RENDERER_PROBE) as ((this: TUI) => TUI) | undefined;
		actual = probe?.call(tui);
		return actual;
	} finally {
		Reflect.deleteProperty(actual ?? tui, RENDERER_PROBE);
	}
}

function isRenderer(value: TUI): value is Renderer {
	const v = value as Partial<Renderer>;
	return v.mode === "fullscreen" && typeof v.doRender === "function" &&
		typeof v.openUrl === "function" && typeof v.handleSelectionMouseEvent === "function" &&
		typeof v.getMountedRoots === "function" && typeof v.getFocusedComponent === "function" &&
		typeof v.clearComponentMouseGesture === "function" && typeof v.hasOverlayEntries === "boolean" &&
		Array.isArray(v.overlayStack) && Array.isArray(v.renderedOverlayLayouts);
}

/** Patch the fullscreen renderer into transcript | divider | right pane. */
export class StockPiDock implements RightPaneDockHost {
	private open = false;
	private disposed = false;
	private preferredWidth?: number;
	private binding?: Binding;
	private failedForRenderer = false;
	private readonly divider: Component;
	private layout?: { primary: ContainerNode; width: number; paneWidth: number; split: ContainerNode };
	private prepareLinks = true;

	constructor(
		private readonly tui: TUI,
		private readonly content: Component,
		private readonly router: LinkRouter,
		private readonly unsupported: (reason: string) => void,
		dividerStyle: (text: string) => string,
	) {
		this.divider = {
			render: () => Array<string>(this.tui.terminal.rows).fill(dividerStyle("│")),
			handleMouse: (event) => {
				if (event.button !== "left") return undefined;
				if (event.type === "press") return { capture: true, render: false };
				if (event.type !== "drag" || !this.isVisible()) return undefined;
				const width = this.tui.terminal.columns;
				const next = Math.max(MIN_DOCK_WIDTH, Math.min(width - MIN_CONVERSATION_WIDTH, width - event.screenX));
				const changed = this.preferredWidth !== next;
				this.preferredWidth = next;
				return { handled: true, render: changed };
			},
			invalidate() {},
		};
	}

	readonly keys: Pick<KeybindingsManager, "matches"> = {
		matches: (data, action) => {
			const editor = this.binding?.viewport.editor.children[0];
			const keys = editor ? Reflect.get(editor, "keybindings") as this["keys"] | undefined : undefined;
			return typeof keys?.matches === "function" ? keys.matches(data, action) : getKeybindings().matches(data, action);
		},
	};

	/** The widget follows the renderer when Pi switches between fullscreen and regular modes. */
	mount(widget: Component): void {
		if (this.disposed) return;
		if (this.tui.mode !== "fullscreen") {
			this.detach();
			this.failedForRenderer = false;
			return;
		}
		if (this.binding && Reflect.get(this.tui, OWNER) === this) return;
		this.detach();
		if (this.failedForRenderer) return;
		try {
			const live = concreteRenderer(this.tui);
			const renderer = live && isRenderer(live) ? live : undefined;
			const viewport = renderer && locateViewport(renderer.layoutRoot, widget);
			if (!renderer || !viewport) throw new Error("Fullscreen renderer shape changed");
			this.binding = this.patch(renderer, viewport);
		} catch {
			this.failedForRenderer = true;
			// Notifications can request a nested render; wait until the current frame has finished.
			queueMicrotask(() => { if (!this.disposed) this.unsupported(`Pi ${VERSION} 的全屏布局与右栏插件不兼容。`); });
			return;
		}
		// Existing assistant messages may already have rendered without local links.
		this.prepareLinks = true;
		queueMicrotask(() => { if (!this.disposed) this.tui.requestRender(); });
	}

	refreshLinks(): void {
		this.prepareLinks = true;
	}

	isSupported(): boolean {
		return !this.disposed && this.tui.mode === "fullscreen" && this.binding !== undefined;
	}

	isOpen(): boolean { return this.open; }

	isVisible(): boolean {
		return this.isSupported() && this.open && this.tui.terminal.columns >= MIN_CONVERSATION_WIDTH + MIN_DOCK_WIDTH;
	}

	setOpen(open: boolean): void {
		if (this.open === open || !this.isSupported()) return;
		this.open = open;
		if (!open && this.binding) this.releasePaneInput(this.binding.renderer, this.binding.viewport);
		this.tui.requestRender();
	}

	focus(): void {
		if (this.isVisible() && !this.binding?.renderer.hasOverlayEntries) this.tui.setFocus(this.content);
	}

	focusEditor(): void {
		if (!this.binding || this.binding.renderer.hasOverlayEntries) return;
		this.tui.setFocus(this.binding.viewport.editor.children[0] ?? null);
		this.tui.requestRender();
	}

	private releasePaneInput(renderer: Renderer, viewport: Viewport): void {
		const fallback = viewport.editor.children[0] ?? null;
		if (renderer.getFocusedComponent() === this.content) renderer.setFocus(fallback);
		for (const overlay of renderer.overlayStack) {
			if (overlay.preFocus === this.content) overlay.preFocus = fallback;
		}
		const resume = renderer.overlayFocusRestore?.resume;
		if (resume?.target === this.content) resume.target = fallback;
		const press = renderer.mouseCapture ?? renderer.mousePressTarget;
		if (press?.component === this.content || press?.component === this.divider) renderer.clearComponentMouseGesture();
	}

	private layoutFor(primary: ContainerNode, width: number): ContainerNode {
		const preferred = this.preferredWidth ?? Math.floor(width / 3);
		const paneWidth = Math.max(MIN_DOCK_WIDTH, Math.min(width - MIN_CONVERSATION_WIDTH, preferred));
		const existing = this.layout;
		if (existing?.primary === primary && existing.width === width && existing.paneWidth === paneWidth) return existing.split;
		// The stock HStack measures child height via render(); its actual layout reads this node instead.
		// Forward geometry without flattening or painting the entire scrollback during that measurement.
		const measuringRoot = {
			[LAYOUT_NODE]: () => (Reflect.get(primary, LAYOUT_NODE) as () => unknown).call(primary),
			render: () => [],
			invalidate: () => primary.invalidate(),
		};
		// Use Pi's layout protocol directly. Importing another copy of HStack would also
		// bring a different Container.prototype.handleMouse, bypassing Pi's stack hit-testing guard.
		const entries = [
			{ component: measuringRoot, basis: width - paneWidth },
			{ component: this.divider, basis: 1 },
			{ component: this.content, basis: paneWidth - 1 },
		];
		const split = {
			[LAYOUT_NODE]: () => ({ type: "hstack", align: "stretch", gap: 0, entries }),
			children: entries.map(({ component }) => component),
			render: () => [],
			invalidate: () => { for (const { component } of entries) component.invalidate(); },
		};
		this.layout = { primary, width, paneWidth, split };
		return split;
	}

	private patch(renderer: Renderer, viewport: Viewport): Binding {
		const descriptors = ["doRender", "getMountedRoots", "handleSelectionMouseEvent", "openUrl"] as const;
		const originals = descriptors.map((key) => [key, Object.getOwnPropertyDescriptor(renderer, key)] as const);
		const baseRender = renderer.doRender.bind(renderer);
		const baseRoots = renderer.getMountedRoots.bind(renderer);
		const baseSelection = renderer.handleSelectionMouseEvent.bind(renderer);
		const baseOpen = renderer.openUrl.bind(renderer);
		const markdown = createTranscriptMarkdownPatch((href) => this.router.matches(href));
		let primaryRelease = false;
		let visibleBefore = false;
		const dock = this;
		const doRender = () => {
			if (dock.prepareLinks) {
				dock.prepareLinks = false;
				markdown.prepare(viewport.document);
			}
			const visible = dock.isVisible();
			if (!visible && visibleBefore) dock.releasePaneInput(renderer, viewport);
			visibleBefore = visible;
			if (!visible || renderer.layoutRoot !== viewport.root) { baseRender(); return; }
			renderer.layoutRoot = dock.layoutFor(viewport.root, renderer.terminal.columns);
			try { baseRender(); }
			finally { renderer.layoutRoot = viewport.root; }
		};
		const getMountedRoots = () => dock.isVisible() ? [viewport.root, dock.content] : baseRoots();
		const handleSelectionMouseEvent = (event: SelectionMouseEvent) => {
			primaryRelease = event.release && renderer.currentLayout !== undefined &&
				!renderer.renderedOverlayLayouts.some(({ col, row, width, height }) =>
					event.x >= col && event.x < col + width && event.y >= row && event.y < row + height) &&
				inPrimaryViewport(renderer.currentLayout, event.x, event.y);
			try { baseSelection(event); }
			finally { primaryRelease = false; }
		};
		const openUrl = (href: string) => {
			if (primaryRelease && dock.router.matches(href)) dock.router.open(href);
			else baseOpen(href);
		};
		const patched = { doRender, getMountedRoots, handleSelectionMouseEvent, openUrl };
		const restoreOverrides = () => {
			for (const [key, descriptor] of originals) {
				if (Reflect.get(renderer, key) !== patched[key]) continue;
				if (descriptor) Object.defineProperty(renderer, key, descriptor);
				else Reflect.deleteProperty(renderer, key);
			}
			if (Reflect.get(renderer, OWNER) === this) Reflect.deleteProperty(renderer, OWNER);
		};
		if (Reflect.has(renderer, OWNER)) throw new Error("Renderer already patched");
		try {
			for (const key of descriptors) {
				Object.defineProperty(renderer, key, { value: patched[key], configurable: true, writable: true });
			}
			Object.defineProperty(renderer, OWNER, { value: this, configurable: true });
		} catch (error) {
			restoreOverrides();
			throw error;
		}
		return { renderer, viewport, restore: () => {
			try {
				markdown.dispose();
				this.releasePaneInput(renderer, viewport);
			} finally {
				restoreOverrides();
			}
		} };
	}

	private detach(): void {
		const binding = this.binding;
		if (!binding) return;
		this.binding = undefined;
		binding.restore();
		this.layout = undefined;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.detach();
		this.tui.requestRender();
	}
}
