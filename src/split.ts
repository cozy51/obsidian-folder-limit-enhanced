import { debounce, Notice, setIcon, setTooltip, TFolder, type View, type WorkspaceLeaf } from "obsidian";
import { Explorer, supportedView, wrap, type ExplorerHost, type ExplorerView } from "./explorer";
import type { SplitStrings } from "./i18n";
import { DEFAULT_SPLIT_RATIO, MAX_SPLIT_RATIO, MIN_SPLIT_RATIO, type SplitState } from "./settings";

/** 上下どちらのペインもこれより低くしない（px）。 */
const MIN_PANE_HEIGHT = 72;
/** 起動直後のスクロール位置の復元を試みる最大時間（ms）。仮想リストの高さが確定するまで待つ。 */
const RESTORE_TIMEOUT = 3000;
/** 下側ペインの折りたたみ状態を、標準の保存先と混ざらないキーに隔離する。 */
const LOWER_FOLD_KEY = "folder-limit-enhanced-split-lower-folds";

/*
 * 非公開APIの使用について
 *
 * Obsidianの公開APIには、ファイルエクスプローラーを同じリーフ内に複数表示する手段がない。
 * そこで標準のファイルエクスプローラービュー（FileExplorerView）のクラスを
 * 2つ目のインスタンスとして生成し、同じリーフの中で標準ビューの直下に置く。
 * 行の描画・クリック・右クリックメニュー・名前変更・ドラッグ＆ドロップ・ファイル変更の反映は
 * すべて標準の実装がそのまま担う。DOMの複製は行わない。
 *
 * 影響範囲（分割ON中だけ。分割OFFにすると元の値・メソッドへ戻す）
 * - 標準ビュー: scope（キーボード操作の振り分け）、revealActiveFile（自動表示の振り分け）、
 *   handleCopy/handleCut/handlePaste（クリップボード操作の振り分け）、onResize、setSortOrder
 * - 下側ビュー（プラグインが生成し、分割解除時に破棄）: tree.loadFolds/saveFolds/requestSaveFolds/getFoldKey、
 *   sortOrder・autoRevealFile（標準ビューの値を参照）、revealActiveFile
 * 内部構造が見つからない場合、分割ボタンは表示せず、標準の動作だけを残す。
 */

interface FoldItem {
  file: unknown;
  collapsed?: boolean;
  setCollapsed?(collapsed: boolean, animate?: boolean): unknown;
}

interface Viewport {
  onResize(): void;
}

type SplitView = ExplorerView & {
  leaf: WorkspaceLeaf;
  scope: unknown;
  sortOrder: string;
  autoRevealFile: boolean;
  open(parent: HTMLElement): Promise<void>;
  close(): Promise<void>;
  revealActiveFile(): void;
  onResize(): void;
  setSortOrder(order: string): void;
  handleCopy(event: ClipboardEvent): void;
  handleCut(event: ClipboardEvent): void;
  handlePaste(event: ClipboardEvent): unknown;
  exitRename?(): void;
  tree: ExplorerView["tree"] & {
    loadFolds(): void;
    saveFolds(): void;
    requestSaveFolds: unknown;
    getFoldKey(): string;
    infinityScroll: Viewport;
  };
};

function splittable(view: View): view is SplitView {
  if (!supportedView(view)) return false;
  const candidate = view as unknown as Partial<SplitView>;
  const tree = candidate.tree as Partial<SplitView["tree"]> | undefined;
  const leafEl = (candidate.leaf as { containerEl?: HTMLElement } | undefined)?.containerEl;
  return typeof view.constructor === "function"
    && !!leafEl && view.containerEl.parentElement === leafEl
    && "scope" in view
    && typeof candidate.open === "function"
    && typeof candidate.close === "function"
    && typeof candidate.revealActiveFile === "function"
    && typeof candidate.setSortOrder === "function"
    && typeof candidate.handleCopy === "function"
    && typeof candidate.handleCut === "function"
    && typeof candidate.handlePaste === "function"
    && typeof candidate.sortOrder === "string"
    && typeof tree?.loadFolds === "function"
    && typeof tree.saveFolds === "function"
    && typeof tree.getFoldKey === "function"
    && typeof tree.infinityScroll?.onResize === "function";
}

