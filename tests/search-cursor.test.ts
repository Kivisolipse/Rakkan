import { EditorSelection, EditorState } from "@codemirror/state";
import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
import type { Editor, EditorPosition } from "obsidian";
import { looseRegex } from "../src/core";
import { looseCursor } from "../src/obsidian/search";

interface MockEditorHandle {
  editor: Editor;
  getValueCalls: () => number;
  resetCounts: () => void;
  getText: () => string;
  edit: (from: number, to: number, insert: string) => void;
  setSelection: (from: number, to?: number) => void;
}

/**
 * Minimal Obsidian Editor mock backed by a real CodeMirror 6 EditorState.
 * When `withCm` is false, `cm` is omitted to exercise the text-equality fallback.
 */
function createMockEditor(initialText: string, options: { from?: number; to?: number; withCm?: boolean } = {}): MockEditorHandle {
  const withCm = options.withCm ?? true;
  const selFrom = options.from ?? 0;
  const selTo = options.to ?? selFrom;
  let state = EditorState.create({
    doc: initialText,
    selection: EditorSelection.range(selFrom, selTo),
  });
  let getValueCount = 0;

  const cm = {
    get state() {
      return state;
    },
  };

  const offsetToPos = (offset: number): EditorPosition => {
    const clamped = Math.max(0, Math.min(offset, state.doc.length));
    const line = state.doc.lineAt(clamped);
    return { line: line.number - 1, ch: clamped - line.from };
  };

  const posToOffset = (pos: EditorPosition): number => {
    const line = state.doc.line(pos.line + 1);
    return line.from + pos.ch;
  };

  const editorObj: Record<string, unknown> = {
    getValue() {
      getValueCount++;
      return state.doc.toString();
    },
    getLine(n: number) {
      return state.doc.line(n + 1).text;
    },
    offsetToPos,
    posToOffset,
    getCursor(which?: "from" | "to" | "head" | "anchor") {
      const range = state.selection.main;
      if (which === "from") return offsetToPos(range.from);
      if (which === "to") return offsetToPos(range.to);
      if (which === "anchor") return offsetToPos(range.anchor);
      return offsetToPos(range.head);
    },
    transaction(tx: { changes?: Array<{ from: EditorPosition; to?: EditorPosition; text: string }> }) {
      const changes = (tx.changes ?? []).map((c) => ({
        from: posToOffset(c.from),
        to: posToOffset(c.to ?? c.from),
        insert: c.text,
      }));
      state = state.update({ changes }).state;
    },
  };

  if (withCm) editorObj.cm = cm;

  return {
    editor: editorObj as unknown as Editor,
    getValueCalls: () => getValueCount,
    resetCounts: () => {
      getValueCount = 0;
    },
    getText: () => state.doc.toString(),
    edit(from: number, to: number, insert: string) {
      state = state.update({ changes: { from, to, insert } }).state;
    },
    setSelection(from: number, to = from) {
      state = state.update({ selection: EditorSelection.range(from, to) }).state;
    },
  };
}

/** Reference uncached implementation matching the original looseCursor semantics. */
function uncachedLooseCursor(editor: Editor, query: string) {
  const re = looseRegex(query);
  const matches = () => Array.from(editor.getValue().matchAll(re), (m) => ({ from: m.index, to: m.index + m[0].length }));
  const pos = (m: { from: number; to: number }) => ({ from: editor.offsetToPos(m.from), to: editor.offsetToPos(m.to) });
  let from = editor.posToOffset(editor.getCursor("from"));
  let to = editor.posToOffset(editor.getCursor("to"));
  let current: { from: EditorPosition; to: EditorPosition } | null = null;
  const pick = (m?: { from: number; to: number }) => {
    if (!m) return (current = null);
    ({ from, to } = m);
    return (current = pos(m));
  };
  return {
    getIndexAndCount(): [number, number] {
      if (!current) return [0, 0];
      const all = matches();
      const at = editor.posToOffset(current.from);
      return [all.filter((m) => m.from <= at).length, all.length];
    },
    current: () => current,
    findNext() {
      const all = matches();
      return pick(all.find((m) => m.from >= to) ?? all[0]);
    },
    findPrevious() {
      const all = matches();
      return pick(all.filter((m) => m.to <= from).pop() ?? all[all.length - 1]);
    },
    findAll: () => matches().map(pos),
  };
}

