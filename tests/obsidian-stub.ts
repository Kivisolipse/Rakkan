// Minimal runtime stub for the type-only `obsidian` package when running unit tests in Vitest.
export class Component {
  load() {}
  unload() {}
}

export class MarkdownRenderChild {
  containerEl: HTMLElement;
  private cleanups: Array<() => void> = [];
  constructor(el: HTMLElement) {
    this.containerEl = el;
  }
  register(cb: () => void) {
    this.cleanups.push(cb);
  }
  unload() {
    for (const cb of this.cleanups) cb();
  }
}

export class MarkdownView {}

export class Notice {
  message: string;
  constructor(msg = "", _timeout?: number) {
    this.message = msg;
  }
  hide() {}
}

export class Modal {
  app: unknown;
  constructor(app?: unknown) {
    this.app = app;
  }
}

export class SuggestModal<T = unknown> extends Modal {
  limit = 100;
  emptyStateText = "";
  inputEl = { value: "", dispatchEvent: () => true };
  scope = { register: () => {} };

  setPlaceholder(_placeholder: string) {}
  setInstructions(_instructions: unknown[]) {}
  selectActiveSuggestion(_evt: unknown) {}
  onOpen() {}
  onClose() {}
  getSuggestions(_query: string): T[] | Promise<T[]> {
    return [];
  }
}

export class FuzzySuggestModal<T = unknown> extends SuggestModal<T> {}

export class EditorSuggest<T = unknown> {
  app: unknown;
  constructor(app?: unknown) {
    this.app = app;
  }
  getSuggestions(_ctx: unknown): T[] | Promise<T[]> {
    return [];
  }
}

export class PluginSettingTab {
  constructor(_app?: unknown, _plugin?: unknown) {}
}

export class Setting {}

export class TFile {
  path = "note.md";
  basename = "note";
  parent = { path: "/" };
}

export const MarkdownRenderer = {
  render: async (_app: unknown, _md: string, el: { innerHTML: string }) => {
    el.innerHTML = "<p>hello</p>";
  },
};

export const Platform = {
  isDesktopApp: false,
  isMacOS: false,
};

export const Keymap = {
  isModEvent: () => false,
};

export const getLanguage = () => "en";
export const normalizePath = (p: string) => p;
export const requireApiVersion = () => false;
export function setIcon() {}
export function setTooltip() {}
export function loadMathJax(): Promise<void> {
  return Promise.resolve();
}
export function renderMath(_tex: string, _display: boolean): HTMLElement | null {
  return null;
}
export function finishRenderMath(): Promise<void> {
  return Promise.resolve();
}
