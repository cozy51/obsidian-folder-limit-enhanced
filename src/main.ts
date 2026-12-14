import { debounce, Notice, Plugin, TFolder, type EventRef, type View } from "obsidian";
import { actionLabel, Explorer, type ExplorerHost, type ToggleRow } from "./explorer";
import { countFolderTree, type FolderCounts } from "./folder-counts";
import { splitStrings } from "./i18n";
import {
  DEFAULT_SETTINGS, DEFAULT_SPLIT_RATIO, defaultSplitState, FolderLimitSettingTab, readData,
  type DisplaySettings, type SplitState,
} from "./settings";
import { clampRatio, SplitPane, type SplitHost } from "./split";

interface CommunityPlugins {
  enabledPlugins?: Set<string>;
  on?(name: "changed", callback: () => void): EventRef;
}

export default class FolderLimitEnhanced extends Plugin {
  settings = { ...DEFAULT_SETTINGS };
  private readonly expanded = new Set<string>();
  /** 下側ペインで件数制限を解除しているフォルダ。上側とは独立して管理する。 */
  private readonly lowerExpanded = new Set<string>();
  private readonly explorers = new Map<View, Explorer>();
  private readonly splits = new Map<View, SplitPane>();
  private splitState: SplitState = defaultSplitState();
  private folderCounts?: WeakMap<TFolder, FolderCounts>;
  private active = false;
  private conflictReported = false;
  private conflictAtLastSync = false;
  private saves = Promise.resolve();
  private readonly requestSplitSave = debounce(() => this.persist(), 1000, true);

  async onload(): Promise<void> {
    const data = readData(await this.loadData());
    this.settings = data.settings;
    this.splitState = data.split;
    if (this.settings.rememberExpanded) {
      for (const path of data.expanded) this.expanded.add(path);
      for (const path of data.split.lowerExpanded) this.lowerExpanded.add(path);
    }

    this.active = true;
    this.addSettingTab(new FolderLimitSettingTab(this.app, this));
    this.addSplitCommands();
    const { workspace, vault } = this.app;
    workspace.onLayoutReady(() => this.syncExplorers());
    this.registerEvent(workspace.on("layout-change", () => this.syncExplorers()));
    this.registerEvent(workspace.on("active-leaf-change", () => this.syncExplorers()));
    const plugins = this.communityPlugins();
    if (typeof plugins?.on === "function") {
      this.registerEvent(plugins.on("changed", () => this.syncExplorers()));
    }
    this.registerEvent(workspace.on("file-menu", (menu, file, source) => {
      if (source !== "file-explorer-context-menu" || this.settings.showButton
        || this.originalEnabled() || !(file instanceof TFolder)) return;
      // A menu opened in the lower pane toggles the lower pane's own state.
      const lowerPane = [...this.splits.values()].find((split) => split.menuFromLower);
      const explorers = lowerPane ? [lowerPane.lowerExplorer] : [...this.explorers.values()];
      const expanded = lowerPane ? this.lowerExpanded : this.expanded;
      for (const explorer of explorers) {
        const remaining = explorer?.remaining(file);
        if (!remaining) continue;
        menu.addItem((item) => item
          .setTitle(actionLabel(this.settings, expanded.has(file.path), remaining))
          .onClick(() => {
            if (lowerPane) this.setLowerExpanded(file, !this.lowerExpanded.has(file.path));
            else this.setExpanded(file, !this.expanded.has(file.path));
          }));
        break;
      }
    }));

    this.registerEvent(vault.on("create", () => { this.folderCounts = undefined; }));
    this.registerEvent(vault.on("rename", (file, oldPath) => {
      this.folderCounts = undefined;
      if (file instanceof TFolder) this.moveExpandedPaths(oldPath, file.path);
    }));
    this.registerEvent(vault.on("delete", (file) => {
      this.folderCounts = undefined;
      if (!(file instanceof TFolder)) return;
      for (const explorer of this.allExplorers()) explorer.forgetFolder(file.path);
      this.moveExpandedPaths(file.path);
    }));
  }

  onunload(): void {
    this.active = false;
    // Keep the latest scroll positions and folds of a split explorer.
    this.requestSplitSave.run();
    for (const split of this.splits.values()) split.dispose();
    this.splits.clear();
    for (const explorer of this.explorers.values()) explorer.dispose();
    this.explorers.clear();
  }

  originalEnabled(): boolean {
    return this.communityPlugins()?.enabledPlugins?.has?.("folder-limit") === true;
  }

  updateSettings(changes: Partial<DisplaySettings>): void {
    this.settings = { ...this.settings, ...changes };
    for (const explorer of this.allExplorers()) explorer.refresh();
    this.persist();
  }

  /** 上下分割の切り替え。新しく分割すると、下側は上側と同じ位置から表示する。 */
  toggleSplit(): void {
    if (!this.active) return;
    if (!this.splits.size && this.app.workspace.getLeavesOfType("file-explorer").length) {
      // The built-in explorer has an internal structure this version cannot split.
      new Notice(splitStrings().unsupported);
      return;
    }
    const state = this.splitState;
    state.enabled = !state.enabled;
    if (state.enabled) {
      const first = this.splits.values().next().value;
      state.lowerFolds = first ? first.upperFolds() : [];
      this.lowerExpanded.clear();
      for (const path of this.expanded) this.lowerExpanded.add(path);
    }
    for (const split of this.splits.values()) split.sync(true);
    this.requestSplitSave.cancel();
    this.persist();
  }