describe("looseCursor", () => {
  const sampleDoc = [
    "Intro: authorship matters in modern notes.",
    "Line 2: &&author&&[@claude]ship across markers.",
    "Line 3: **Authorship** in bold and plain authorship.",
    "Line 4: final au&&th@@or**ship** here.",
  ].join("\n");

  it("matches uncached behavior across findNext, findPrevious, getIndexAndCount, and findAll with wrap-around", () => {
    for (const start of [0, 10, 45, sampleDoc.length]) {
      const hCached = createMockEditor(sampleDoc, { from: start, to: start });
      const hRef = createMockEditor(sampleDoc, { from: start, to: start });
      const cached = looseCursor(hCached.editor, "authorship");
      const ref = uncachedLooseCursor(hRef.editor, "authorship");

      expect(cached.current()).toEqual(ref.current());
      expect(cached.getIndexAndCount()).toEqual(ref.getIndexAndCount());
      expect(cached.findAll()).toEqual(ref.findAll());

      // Walk forward past wrap-around twice
      for (let i = 0; i < 12; i++) {
        expect(cached.findNext()).toEqual(ref.findNext());
        expect(cached.current()).toEqual(ref.current());
        expect(cached.getIndexAndCount()).toEqual(ref.getIndexAndCount());
      }

      // Walk backward past wrap-around twice
      for (let i = 0; i < 12; i++) {
        expect(cached.findPrevious()).toEqual(ref.findPrevious());
        expect(cached.current()).toEqual(ref.current());
        expect(cached.getIndexAndCount()).toEqual(ref.getIndexAndCount());
      }
    }
  });

  it("handles zero matches, single match, and empty-match queries identically to uncached", () => {
    // Zero matches
    const hZero = createMockEditor(sampleDoc);
    const cZero = looseCursor(hZero.editor, "nonexistent-term");
    expect(cZero.findAll()).toEqual([]);
    expect(cZero.findNext()).toBeNull();
    expect(cZero.findPrevious()).toBeNull();
    expect(cZero.getIndexAndCount()).toEqual([0, 0]);

    // Single match
    const singleDoc = "before &&unique&&[@gpt] after";
    const hSingle = createMockEditor(singleDoc);
    const cSingle = looseCursor(hSingle.editor, "unique");
    const first = cSingle.findNext();
    expect(first).not.toBeNull();
    expect(cSingle.getIndexAndCount()).toEqual([1, 1]);
    expect(cSingle.findNext()).toEqual(first);
    expect(cSingle.findPrevious()).toEqual(first);

    // Empty-match query ("") produces zero-length matches at every offset
    const shortDoc = "a\nbc";
    const hEmptyCached = createMockEditor(shortDoc, { from: 1, to: 1 });
    const hEmptyRef = createMockEditor(shortDoc, { from: 1, to: 1 });
    const cEmpty = looseCursor(hEmptyCached.editor, "");
    const rEmpty = uncachedLooseCursor(hEmptyRef.editor, "");
    expect(cEmpty.findAll()).toEqual(rEmpty.findAll());
    for (let i = 0; i < 8; i++) {
      expect(cEmpty.findNext()).toEqual(rEmpty.findNext());
      expect(cEmpty.getIndexAndCount()).toEqual(rEmpty.getIndexAndCount());
    }
    for (let i = 0; i < 8; i++) {
      expect(cEmpty.findPrevious()).toEqual(rEmpty.findPrevious());
      expect(cEmpty.getIndexAndCount()).toEqual(rEmpty.getIndexAndCount());
    }
  });

  it("calls editor.getValue() once across 50 unchanged steps and rescans after edits", () => {
    const h = createMockEditor(sampleDoc);
    const cursor = looseCursor(h.editor, "authorship");

    for (let i = 0; i < 50; i++) {
      expect(cursor.findNext()).not.toBeNull();
      const [idx, count] = cursor.getIndexAndCount();
      expect(count).toBe(5);
      expect(idx).toBeGreaterThanOrEqual(1);
      expect(idx).toBeLessThanOrEqual(5);
    }
    expect(h.getValueCalls()).toBe(1);

    // findPrevious and findAll also reuse the cache
    expect(cursor.findPrevious()).not.toBeNull();
    expect(cursor.findAll()).toHaveLength(5);
    expect(h.getValueCalls()).toBe(1);

    // Direct edit produces a new cm.state.doc and invalidates cache immediately
    h.edit(h.getText().length, h.getText().length, "\nAdded authorship.");
    expect(cursor.findAll()).toHaveLength(6);
    expect(h.getValueCalls()).toBe(2);

    // Subsequent queries stay cached again
    expect(cursor.findNext()).not.toBeNull();
    expect(cursor.getIndexAndCount()[1]).toBe(6);
    expect(h.getValueCalls()).toBe(2);
  });

  it("replaces single matches and all matches while preserving owners and invalidating cache", () => {
    const doc = "&&模型写的&&[@gpt]和人写的\n模型写的和人写的";
    const h = createMockEditor(doc);
    const cursor = looseCursor(h.editor, "的和");

    expect(cursor.findAll()).toHaveLength(2);
    expect(h.getValueCalls()).toBe(1);

    // Replace first match (crosses markers)
    expect(cursor.findNext()).not.toBeNull();
    cursor.replace("Z");
    expect(h.getText()).toBe("&&模型写&&[@gpt]Z人写的\n模型写的和人写的");

    // Cache must reflect the edit immediately
    expect(cursor.findAll()).toHaveLength(1);

    // Replace remaining match via replaceAll
    cursor.replaceAll("W");
    expect(h.getText()).toBe("&&模型写&&[@gpt]Z人写的\n模型写W人写的");
    expect(cursor.findAll()).toEqual([]);
    expect(cursor.findNext()).toBeNull();
  });

  it("falls back to text equality when cm is unavailable and avoids duplicate scans", () => {
    const h = createMockEditor(sampleDoc, { withCm: false });
    const cursor = looseCursor(h.editor, "authorship");
    const matchAllSpy = vi.spyOn(String.prototype, "matchAll");

    try {
      for (let i = 0; i < 50; i++) {
        expect(cursor.findNext()).not.toBeNull();
        expect(cursor.getIndexAndCount()[1]).toBe(5);
      }
      expect(matchAllSpy).toHaveBeenCalledTimes(1);

      // Editing text invalidates the fallback cache immediately
      h.edit(h.getText().length, h.getText().length, "\nAnother authorship.");
      expect(cursor.findAll()).toHaveLength(6);
      expect(matchAllSpy).toHaveBeenCalledTimes(2);
    } finally {
      matchAllSpy.mockRestore();
    }
  });

  it("benchmarks 50 findNext + getIndexAndCount steps on a 350 KB note", () => {
    const block =
      "Editorial notes on &&author&&[@claude]ship and **editorial workflow** in long-form drafting. " +
      "Human revisions keep provenance clear across paragraphs, citations [@ref1], and inline @@edits@@.\n\n";
    const repeatCount = Math.ceil((350 * 1024) / block.length);
    const bigDoc = block.repeat(repeatCount);
    expect(bigDoc.length).toBeGreaterThanOrEqual(350 * 1024);

    const runSteps = (
      makeCursor: (editor: Editor, q: string) => {
        findNext(): { from: EditorPosition; to: EditorPosition } | null;
        getIndexAndCount(): [number, number];
      },
      query: string,
    ) => {
      const h = createMockEditor(bigDoc);
      const cursor = makeCursor(h.editor, query);
      const results: Array<{ range: { from: EditorPosition; to: EditorPosition } | null; idx: [number, number] }> = [];
      const t0 = performance.now();
      for (let i = 0; i < 50; i++) {
        const range = cursor.findNext();
        const idx = cursor.getIndexAndCount();
        results.push({ range, idx });
      }
      const elapsedMs = performance.now() - t0;
      return { elapsedMs, results, getValueCalls: h.getValueCalls() };
    };

    const uncached = runSteps(uncachedLooseCursor, "authorship");
    const cached = runSteps(looseCursor, "authorship");

    expect(cached.results).toEqual(uncached.results);
    expect(uncached.getValueCalls).toBe(100);
    expect(cached.getValueCalls).toBe(1);
    expect(cached.elapsedMs).toBeLessThan(uncached.elapsedMs);
  });
});