export interface SplitHost {
  readonly state: SplitState;
  readonly strings: SplitStrings;
  readonly lowerExplorerHost: ExplorerHost;
  toggle(): void;
  setRatio(ratio: number): void;
  requestSave(): void;
}

export function clampRatio(ratio: number): number {
  return Number.isFinite(ratio) ? Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio)) : DEFAULT_SPLIT_RATIO;
}

/** Replace an own property with an accessor and restore the original on cleanup. */
function redirect<T extends object>(target: T, key: string, get: () => unknown, set?: (value: unknown) => void): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: descriptor?.enumerable ?? true,
    get,
    set: set ?? (() => undefined),
  });
  return () => {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else Reflect.deleteProperty(target, key);
  };
}

function listen<K extends keyof HTMLElementEventMap>(
  el: HTMLElement, type: K, listener: (event: HTMLElementEventMap[K]) => void,
  options?: boolean | AddEventListenerOptions,
): () => void {
  el.addEventListener(type, listener, options);
  return () => el.removeEventListener(type, listener, options);
}

/** One built-in file explorer view and, while split, its lower pane. */
export class SplitPane {
  private readonly buttonEl: HTMLElement | null;
  private lower?: SplitView;
  private lowerExplorerInstance?: Explorer;
  private dividerEl?: HTMLElement;
  private readonly openCleanup: (() => void)[] = [];
  private readonly restoring = new Set<() => void>();
  private lowerFocused = false;
  private menuInLower = false;
  private dragging: { pointerId: number; offset: number } | null = null;
  private resizeFrame = 0;
  private disposed = false;

  static attach(view: View, host: SplitHost): SplitPane | null {
    return splittable(view) ? new SplitPane(view, host) : null;
  }

  private constructor(private readonly view: SplitView, private readonly host: SplitHost) {
    const buttons = view.containerEl.querySelector<HTMLElement>(":scope > .nav-header .nav-buttons-container");
    this.buttonEl = buttons ? buttons.createDiv({ cls: "clickable-icon nav-action-button folder-limit-enhanced-split-button" }) : null;
    if (this.buttonEl) {
      setIcon(this.buttonEl, "rows-2");
      this.buttonEl.addEventListener("click", this.onButtonClick);
    }
    this.updateButton();
  }

  /** The limit adapter of the lower pane, if the explorer is split. */
  get lowerExplorer(): Explorer | undefined {
    return this.lowerExplorerInstance;
  }

  /** True while the lower pane is building a context menu for one of its rows. */
  get menuFromLower(): boolean {
    return this.menuInLower;
  }

  /**
   * Bring the pane in line with the shared state.
   * `mirror`: a new split starts at the upper pane's position (like Excel).
   * Otherwise the saved scroll positions are restored (after a restart).
   */
  sync(mirror: boolean): void {
    if (this.disposed) return;
    const { enabled } = this.host.state;
    if (enabled && !this.lower) this.openLower(mirror);
    else if (!enabled && this.lower) this.closeLower();
    if (this.lower) this.applyRatio();
    this.updateButton();
  }

  /** Expanded folders of the upper pane, used to start a new split at the same view. */
  upperFolds(): string[] {
    return expandedFolders(this.view);
  }

  dispose(): void {
    if (this.disposed) return;
    this.closeLower();
    this.disposed = true;
    if (this.buttonEl) {
      this.buttonEl.removeEventListener("click", this.onButtonClick);
      this.buttonEl.remove();
    }
  }

  private onButtonClick = (event: MouseEvent): void => {
    event.preventDefault();
    this.host.toggle();
  };

  private updateButton(): void {
    const el = this.buttonEl;
    if (!el) return;
    const { strings, state } = this.host;
    const on = state.enabled && !!this.lower;
    el.toggleClass("is-active", on);
    setTooltip(el, on ? strings.splitOff : strings.splitOn);
  }

