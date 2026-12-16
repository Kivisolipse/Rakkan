// Regression tests for clarifyOptions parse reuse, scoped refusal classification,
// streaming sameOutside edge cases, and clarifyAtCursor precomputed Change reuse.

import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { App } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseField } from "../src/cm6/editor";
import { clarifyOptions, clarifyQuote, insertQuote, parse, Parser, quoteAt, quotesOf, type Clarification } from "../src/core";

const notices: string[] = [];
let activeModal: { choose: (how: Clarification) => void } | null = null;

vi.mock("obsidian", () => ({
  Notice: class Notice {
    constructor(message: string) {
      notices.push(message);
    }
  },
  SuggestModal: class SuggestModal<T> {
    constructor(public app: unknown) {}
    setPlaceholder(_placeholder: string) {}
    open() {
      activeModal = {
        choose: (how: Clarification) => this.onChooseSuggestion(how as unknown as T),
      };
    }
    onChooseSuggestion(_item: T) {}
  },
}));

import { clarifyAtCursor } from "../src/obsidian/clarify";

function makeView(doc: string) {
  const cursor = Math.max(0, doc.indexOf("|"));
  const text = doc.replace("|", "");
  const dispatched: TransactionSpec[] = [];
  const v = {
    state: EditorState.create({ doc: text, selection: EditorSelection.cursor(cursor), extensions: [parseField] }),
    dispatch(...specs: TransactionSpec[]) {
      dispatched.push(...specs);
      v.state = v.state.update(...specs).state;
    },
  };
  return { view: v as unknown as EditorView & { state: EditorState }, dispatched };
}

afterEach(() => {
  vi.restoreAllMocks();
  notices.length = 0;
  activeModal = null;
});

describe("clarifyOptions parse counts and Parser scoping", () => {
  it("parses at most 3 candidates outside AI regions, 0 baseline parses, with one shared Parser", () => {
    const text = "前文\n\n我引「原话」[@x]\n\n后文";
    const r = parse(text);
    const q = quoteAt(r, text.indexOf("原话"))!;

    const spy = vi.spyOn(Parser.prototype, "parse");
    const res = clarifyOptions(r, q);

    expect(res.choices.map((c) => c.how)).toEqual(["confirm", "ai", "remove"]);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(new Set(spy.mock.instances).size).toBe(1);
  });

  it("parses at most 4 candidates inside AI regions, 0 baseline parses, with a fresh Parser per call", () => {
    const text = "前&&@@「@@模型的话@@」[@x]@@&&后";
    const r = parse(text);
    const q = quoteAt(r, text.indexOf("模型"))!;

    const spy = vi.spyOn(Parser.prototype, "parse");
    const first = clarifyOptions(r, q);
    const firstInstances = new Set(spy.mock.instances);
    expect(first.choices.map((c) => c.how)).toEqual(["confirm", "ai", "remove", "human"]);
    expect(spy).toHaveBeenCalledTimes(4);
    expect(firstInstances.size).toBe(1);
    // Every candidate rewrites this mixed quote, so baseline text is never reparsed.
    expect(spy.mock.calls.every(([arg]) => arg !== r.text)).toBe(true);

    spy.mockClear();
    const second = clarifyOptions(r, q);
    const secondInstances = new Set(spy.mock.instances);
    expect(second.choices.map((c) => c.how)).toEqual(["confirm", "ai", "remove", "human"]);
    expect(secondInstances.size).toBe(1);
    expect([...secondInstances][0]).not.toBe([...firstInstances][0]);
  });
});

describe("refusal classification scoping", () => {
  it("classifies refusal using only lines first..last, ignoring unpaired markers on distant lines", () => {
    const filler = Array.from({ length: 400 }, (_, i) => `第 ${i} 行普通文字`).join("\n");
    const text = `「「」[@x]话」[@m]\n${filler}\n这里有一个不成对的 && 标记`;
    const r = parse(text);
    const q = quotesOf(r).find((x) => text.slice(x.from, x.to) === "「」[@x]")!;

    const res = clarifyOptions(r, q);
    expect(res.choices).toEqual([]);
    expect(res.refusal).toBe("other");
  });

  it("detects an unpaired marker on the quote's own line without scanning unrelated lines", () => {
    const filler = Array.from({ length: 400 }, (_, i) => `第 ${i} 行普通文字`).join("\n");
    const text = `${filler}\n@@“@@&&@@” [@x]模型@@&&\n${filler}`;
    const r = parse(text);
    const q = quotesOf(r).find((x) => text.slice(x.from, x.to) === "“@@&&@@” [@x]")!;

    const res = clarifyOptions(r, q);
    expect(res.choices).toEqual([]);
    expect(res.refusal).toBe("unpaired-marker");
  });
});

