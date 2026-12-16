import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MarkdownPostProcessorContext } from "obsidian";
import type { StyleSettings } from "../src/cm6/resolve";
import { Parser } from "../src/core";
import { parseCached, processSection, stopCodeObservers, type ReadingDeps } from "../src/obsidian/reading";

const DEFAULT_STYLES: StyleSettings = {
  familyColors: true,
  aiStyle: "color",
  quoteStyle: "color",
  familyStyle: {},
  modelStyle: {},
  forceStyle: "",
  extraPrefixes: [],
  authors: {},
};

const deps: ReadingDeps = { styles: () => DEFAULT_STYLES };

// Minimal DOM shim matching Obsidian's HTMLElement/Text/Fragment extensions used by reading.ts.
class FakeNode {
  nodeType: number;
  parentNode: FakeElement | null = null;
  parentElement: FakeElement | null = null;
  childNodes: FakeNode[] = [];
  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 && i + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[i + 1] : null;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  remove() {
    if (!this.parentNode) return;
    const i = this.parentNode.childNodes.indexOf(this);
    if (i >= 0) this.parentNode.childNodes.splice(i, 1);
    this.parentNode = null;
    this.parentElement = null;
  }
  replaceWith(other: FakeNode) {
    if (!this.parentNode) return;
    const p = this.parentNode;
    const i = p.childNodes.indexOf(this);
    if (i < 0) return;
    if (other.nodeType === 11) {
      const kids = [...other.childNodes];
      other.childNodes.length = 0;
      for (const k of kids) {
        k.parentNode = p;
        k.parentElement = p;
      }
      p.childNodes.splice(i, 1, ...kids);
    } else {
      other.parentNode = p;
      other.parentElement = p;
      p.childNodes.splice(i, 1, other);
    }
    this.parentNode = null;
    this.parentElement = null;
  }
}

class FakeText extends FakeNode {
  data: string;
  constructor(data: string) {
    super(3);
    this.data = data;
  }
  get length(): number {
    return this.data.length;
  }
  override get textContent(): string {
    return this.data;
  }
  splitText(offset: number): FakeText {
    const tail = new FakeText(this.data.slice(offset));
    this.data = this.data.slice(0, offset);
    if (this.parentNode) {
      const i = this.parentNode.childNodes.indexOf(this);
      tail.parentNode = this.parentNode;
      tail.parentElement = this.parentElement;
      this.parentNode.childNodes.splice(i + 1, 0, tail);
    }
    return tail;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  classes = new Set<string>();
  attrs: Record<string, string> = {};
  cssProps: Record<string, string> = {};
  listeners: Array<{ type: string; fn: unknown; capture: boolean }> = [];
  doc = {
    createTreeWalker(root: FakeElement) {
      const texts: FakeText[] = [];
      const walk = (n: FakeNode) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 3) texts.push(c as FakeText);
          else walk(c);
        }
      };
      walk(root);
      let idx = 0;
      return {
        nextNode() {
          return idx < texts.length ? texts[idx++] : null;
        },
      };
    },
  };

  constructor(tagName: string) {
    super(1);
    this.tagName = tagName.toLowerCase();
  }
  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.remove();
    if (child.nodeType === 11) {
      const kids = [...child.childNodes];
      child.childNodes.length = 0;
      for (const k of kids) this.appendChild(k);
      return child;
    }
    child.parentNode = this;
    child.parentElement = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.remove();
    const i = this.childNodes.indexOf(ref);
    if (i < 0) return this.appendChild(child);
    child.parentNode = this;
    child.parentElement = this;
    this.childNodes.splice(i, 0, child);
    return child;
  }
  append(...items: Array<FakeNode | string>) {
    for (const it of items) {
      if (typeof it === "string") this.appendChild(new FakeText(it));
      else this.appendChild(it);
    }
  }
  empty() {
    for (const c of this.childNodes) {
      c.parentNode = null;
      c.parentElement = null;
    }
    this.childNodes.length = 0;
  }
  addClass(...cls: string[]) {
    for (const c of cls) for (const part of c.split(" ")) if (part) this.classes.add(part);
  }
  addClasses(cls: string[]) {
    for (const c of cls) if (c) this.classes.add(c);
  }
  removeClasses(cls: string[]) {
    for (const c of cls) this.classes.delete(c);
  }
  setCssProps(props: Record<string, string>) {
    Object.assign(this.cssProps, props);
  }
  addEventListener(type: string, fn: unknown, capture = false) {
    this.listeners.push({ type, fn, capture });
  }
  contains(other: FakeNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  matches(selector: string): boolean {
    for (const raw of selector.split(",")) {
      const s = raw.trim();
      if (!s) continue;
      if (s.startsWith(".")) {
        const parts = s.slice(1).split(".");
        if (parts.every((p) => this.classes.has(p))) return true;
      } else if (s === this.tagName) {
        return true;
      }
    }
    return false;
  }
  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelector(selector: string): FakeElement | null {
    for (const c of this.childNodes) {
      if (c.nodeType === 1) {
        const e = c as FakeElement;
        if (e.matches(selector)) return e;
        const found = e.querySelector(selector);
        if (found) return found;
      }
    }
    return null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeElement) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 1) {
          const e = c as FakeElement;
          if (e.matches(selector)) out.push(e);
          walk(e);
        }
      }
    };
    walk(this);
    return out;
  }
}