  private openLower(mirror: boolean): void {
    const primary = this.view;
    const state = this.host.state;
    const win = primary.containerEl.win ?? window;
    const lowerScroll = mirror ? primary.navFileContainerEl.scrollTop : state.lowerScroll;
    const upperScroll = mirror ? null : state.upperScroll;

    let lower: SplitView;
    try {
      const Ctor = primary.constructor as new (leaf: WorkspaceLeaf) => View;
      const created = new Ctor(primary.leaf);
      if (!splittable(created)) {
        created.containerEl.remove();
        throw new Error("unsupported file explorer view");
      }
      lower = created;
    } catch (error) {
      console.error("Folder Limit Enhanced: could not create the lower pane", error);
      new Notice(this.host.strings.unsupported);
      return;
    }
    this.lower = lower;
    lower.containerEl.addClass("folder-limit-enhanced-split-lower");

    // The lower pane keeps its folds in the plugin data, never in the built-in storage.
    const tree = lower.tree;
    const saveFolds = (): void => {
      if (this.lower !== lower) return;
      this.host.state.lowerFolds = expandedFolders(lower);
      this.host.requestSave();
    };
    tree.getFoldKey = () => LOWER_FOLD_KEY;
    tree.saveFolds = saveFolds;
    tree.requestSaveFolds = debounce(saveFolds, 200, true);
    tree.loadFolds = () => {
      for (const path of this.host.state.lowerFolds) {
        const item = lower.fileItems[path] as FoldItem | undefined;
        if (item?.file instanceof TFolder && item.collapsed && typeof item.setCollapsed === "function") {
          item.setCollapsed(false, false);
        }
      }
    };
    // Sort order and auto-reveal follow the upper pane, which owns the toolbar.
    redirect(lower, "sortOrder", () => primary.sortOrder);
    redirect(lower, "autoRevealFile", () => primary.autoRevealFile);
    wrap(lower, "revealActiveFile", (original) => () => {
      if (this.lowerFocused) original.call(lower);
    });

    this.lowerExplorerInstance = Explorer.attach(lower, this.host.lowerExplorerHost) ?? undefined;

    const doc = primary.containerEl.ownerDocument;
    const divider = this.dividerEl = doc.createElement("div");
    divider.className = "folder-limit-enhanced-split-divider";
    divider.tabIndex = 0;
    divider.setAttribute("role", "separator");
    divider.setAttribute("aria-orientation", "horizontal");
    divider.setAttribute("aria-valuemin", String(Math.round(MIN_SPLIT_RATIO * 100)));
    divider.setAttribute("aria-valuemax", String(Math.round(MAX_SPLIT_RATIO * 100)));
    setTooltip(divider, this.host.strings.divider, { placement: "top", delay: 1000 });

    const cleanup = this.openCleanup;
    cleanup.push(
      listen(divider, "pointerdown", this.onDividerPointerDown),
      listen(divider, "pointermove", this.onDividerPointerMove),
      listen(divider, "pointerup", this.onDividerPointerUp),
      listen(divider, "pointercancel", this.onDividerPointerUp),
      listen(divider, "dblclick", this.onDividerDoubleClick),
      listen(divider, "keydown", this.onDividerKeyDown),
      // Track the pane in use, so keys, clipboard and auto-reveal reach that pane only.
      listen(primary.containerEl, "pointerdown", () => { this.lowerFocused = false; }, true),
      listen(primary.containerEl, "focusin", () => { this.lowerFocused = false; }),
      listen(lower.containerEl, "pointerdown", () => { this.lowerFocused = true; }, true),
      listen(lower.containerEl, "focusin", () => { this.lowerFocused = true; }),
      listen(lower.containerEl, "contextmenu", () => { this.menuInLower = true; }, true),
      listen(lower.containerEl, "contextmenu", () => { this.menuInLower = false; }),
      listen(primary.navFileContainerEl, "scroll", () => {
        this.host.state.upperScroll = Math.round(primary.navFileContainerEl.scrollTop);
        this.host.requestSave();
      }, { passive: true }),
      listen(lower.navFileContainerEl, "scroll", () => {
        this.host.state.lowerScroll = Math.round(lower.navFileContainerEl.scrollTop);
        this.host.requestSave();
      }, { passive: true }),
    );

    const originalScope = primary.scope;
    cleanup.push(
      redirect(primary, "scope", () => (this.lowerFocused && this.lower ? this.lower.scope : originalScope)),
      wrap(primary, "revealActiveFile", (original) => () => {
        if (!this.lowerFocused) original.call(primary);
      }),
      wrap(primary, "handleCopy", (original) => (event) =>
        this.lowerFocused && this.lower ? this.lower.handleCopy(event) : original.call(primary, event)),
      wrap(primary, "handleCut", (original) => (event) =>
        this.lowerFocused && this.lower ? this.lower.handleCut(event) : original.call(primary, event)),
      wrap(primary, "handlePaste", (original) => (event) =>
        this.lowerFocused && this.lower ? this.lower.handlePaste(event) : original.call(primary, event)),
      wrap(primary, "onResize", (original) => () => {
        original.call(primary);
        this.queueViewportUpdate();
      }),
      wrap(primary, "setSortOrder", (original) => (order) => {
        original.call(primary, order);
        this.lower?.requestSort();
      }),
    );

    primary.containerEl.addClass("folder-limit-enhanced-split-upper");
    // The lower view creates its element in the leaf. open() appends it there and loads the view.
    const leafEl = primary.containerEl.parentElement ?? primary.containerEl;
    void lower.open(leafEl).catch((error: unknown) => {
      console.error("Folder Limit Enhanced: could not open the lower pane", error);
      if (this.lower === lower) {
        this.closeLower();
        this.updateButton();
      }
    });
    primary.containerEl.after(divider, lower.containerEl);
    this.applyRatio();

    this.restoreScroll(lower.navFileContainerEl, lowerScroll, win);
    if (upperScroll !== null) this.restoreScroll(primary.navFileContainerEl, upperScroll, win);
  }

