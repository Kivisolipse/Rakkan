// Minimal runtime stub for the type-only `obsidian` package in Vitest tests.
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

export class Notice {
  constructor(public message: string) {}
}

export function loadMathJax(): Promise<void> {
  return Promise.resolve();
}

export function renderMath(_tex: string, _display: boolean): HTMLElement | null {
  return null;
}

export function finishRenderMath(): Promise<void> {
  return Promise.resolve();
}

export function getLanguage(): string {
  return "en";
}