describe("streaming sameOutside edge cases", () => {
  it("handles quotes at the very start, very end, or spanning the entire document", () => {
    for (const text of ["「原话」[@x]", "「原话」[@x]后文", "前文「原话」[@x]"]) {
      const r = parse(text);
      const q = quoteAt(r, text.indexOf("原话"))!;
      const res = clarifyOptions(r, q);
      expect(res.choices.map((c) => c.how)).toEqual(["confirm", "ai", "remove"]);
    }
  });

  it("preserves escaped marker backslashes and Unicode whitespace rules", () => {
    const text = "\\&&前\u3000「原\u00a0话」[@x]\u3000后\\@@";
    const r = parse(text);
    const q = quoteAt(r, text.indexOf("原"))!;
    const c = clarifyQuote(r, q, "ai");
    expect(c).not.toBeNull();
    const after = text.slice(0, c!.from) + c!.insert + text.slice(c!.to);
    expect(after).toBe("\\&&前\u3000&&「原\u00a0话」[@x]&&\u3000后\\@@");
  });

  it("insertQuote reuses a single Parser instance for confirm validation", () => {
    const spy = vi.spyOn(Parser.prototype, "parse");
    const doc = "&& Claude\n\n模型说然后\n\n&&";
    const at = doc.indexOf("然后");
    const c = insertQuote(doc, at, at, "「原话」[@x]", { blockOpener: "Claude" });
    const next = doc.slice(0, c.from) + c.insert + doc.slice(c.to);
    expect(next).toBe("&& Claude\n\n模型说@@「原话」[@x]@@然后\n\n&&");
    expect(spy).toHaveBeenCalledTimes(2);
    expect(new Set(spy.mock.instances).size).toBe(1);
  });
});

describe("clarifyAtCursor precomputed Change reuse", () => {
  it("reuses the precomputed Change on an unchanged note with zero extra parse/clarifyQuote calls", () => {
    const { view, dispatched } = makeView("前&&@@「@@模型|的话@@」[@x]@@&&后");
    const deps = { nameOf: () => "X", blockOpener: () => "Claude" };

    clarifyAtCursor({} as App, view, deps);
    expect(activeModal).not.toBeNull();

    // Track calls to Parser.prototype.parse before view.dispatch runs.
    let parsesBeforeDispatch = 0;
    const origDispatch = view.dispatch.bind(view);
    const parseSpy = vi.spyOn(Parser.prototype, "parse");
    view.dispatch = ((...specs: TransactionSpec[]) => {
      parsesBeforeDispatch = parseSpy.mock.calls.length;
      return origDispatch(...specs);
    }) as typeof view.dispatch;

    activeModal!.choose("confirm");

    expect(parsesBeforeDispatch).toBe(0);
    expect(dispatched).toHaveLength(1);
    expect(view.state.doc.toString()).toBe("前「模型的话」[@x]后");
    expect(notices).toEqual([]);
  });

  it("falls back to re-validating when the note changed while ClarifyModal was open", () => {
    const { view, dispatched } = makeView("前&&@@「@@模型|的话@@」[@x]@@&&后");
    const deps = { nameOf: () => "X", blockOpener: () => "Claude" };

    clarifyAtCursor({} as App, view, deps);
    expect(activeModal).not.toBeNull();

    // Mutate the document after the quote while the modal is open.
    view.dispatch({ changes: { from: view.state.doc.length, insert: "追加" } });
    dispatched.length = 0;

    let parsesBeforeDispatch = 0;
    const origDispatch = view.dispatch.bind(view);
    const parseSpy = vi.spyOn(Parser.prototype, "parse");
    view.dispatch = ((...specs: TransactionSpec[]) => {
      parsesBeforeDispatch = parseSpy.mock.calls.length;
      return origDispatch(...specs);
    }) as typeof view.dispatch;

    activeModal!.choose("confirm");

    expect(parsesBeforeDispatch).toBe(1);
    expect(dispatched).toHaveLength(1);
    expect(view.state.doc.toString()).toBe("前「模型的话」[@x]后追加");
    expect(notices).toEqual([]);
  });

  it("refuses and notifies if the quote itself shifted while ClarifyModal was open", () => {
    const { view, dispatched } = makeView("前&&@@「@@模型|的话@@」[@x]@@&&后");
    const deps = { nameOf: () => "X", blockOpener: () => "Claude" };

    clarifyAtCursor({} as App, view, deps);
    expect(activeModal).not.toBeNull();

    // Insert text before the quote, shifting its offsets.
    view.dispatch({ changes: { from: 0, insert: "新前缀" } });
    dispatched.length = 0;

    activeModal!.choose("confirm");

    expect(dispatched).toHaveLength(0);
    expect(notices).toHaveLength(1);
  });
});
