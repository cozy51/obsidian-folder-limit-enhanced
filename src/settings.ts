import { App, PluginSettingTab, Setting } from "obsidian";
import type FolderLimitEnhanced from "./main";

export type ButtonPosition = "both" | "top" | "bottom";

const BUTTON_POSITIONS: Record<ButtonPosition, string> = {
  both: "フォルダの先頭と末尾",
  top: "フォルダの先頭",
  bottom: "フォルダの末尾",
};

function validPosition(value: unknown): value is ButtonPosition {
  return typeof value === "string" && Object.hasOwn(BUTTON_POSITIONS, value);
}

export interface DisplaySettings {
  limit: number;
  limitRoot: boolean;
  showCount: boolean;
  showFolderCounts: boolean;
  includeSubfolders: boolean;
  showButton: boolean;
  buttonPosition: ButtonPosition;
  rememberExpanded: boolean;
}

export const DEFAULT_SETTINGS: DisplaySettings = {
  limit: 20,
  limitRoot: false,
  showCount: true,
  showFolderCounts: true,
  includeSubfolders: true,
  showButton: true,
  buttonPosition: "both",
  rememberExpanded: true,
};

/** 上下分割の表示状態。既存の設定項目とは独立して data.json の `split` に保存する。 */
export interface SplitState {
  enabled: boolean;
  /** 上側ペインが占める割合（0〜1）。 */
  ratio: number;
  upperScroll: number;
  lowerScroll: number;
  /** 下側ペインで標準の開閉により展開しているフォルダ。 */
  lowerFolds: string[];
  /** 下側ペインで件数制限を解除（全件表示）しているフォルダ。 */
  lowerExpanded: string[];
}

export const DEFAULT_SPLIT_RATIO = 0.5;
export const MIN_SPLIT_RATIO = 0.05;
export const MAX_SPLIT_RATIO = 0.95;

export function defaultSplitState(): SplitState {
  return {
    enabled: false, ratio: DEFAULT_SPLIT_RATIO, upperScroll: 0, lowerScroll: 0, lowerFolds: [], lowerExpanded: [],
  };
}

function paths(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((path): path is string => typeof path === "string" && path.length > 0)
    : [];
}

function scroll(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export function readSplitState(value: unknown): SplitState {
  const data = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const ratio = typeof data.ratio === "number" && Number.isFinite(data.ratio)
    ? Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, data.ratio))
    : DEFAULT_SPLIT_RATIO;
  return {
    enabled: data.enabled === true,
    ratio,
    upperScroll: scroll(data.upperScroll),
    lowerScroll: scroll(data.lowerScroll),
    lowerFolds: paths(data.lowerFolds),
    lowerExpanded: paths(data.lowerExpanded),
  };
}

export function validLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function readData(value: unknown): {
  settings: DisplaySettings;
  expanded: string[];
  split: SplitState;
} {
  const data = value && typeof value === "object"
    ? value as Record<string, unknown>
    : {};
  return {
    settings: {
      limit: validLimit(data.limit) ? data.limit : DEFAULT_SETTINGS.limit,
      limitRoot: typeof data.limitRoot === "boolean" ? data.limitRoot : DEFAULT_SETTINGS.limitRoot,
      showCount: typeof data.showCount === "boolean" ? data.showCount : DEFAULT_SETTINGS.showCount,
      showFolderCounts: typeof data.showFolderCounts === "boolean"
        ? data.showFolderCounts
        : DEFAULT_SETTINGS.showFolderCounts,
      includeSubfolders: typeof data.includeSubfolders === "boolean"
        ? data.includeSubfolders
        : DEFAULT_SETTINGS.includeSubfolders,
      showButton: typeof data.showButton === "boolean" ? data.showButton : DEFAULT_SETTINGS.showButton,
      buttonPosition: validPosition(data.buttonPosition) ? data.buttonPosition : DEFAULT_SETTINGS.buttonPosition,
      rememberExpanded: typeof data.rememberExpanded === "boolean"
        ? data.rememberExpanded
        : DEFAULT_SETTINGS.rememberExpanded,
    },
    expanded: paths(data.expanded),
    split: readSplitState(data.split),
  };
}

export class FolderLimitSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly owner: FolderLimitEnhanced) {
    super(app, owner);
  }

  display(): void {
    const { containerEl, owner } = this;
    const settings = owner.settings;
    containerEl.empty();

    new Setting(containerEl)
      .setName("表示件数")
      .setDesc("各フォルダに初期表示するファイル数。1以上の整数を入力してください。")
      .addText((text) => {
        text.inputEl.type = "number";
        text.inputEl.min = "1";
        text.inputEl.step = "1";
        text.setValue(String(settings.limit));
        text.inputEl.addEventListener("change", () => {
          const limit = text.inputEl.valueAsNumber;
          if (validLimit(limit)) owner.updateSettings({ limit });
          text.setValue(String(owner.settings.limit));
        });
      });

    new Setting(containerEl)
      .setName("Vault直下にも適用")
      .setDesc("オンの場合、Vaultのいちばん外側の階層にも表示件数の上限を適用します。オフの場合はすべて表示します。")
      .addToggle((toggle) => toggle.setValue(settings.limitRoot)
        .onChange((limitRoot) => owner.updateSettings({ limitRoot })));

    new Setting(containerEl)
      .setName("フォルダ名の横に件数を表示")
      .setDesc("Vaultが認識する直下ファイル数を表示します。一覧で非表示の拡張子も含みます。")
      .addToggle((toggle) => toggle.setValue(settings.showFolderCounts)
        .onChange((showFolderCounts) => owner.updateSettings({ showFolderCounts })));

    new Setting(containerEl)
      .setName("サブフォルダの件数も併記")
      .setDesc("直下のファイル数、配下を含むファイル総数、サブフォルダ数を併記します。オフの場合は直下のファイル数だけ表示します。")
      .addToggle((toggle) => toggle.setValue(settings.includeSubfolders)
        .onChange((includeSubfolders) => owner.updateSettings({ includeSubfolders })));

    new Setting(containerEl)
      .setName("残り件数を表示")
      .setDesc("省略中のボタンとフォルダメニューに残り件数を表示します。")
      .addToggle((toggle) => toggle.setValue(settings.showCount)
        .onChange((showCount) => owner.updateSettings({ showCount })));

    new Setting(containerEl)
      .setName("展開・省略ボタンを表示")
      .setDesc("オフの場合、フォルダの右クリックメニューから切り替えられます。")
      .addToggle((toggle) => toggle.setValue(settings.showButton)
        .onChange((showButton) => owner.updateSettings({ showButton })));

    new Setting(containerEl)
      .setName("ボタンの位置")
      .setDesc("展開・省略ボタンを表示する位置。先頭に置くと、末尾までスクロールせずに切り替えられます。")
      .addDropdown((dropdown) => dropdown.addOptions(BUTTON_POSITIONS)
        .setValue(settings.buttonPosition)
        .onChange((value) => {
          if (validPosition(value)) owner.updateSettings({ buttonPosition: value });
        }));

    new Setting(containerEl)
      .setName("展開状態を記憶")
      .setDesc("展開したフォルダを再起動後も復元します。オフの場合は現在のセッション内で保持します。")
      .addToggle((toggle) => toggle.setValue(settings.rememberExpanded)
        .onChange((rememberExpanded) => owner.updateSettings({ rememberExpanded })));

    if (owner.originalEnabled()) {
      containerEl.createEl("p", {
        text: "Folder Limit が有効です。このプラグインを使用するには、Folder Limit を無効にしてください。",
      });
    }
  }
}
