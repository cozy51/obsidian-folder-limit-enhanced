import { getLanguage } from "obsidian";

const STRINGS = {
  en: {
    toggleSplit: "Toggle Split Explorer",
    resetRatio: "Reset Split Ratio",
    splitOn: "Split file explorer",
    splitOff: "Unsplit file explorer",
    divider: "Drag to resize. Double-click to reset to 50:50.",
    unsupported: "Folder Limit Enhanced: the split view is not available in this version of Obsidian.",
  },
  ja: {
    toggleSplit: "上下分割の切り替え (Toggle Split Explorer)",
    resetRatio: "分割比率のリセット (Reset Split Ratio)",
    splitOn: "ファイル一覧を上下に分割",
    splitOff: "上下分割を解除",
    divider: "ドラッグで高さを変更。ダブルクリックで50:50に戻します。",
    unsupported: "Folder Limit Enhanced: このバージョンのObsidianでは上下分割を利用できません。",
  },
} as const;

export type SplitStrings = { readonly [K in keyof typeof STRINGS.en]: string };

/** Obsidianの表示言語に合わせた分割機能の文言。日本語以外は英語を使う。 */
export function splitStrings(): SplitStrings {
  let language = "en";
  try {
    language = getLanguage();
  } catch {
    // getLanguage is available from Obsidian 1.8. Fall back to English.
  }
  return language.toLowerCase().startsWith("ja") ? STRINGS.ja : STRINGS.en;
}