class FakeFragment extends FakeNode {
  constructor() {
    super(11);
  }
  append(...items: Array<FakeNode | string>) {
    for (const it of items) {
      const node = typeof it === "string" ? new FakeText(it) : it;
      node.parentNode = this as unknown as FakeElement;
      this.childNodes.push(node);
    }
  }
  createSpan(opts: { cls?: string; text?: string; attr?: Record<string, string> }) {
    const s = new FakeElement("span");
    if (opts.cls) s.addClass(opts.cls);
    if (opts.attr) Object.assign(s.attrs, opts.attr);
    if (opts.text) s.appendChild(new FakeText(opts.text));
    s.parentNode = this as unknown as FakeElement;
    this.childNodes.push(s);
    return s;
  }
}

let observerCallbacks: Array<() => void> = [];
let disconnectCount = 0;

class FakeMutationObserver {
  private cb: () => void;
  constructor(cb: () => void) {
    this.cb = cb;
  }
  observe() {
    observerCallbacks.push(this.cb);
  }
  disconnect() {
    disconnectCount++;
  }
}

function makeCtx(text: string, lineStart: number, lineEnd: number, withAddChild = false): MarkdownPostProcessorContext {
  return {
    getSectionInfo: () => ({ text, lineStart, lineEnd }),
    ...(withAddChild ? { addChild: () => undefined } : {}),
  } as unknown as MarkdownPostProcessorContext;
}

