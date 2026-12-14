/** Persisted editor preferences (`Ctrl+,`) stored in localStorage. */

export const SETTINGS_STORAGE_KEY = 'spid3r.ide.settings.v1';

export interface IdeSettings {
  fontSize: number;
  tabSize: 2 | 4 | 8;
  insertSpaces: boolean;
  wordWrap: 'off' | 'on';
  minimap: boolean;
  lineNumbers: 'on' | 'off' | 'relative';
  stickyScroll: boolean;
  autoSave: 'off' | 'afterDelay';
  autoSaveDelayMs: number;
  formatOnSave: boolean;
  magicFixEnabled: boolean;
  codeSuggestionEnabled: boolean;
}

export const DEFAULT_SETTINGS: IdeSettings = {
  fontSize: 14,
  tabSize: 4,
  insertSpaces: true,
  wordWrap: 'off',
  minimap: true,
  lineNumbers: 'on',
  stickyScroll: true,
  autoSave: 'off',
  autoSaveDelayMs: 1000,
  formatOnSave: false,
  magicFixEnabled: true,
  codeSuggestionEnabled: true,
};

let runtimeMagicFixEnabled = true;
let runtimeCodeSuggestionEnabled = true;

export function isMagicFixEnabled(): boolean {
  return runtimeMagicFixEnabled;
}

export function setMagicFixEnabled(value: boolean): void {
  runtimeMagicFixEnabled = Boolean(value);
}

export function isCodeSuggestionEnabled(): boolean {
  return runtimeCodeSuggestionEnabled;
}

export function setCodeSuggestionEnabled(value: boolean): void {
  runtimeCodeSuggestionEnabled = Boolean(value);
}

export function normalizeIdeSettings(raw: unknown): IdeSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_SETTINGS };
  const r = raw as Record<string, unknown>;
  const fontSizeNum = Number(r.fontSize);
  const fontSize = Number.isFinite(fontSizeNum)
    ? Math.max(10, Math.min(28, Math.round(fontSizeNum)))
    : DEFAULT_SETTINGS.fontSize;
  const tabNum = Number(r.tabSize);
  const tabSize: 2 | 4 | 8 = tabNum === 2 || tabNum === 4 || tabNum === 8 ? tabNum : DEFAULT_SETTINGS.tabSize;
  const delayNum = Number(r.autoSaveDelayMs);
  const autoSaveDelayMs = Number.isFinite(delayNum)
    ? Math.max(300, Math.min(10000, Math.round(delayNum)))
    : DEFAULT_SETTINGS.autoSaveDelayMs;

  return {
    fontSize,
    tabSize,
    insertSpaces: typeof r.insertSpaces === 'boolean' ? r.insertSpaces : DEFAULT_SETTINGS.insertSpaces,
    wordWrap: r.wordWrap === 'on' || r.wordWrap === 'off' ? r.wordWrap : DEFAULT_SETTINGS.wordWrap,
    minimap: typeof r.minimap === 'boolean' ? r.minimap : DEFAULT_SETTINGS.minimap,
    lineNumbers:
      r.lineNumbers === 'on' || r.lineNumbers === 'off' || r.lineNumbers === 'relative'
        ? r.lineNumbers
        : DEFAULT_SETTINGS.lineNumbers,
    stickyScroll: typeof r.stickyScroll === 'boolean' ? r.stickyScroll : DEFAULT_SETTINGS.stickyScroll,
    autoSave: r.autoSave === 'afterDelay' || r.autoSave === 'off' ? r.autoSave : DEFAULT_SETTINGS.autoSave,
    autoSaveDelayMs,
    formatOnSave: typeof r.formatOnSave === 'boolean' ? r.formatOnSave : DEFAULT_SETTINGS.formatOnSave,
    magicFixEnabled:
      typeof r.magicFixEnabled === 'boolean' ? r.magicFixEnabled : DEFAULT_SETTINGS.magicFixEnabled,
    codeSuggestionEnabled:
      typeof r.codeSuggestionEnabled === 'boolean'
        ? r.codeSuggestionEnabled
        : DEFAULT_SETTINGS.codeSuggestionEnabled,
  };
}

export function loadIdeSettings(): IdeSettings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    const loaded = raw ? normalizeIdeSettings(JSON.parse(raw)) : { ...DEFAULT_SETTINGS };
    runtimeMagicFixEnabled = loaded.magicFixEnabled;
    runtimeCodeSuggestionEnabled = loaded.codeSuggestionEnabled;
    return loaded;
  } catch {
    runtimeMagicFixEnabled = DEFAULT_SETTINGS.magicFixEnabled;
    runtimeCodeSuggestionEnabled = DEFAULT_SETTINGS.codeSuggestionEnabled;
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveIdeSettings(settings: IdeSettings): void {
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(normalizeIdeSettings(settings)));
  } catch {
    /* ignore storage quota failures */
  }
}
