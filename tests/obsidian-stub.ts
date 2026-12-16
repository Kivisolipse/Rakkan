// Minimal runtime stub for the type-only `obsidian` package when running unit tests in Vitest.
export class Component {
  load() {}
  unload() {}
}
export class Notice {
  constructor(_msg?: string, _timeout?: number) {}
  hide() {}
}
export class Modal {
  constructor(_app?: unknown) {}
}
export class SuggestModal<T> extends Modal {
  app: unknown;
  limit = 100;
  emptyStateText = "";
  inputEl = { value: "", dispatchEvent: () => true };
  scope = { register: () => {} };

  constructor(app: unknown) {
    super(app);
    this.app = app;
  }

  setPlaceholder(_placeholder: string) {}
  setInstructions(_instructions: unknown[]) {}
  selectActiveSuggestion(_evt: unknown) {}
  onOpen() {}
  onClose() {}
  getSuggestions(_query: string): T[] | Promise<T[]> {
    return [];
  }
}
export class FuzzySuggestModal extends Modal {}
export class MarkdownView {}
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
export const Platform = { isDesktopApp: false, isMacOS: false };
export const Keymap = { isModEvent: () => false };
export const getLanguage = () => "en";
export const normalizePath = (p: string) => p;
export const requireApiVersion = () => false;