describe("reading view post-processor", () => {
  const savedGlobals: Record<string, unknown> = {};

  beforeEach(() => {
    observerCallbacks = [];
    disconnectCount = 0;
    const g = globalThis as Record<string, unknown>;
    for (const k of ["Node", "NodeFilter", "MutationObserver", "createSpan", "createFragment"]) {
      savedGlobals[k] = g[k];
    }
    g.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
    g.NodeFilter = { SHOW_TEXT: 4 };
    g.MutationObserver = FakeMutationObserver;
    g.createSpan = (opts: { cls?: string; text?: string; attr?: Record<string, string> } = {}) => {
      const s = new FakeElement("span");
      if (opts.cls) s.addClass(opts.cls);
      if (opts.attr) Object.assign(s.attrs, opts.attr);
      if (opts.text) s.appendChild(new FakeText(opts.text));
      return s;
    };
    g.createFragment = () => new FakeFragment();
  });

  afterEach(() => {
    stopCodeObservers();
    const g = globalThis as Record<string, unknown>;
    for (const [k, v] of Object.entries(savedGlobals)) {
      if (v === undefined) delete g[k];
      else g[k] = v;
    }
    vi.restoreAllMocks();
  });

  it("strips inline AI markers and wraps AI prose in spans", () => {
    const text = "Human &&AI words&& tail.";
    const el = new FakeElement("div");
    const p = new FakeElement("p");
    p.appendChild(new FakeText(text));
    el.appendChild(p);

    processSection(el as unknown as HTMLElement, makeCtx(text, 0, 0), deps);

    expect(p.textContent).toBe("Human AI words tail.");
    const spans = p.querySelectorAll("span");
    expect(spans).toHaveLength(1);
    expect(spans[0].textContent).toBe("AI words");
    expect(spans[0].classes.has("rk-ai")).toBe(true);
    expect(spans[0].attrs["aria-label"]).toBeTruthy();
  });

  it("removes single-line block-open and block-close sections and styles AI block prose", () => {
    const text = "&& Claude\nAI line with @@x@@ and @@human edit@@.\n&&";

    const openEl = new FakeElement("div");
    const openP = new FakeElement("p");
    openP.appendChild(new FakeText("&& Claude"));
    openEl.appendChild(openP);
    processSection(openEl as unknown as HTMLElement, makeCtx(text, 0, 0), deps);
    expect(openEl.classes.has("rk-block-line")).toBe(true);
    expect(openEl.classes.has("rk-done")).toBe(true);
    expect(openEl.childNodes).toHaveLength(0);

    const bodyEl = new FakeElement("div");
    const bodyP = new FakeElement("p");
    bodyP.appendChild(new FakeText("AI line with @@x@@ and @@human edit@@."));
    bodyEl.appendChild(bodyP);
    processSection(bodyEl as unknown as HTMLElement, makeCtx(text, 1, 1), deps);
    expect(bodyEl.classes.has("rk-in-block")).toBe(true);
    expect(bodyP.textContent).toBe("AI line with x and human edit.");
    const dotSpan = bodyP.querySelector(".rk-island-dot");
    expect(dotSpan?.textContent).toBe("x");
    const islands = bodyP.querySelectorAll(".rk-island");
    expect(islands.map((s) => s.textContent)).toEqual(["x", "human edit"]);

    const closeEl = new FakeElement("div");
    const closeP = new FakeElement("p");
    closeP.appendChild(new FakeText("&&"));
    closeEl.appendChild(closeP);
    processSection(closeEl as unknown as HTMLElement, makeCtx(text, 2, 2), deps);
    expect(closeEl.classes.has("rk-block-line")).toBe(true);
    expect(closeEl.classes.has("rk-done")).toBe(true);
    expect(closeEl.childNodes).toHaveLength(0);
  });

  it("does not treat a multi-line section starting on a block-open line as a lone block-line", () => {
    const text = "&& Claude\nAI body text\n&&";
    const el = new FakeElement("div");
    const p = new FakeElement("p");
    p.appendChild(new FakeText("AI body text"));
    el.appendChild(p);

    processSection(el as unknown as HTMLElement, makeCtx(text, 0, 1), deps);

    expect(el.classes.has("rk-block-line")).toBe(false);
    expect(el.classes.has("rk-in-block")).toBe(true);
    expect(p.textContent).toBe("AI body text");
  });

  it("preserves escaped markers as literal text while styling unescaped markers", () => {
    const text = "Literal \\&& and &&real AI&& here.";
    const el = new FakeElement("div");
    const p = new FakeElement("p");
    // Markdown rendering removes the backslash before `&&`.
    p.appendChild(new FakeText("Literal && and &&real AI&& here."));
    el.appendChild(p);

    processSection(el as unknown as HTMLElement, makeCtx(text, 0, 0), deps);

    expect(p.textContent).toBe("Literal && and real AI here.");
    const spans = p.querySelectorAll("span");
    expect(spans).toHaveLength(1);
    expect(spans[0].textContent).toBe("real AI");
    expect(spans[0].classes.has("rk-ai")).toBe(true);
  });

  it("strips trailing [@key] in cited blockquotes and distributes ranges across multiple nodes and atomic elements", () => {
    const text = "> Quoted text with `code` inside\n> [@ref1]\n\n@ref1: Author, Book";
    const el = new FakeElement("div");
    const bq = new FakeElement("blockquote");
    const p = new FakeElement("p");
    p.appendChild(new FakeText("Quoted text with "));
    const code = new FakeElement("code");
    code.appendChild(new FakeText("code"));
    p.appendChild(code);
    p.appendChild(new FakeText(" inside\n[@ref1]"));
    bq.appendChild(p);
    el.appendChild(bq);

    processSection(el as unknown as HTMLElement, makeCtx(text, 0, 1), deps);

    expect(p.textContent).toBe("Quoted text with code inside\n");
    expect(code.classes.has("rk-quote")).toBe(true);
    const quoteSpans = p.querySelectorAll(".rk-quote");
    // Two text spans + the atomic <code> element.
    expect(quoteSpans.length).toBeGreaterThanOrEqual(3);
  });

  it("renders code islands in declared fenced code blocks and re-applies on mutation", () => {
    const text = "&& Claude\n```ts @@\nconst a = @@1@@;\nconst b = @@2@@;\n```\n&&";
    const el = new FakeElement("div");
    const pre = new FakeElement("pre");
    const code = new FakeElement("code");
    code.appendChild(new FakeText("const a = @@1@@;\nconst b = @@2@@;"));
    pre.appendChild(code);
    el.appendChild(pre);

    processSection(el as unknown as HTMLElement, makeCtx(text, 1, 4, true), deps);

    expect(el.classes.has("rk-in-block")).toBe(true);
    expect(pre.classes.has("rk-code")).toBe(true);
    expect(pre.listeners.some((l) => l.type === "click" && l.capture)).toBe(true);
    expect(code.classes.has("rk-code-text")).toBe(true);
    expect(code.textContent).toBe("const a = 1;\nconst b = 2;");
    expect(code.querySelectorAll(".rk-code-island").map((s) => s.textContent)).toEqual(["1", "2"]);

    // Simulate Obsidian syntax highlighter replacing code children with already-stripped plain text.
    code.empty();
    code.appendChild(new FakeText("const a = 1;\nconst b = 2;"));
    expect(observerCallbacks.length).toBe(1);
    observerCallbacks[0]();
    expect(code.textContent).toBe("const a = 1;\nconst b = 2;");
    expect(code.querySelectorAll(".rk-code-island").map((s) => s.textContent)).toEqual(["1", "2"]);

    stopCodeObservers();
    expect(disconnectCount).toBeGreaterThan(0);
  });

  it("caches up to 16 distinct notes in parseCached with LRU eviction", () => {
    const parseSpy = vi.spyOn(Parser.prototype, "parse");
    const notes = Array.from({ length: 16 }, (_, i) => `Unique note content #${i} &&AI ${i}&&`);

    // Fill all 16 slots.
    const firstResults = notes.map((n) => parseCached(n));
    expect(parseSpy).toHaveBeenCalledTimes(16);

    // Alternating accesses across all 16 entries hit cache with zero re-parses.
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < notes.length; i++) {
        expect(parseCached(notes[i])).toBe(firstResults[i]);
      }
    }
    expect(parseSpy).toHaveBeenCalledTimes(16);

    // Refresh note[0] so note[1] becomes the least-recently-used entry.
    expect(parseCached(notes[0])).toBe(firstResults[0]);

    // Insert a 17th distinct note: should evict note[1], keeping note[0].
    const extra = "Unique note content #16 (overflow)";
    const extraRes = parseCached(extra);
    expect(parseSpy).toHaveBeenCalledTimes(17);

    // note[0] and extra are still cached.
    expect(parseCached(notes[0])).toBe(firstResults[0]);
    expect(parseCached(extra)).toBe(extraRes);
    expect(parseSpy).toHaveBeenCalledTimes(17);

    // note[1] was evicted and must be re-parsed.
    const reparsed1 = parseCached(notes[1]);
    expect(reparsed1).not.toBe(firstResults[1]);
    expect(parseSpy).toHaveBeenCalledTimes(18);

    // Empty string key works and is cached cleanly.
    const empty1 = parseCached("");
    const empty2 = parseCached("");
    expect(empty2).toBe(empty1);
    expect(parseSpy).toHaveBeenCalledTimes(19);
  });
});