  private closeLower(): void {
    const lower = this.lower;
    if (!lower) return;
    this.lower = undefined;
    this.lowerFocused = false;
    this.menuInLower = false;
    this.dragging = null;
    for (const cancel of [...this.restoring]) cancel();
    if (this.resizeFrame) (this.view.containerEl.win ?? window).cancelAnimationFrame(this.resizeFrame);
    this.resizeFrame = 0;
    for (const restore of this.openCleanup.splice(0).reverse()) restore();

    this.lowerExplorerInstance?.dispose();
    this.lowerExplorerInstance = undefined;
    try {
      lower.exitRename?.();
    } catch (error) {
      console.error("Folder Limit Enhanced: could not end renaming in the lower pane", error);
    }
    void lower.close().catch((error: unknown) => {
      console.error("Folder Limit Enhanced: could not close the lower pane", error);
    });
    lower.containerEl.remove();
    this.dividerEl?.remove();
    this.dividerEl = undefined;

    const upper = this.view.containerEl;
    upper.removeClass("folder-limit-enhanced-split-upper");
    upper.style.removeProperty("flex");
    upper.style.removeProperty("min-height");
    // The upper pane keeps its scroll position and fills the leaf again.
    this.updateViewport(this.view);
  }

  private applyRatio(): void {
    const lower = this.lower;
    const divider = this.dividerEl;
    if (!lower || !divider) return;
    const ratio = clampRatio(this.host.state.ratio);
    const upper = this.view.containerEl;
    // Everything above the list (the toolbar and the search box) is not part of the ratio.
    const chrome = Math.max(0, upper.offsetHeight - this.view.navFileContainerEl.offsetHeight);
    const weight = Math.round(ratio * 1000);
    upper.style.setProperty("flex", `${weight} 1 ${chrome}px`);
    upper.style.setProperty("min-height", `${chrome + MIN_PANE_HEIGHT}px`);
    lower.containerEl.style.setProperty("flex", `${1000 - weight} 1 0px`);
    lower.containerEl.style.setProperty("min-height", `${MIN_PANE_HEIGHT}px`);
    divider.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
    this.queueViewportUpdate();
  }

  /** Render rows that became visible after a pane changed its height. */
  private queueViewportUpdate(): void {
    if (this.resizeFrame) return;
    const win = this.view.containerEl.win ?? window;
    this.resizeFrame = win.requestAnimationFrame(() => {
      this.resizeFrame = 0;
      if (this.disposed) return;
      this.updateViewport(this.view);
      if (this.lower) this.updateViewport(this.lower);
    });
  }

