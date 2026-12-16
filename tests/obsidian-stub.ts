// Minimal runtime stub for the type-only `obsidian` package when running unit tests in Vitest.
export class Component {
  load() {}
  unload() {}
}
export class MarkdownView {}
export class Notice {
  constructor(_msg?: string, _timeout?: number) {}
  hide() {}
}
export class Modal {
  constructor(_app?: unknown) {}
}
export class FuzzySuggestModal extends Modal {}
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
export const Platform = { isDesktopApp: false };
export const getLanguage = () => "en";
export const normalizePath = (p: string) => p;
export const requireApiVersion = () => false;
export const setIcon = () => {};
export const setTooltip = () => {};
