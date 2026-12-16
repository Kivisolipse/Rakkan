// Minimal runtime stub for the type-only `obsidian` package when running unit tests in Vitest.
export class Component {
  load() {}
  unload() {}
}
export class MarkdownRenderChild extends Component {
  containerEl: HTMLElement;
  private cleanups: Array<() => void> = [];
  constructor(el: HTMLElement) {
    super();
    this.containerEl = el;
  }
  register(cb: () => void) {
    this.cleanups.push(cb);
  }
  override unload() {
    for (const cb of this.cleanups) cb();
  }
}
export class Notice {
  constructor(public message = "", _timeout?: number) {}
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
export function loadMathJax(): Promise<void> {
  return Promise.resolve();
}
export function renderMath(_tex: string, _display: boolean): HTMLElement | null {
  return null;
}
export function finishRenderMath(): Promise<void> {
  return Promise.resolve();
}
export const getLanguage = () => "en";
export const normalizePath = (p: string) => p;
export const requireApiVersion = () => false;