  private updateViewport(view: SplitView): void {
    try {
      view.tree.infinityScroll.onResize();
    } catch (error) {
      console.error("Folder Limit Enhanced: could not update the file list", error);
    }
  }

  private restoreScroll(el: HTMLElement, target: number, win: Window): void {
    if (!(target > 0)) return;
    const deadline = performance.now() + RESTORE_TIMEOUT;
    let frame = 0;
    const cancel = (): void => {
      if (frame) win.cancelAnimationFrame(frame);
      frame = 0;
      el.removeEventListener("wheel", cancel);
      el.removeEventListener("pointerdown", cancel);
      el.removeEventListener("keydown", cancel);
      this.restoring.delete(cancel);
    };
    // A user scroll ends the restoration.
    el.addEventListener("wheel", cancel, { passive: true });
    el.addEventListener("pointerdown", cancel);
    el.addEventListener("keydown", cancel);
    this.restoring.add(cancel);
    const step = (): void => {
      frame = 0;
      if (!el.isConnected || this.disposed) return cancel();
      if (el.scrollTop !== target) el.scrollTop = target;
      if (Math.abs(el.scrollTop - target) < 1 || performance.now() > deadline) return cancel();
      frame = win.requestAnimationFrame(step);
    };
    step();
  }

  private paneBounds(): { top: number; space: number } | null {
    const lower = this.lower;
    const divider = this.dividerEl;
    if (!lower || !divider) return null;
    const top = this.view.navFileContainerEl.getBoundingClientRect().top;
    const bottom = lower.containerEl.getBoundingClientRect().bottom;
    return { top, space: bottom - top - divider.offsetHeight };
  }

  private ratioAt(upperHeight: number): number | null {
    const bounds = this.paneBounds();
    if (!bounds || bounds.space <= 0) return null;
    if (bounds.space < MIN_PANE_HEIGHT * 2) return DEFAULT_SPLIT_RATIO;
    const height = Math.min(bounds.space - MIN_PANE_HEIGHT, Math.max(MIN_PANE_HEIGHT, upperHeight));
    return clampRatio(height / bounds.space);
  }

  private onDividerPointerDown = (event: PointerEvent): void => {
    const divider = this.dividerEl;
    if (event.button !== 0 || !divider) return;
    event.preventDefault();
    divider.setPointerCapture(event.pointerId);
    divider.addClass("is-dragging");
    this.dragging = { pointerId: event.pointerId, offset: event.clientY - divider.getBoundingClientRect().top };
  };

  private onDividerPointerMove = (event: PointerEvent): void => {
    const drag = this.dragging;
    const bounds = this.paneBounds();
    if (!drag || drag.pointerId !== event.pointerId || !bounds) return;
    const ratio = this.ratioAt(event.clientY - drag.offset - bounds.top);
    if (ratio === null) return;
    this.host.state.ratio = ratio;
    this.applyRatio();
  };

  private onDividerPointerUp = (event: PointerEvent): void => {
    const drag = this.dragging;
    if (!drag || drag.pointerId !== event.pointerId) return;
    this.dragging = null;
    this.dividerEl?.removeClass("is-dragging");
    if (this.dividerEl?.hasPointerCapture(event.pointerId)) this.dividerEl.releasePointerCapture(event.pointerId);
    this.host.setRatio(this.host.state.ratio);
  };

  private onDividerDoubleClick = (event: MouseEvent): void => {
    event.preventDefault();
    this.host.setRatio(DEFAULT_SPLIT_RATIO);
  };

  private onDividerKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown" && event.key !== "Home") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Home") {
      this.host.setRatio(DEFAULT_SPLIT_RATIO);
      return;
    }
    const bounds = this.paneBounds();
    if (!bounds) return;
    const step = event.key === "ArrowUp" ? -24 : 24;
    const ratio = this.ratioAt(this.host.state.ratio * bounds.space + step);
    if (ratio !== null) this.host.setRatio(ratio);
  };
}

function expandedFolders(view: ExplorerView): string[] {
  const folders: string[] = [];
  for (const [path, item] of Object.entries(view.fileItems) as [string, FoldItem][]) {
    if (item.file instanceof TFolder && item.collapsed === false) folders.push(path);
  }
  return folders;
}