  setSplitRatio(ratio: number): void {
    if (!this.active) return;
    this.splitState.ratio = clampRatio(ratio);
    for (const split of this.splits.values()) split.sync(false);
    this.requestSplitSave();
  }

  private addSplitCommands(): void {
    const strings = splitStrings();
    this.addCommand({
      id: "toggle-split-explorer",
      name: strings.toggleSplit,
      callback: () => this.toggleSplit(),
    });
    this.addCommand({
      id: "reset-split-ratio",
      name: strings.resetRatio,
      checkCallback: (checking) => {
        if (!this.splitState.enabled) return false;
        if (!checking) this.setSplitRatio(DEFAULT_SPLIT_RATIO);
        return true;
      },
    });
  }

  private *allExplorers(): Generator<Explorer> {
    yield* this.explorers.values();
    for (const split of this.splits.values()) {
      if (split.lowerExplorer) yield split.lowerExplorer;
    }
  }

  private explorerHost(
    expanded: Set<string>, setExpanded: ExplorerHost["setExpanded"],
  ): ExplorerHost {
    return {
      settings: () => this.settings,
      folderCounts: (folder) => {
        this.folderCounts ??= countFolderTree(this.app.vault.getRoot());
        return this.folderCounts.get(folder);
      },
      suspended: () => this.suspended(),
      expanded: (path) => expanded.has(path),
      setExpanded,
    };
  }

  private splitHost(): SplitHost {
    const plugin = this;
    const strings = splitStrings();
    const lowerExplorerHost = this.explorerHost(this.lowerExpanded,
      (folder, expanded, focus) => this.setLowerExpanded(folder, expanded, focus));
    return {
      get state() {
        return plugin.splitState;
      },
      strings,
      lowerExplorerHost,
      toggle: () => this.toggleSplit(),
      setRatio: (ratio) => this.setSplitRatio(ratio),
      requestSave: () => this.requestSplitSave(),
    };
  }

  private syncExplorers(): void {
    if (!this.active || !this.app.workspace.layoutReady) return;
    const conflict = this.suspended();
    if (this.conflictAtLastSync !== conflict) {
      this.conflictAtLastSync = conflict;
      for (const explorer of this.allExplorers()) explorer.refresh();
    }

    const views = new Set(this.app.workspace.getLeavesOfType("file-explorer").map((leaf) => leaf.view));
    for (const [view, split] of this.splits) {
      if (!views.has(view)) {
        split.dispose();
        this.splits.delete(view);
      }
    }
    for (const [view, explorer] of this.explorers) {
      if (!views.has(view)) {
        explorer.dispose();
        this.explorers.delete(view);
      }
    }
    for (const view of views) {
      if (!this.explorers.has(view)) {
        const explorer = Explorer.attach(view, this.explorerHost(this.expanded,
          (folder, expanded, focus) => this.setExpanded(folder, expanded, focus)));
        if (explorer) this.explorers.set(view, explorer);
      }
      if (!this.splits.has(view)) {
        const split = SplitPane.attach(view, this.splitHost());
        if (split) {
          this.splits.set(view, split);
          // After a restart, restore the saved positions instead of mirroring the upper pane.
          split.sync(false);
        }
      }
    }
  }

  private communityPlugins(): CommunityPlugins | undefined {
    // The community-plugin manager has no public API for querying enabled IDs.
    return (this.app as unknown as { plugins?: CommunityPlugins }).plugins;
  }

  private suspended(): boolean {
    const conflict = this.originalEnabled();
    if (conflict && !this.conflictReported) {
      new Notice("Folder Limit Enhanced は表示制限を停止しました。使用するには元の Folder Limit を無効にしてください。");
    }
    this.conflictReported = conflict;
    return conflict;
  }

  private setExpanded(folder: TFolder, expanded: boolean, focus?: ToggleRow): void {
    if (!this.active || this.suspended()) return;
    if (expanded) this.expanded.add(folder.path);
    else this.expanded.delete(folder.path);
    for (const explorer of this.explorers.values()) explorer.updateFolder(folder, focus);
    if (this.settings.rememberExpanded) this.persist();
  }

  private setLowerExpanded(folder: TFolder, expanded: boolean, focus?: ToggleRow): void {
    if (!this.active || this.suspended()) return;
    if (expanded) this.lowerExpanded.add(folder.path);
    else this.lowerExpanded.delete(folder.path);
    for (const split of this.splits.values()) split.lowerExplorer?.updateFolder(folder, focus);
    if (this.settings.rememberExpanded) this.persist();
  }

  private moveExpandedPaths(oldPath: string, newPath?: string): void {
    let changed = false;
    for (const set of [this.expanded, this.lowerExpanded]) {
      const paths = [...set].filter((path) => path === oldPath || path.startsWith(oldPath + "/"));
      for (const path of paths) {
        set.delete(path);
        if (newPath) set.add(newPath + path.slice(oldPath.length));
        changed = true;
      }
    }
    if (changed && this.settings.rememberExpanded) this.persist();
  }

  private persist(): void {
    const remember = this.settings.rememberExpanded;
    const snapshot = {
      ...this.settings,
      expanded: remember ? [...this.expanded] : [],
      split: {
        ...this.splitState,
        lowerFolds: [...this.splitState.lowerFolds],
        lowerExpanded: remember ? [...this.lowerExpanded] : [],
      },
    };
    this.saves = this.saves.then(() => this.saveData(snapshot)).catch((error: unknown) => {
      console.error("Folder Limit Enhanced: could not save settings", error);
      if (this.active) new Notice("Folder Limit Enhanced の設定を保存できませんでした。");
    });
  }
}
