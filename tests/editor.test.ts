// Copy, paste and the commands that rewrite markers, on an editor state (no DOM).

import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import { EditorView, type DecorationSet } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { annotate } from "../src/cm6/annotate";
import {
  collapsedAt,
  parseField,
  pasteWithOwners,
  rakkanEditor,
  rangePayload,
  refreshEffect,
  visibleSpanAt,
  type ClipPayload,
} from "../src/cm6/editor";
import type { StyleSettings } from "../src/cm6/resolve";
import { markSelection, pasteAsAI, stripSelection } from "../src/obsidian/commands";
import { owners } from "./helpers";

/** A view with only what the commands use: the state, and dispatch. The cursor is at `|`, or `⟦`…`⟧` is selected. */
function view(doc: string) {
  const text = doc.replace("|", "").replace("⟦", "").replace("⟧", "");
  const selection = doc.includes("⟦")
    ? EditorSelection.range(doc.indexOf("⟦"), doc.indexOf("⟧") - 1)
    : EditorSelection.cursor(Math.max(0, doc.indexOf("|")));
  const v = {
    state: EditorState.create({ doc: text, selection, extensions: [parseField, annotate({ enabled: () => true })] }),
    dispatch(...specs: TransactionSpec[]) {
      v.state = v.state.update(...specs).state;
    },
  };
  return v as unknown as EditorView & { state: EditorState };
}

const BLOCK = (body: string) => `&& Claude\n\n${body}\n\n&&`;
const text = (v: EditorView) => v.state.doc.toString();

/** Copy `[from, to)` of `doc` as the copy handler does, and paste it at the end. */
function copyBack(doc: string, from: number, to: number) {
  const v = view(doc + "\n\n|");
  const payload = rangePayload(v.state.field(parseField), from, to);
  pasteWithOwners(v, payload);
  return { payload, pasted: text(v).slice(doc.length + 2) };
}

describe("pasting with owners", () => {
  it("keeps an inline AI span whole when the pasted text has line breaks", () => {
    const v = view("人 &&AI 写|的&& 人");
    pasteWithOwners(v, { plain: "x\ny", owners: "HHH" });
    expect(text(v)).toBe("人 &&AI 写&&x\ny&&的&& 人");
    expect(owners(text(v))).toEqual(["H:人 ", "A:AI 写", "H:xy", "A:的", "H: 人"]);
  });

  it("keeps a quote whole when the pasted text has line breaks", () => {
    const v = view("书上说「纸短|情长」[@a]，好。");
    pasteWithOwners(v, { plain: "x\ny", owners: "HHH" });
    expect(text(v)).toBe("书上说「纸短x」[@a]\n「y情长」[@a]，好。");
  });

  it("keeps an island inside a quote on the line it pastes into", () => {
    const v = view("书「他@@我@@说」[@a] 人|");
    pasteWithOwners(v, { plain: "AI", owners: "AA" });
    expect(text(v)).toBe("书「他@@我@@说」[@a] 人&&AI&&");
    expect(owners(text(v))).toEqual(["H:书「", "Q@a:他", "h:我", "Q@a:说", "H:」 人", "A:AI"]);
  });

  it("marks the lines that hold a quote, which becomes the model's claim", () => {
    const v = view("前|");
    pasteAsAI(v, "a\n「引」[@k] b\nc");
    expect(text(v)).toBe("前&&a&&\n&&「引」[@k] b&&\n&&c&&");
    expect(owners(text(v))).toEqual(["H:前", "A:a「引」 bc"]);
  });

  it("leaves no pasted line out: what can't be marked is pasted as plain text", () => {
    const v = view("前\n\n|");
    pasteAsAI(v, "a\n```\ncode\n```\nb");
    expect(text(v)).toBe("前\n\n&&a&&\n```\ncode\n```\n&&b&&");
  });
});

describe("copying and pasting back", () => {
  it("keeps a quote's [@key]", () => {
    const doc = "书上说「纸短」[@a]，好。";
    const { payload, pasted } = copyBack(doc, 0, doc.length);
    expect(payload.plain).toBe("书上说「纸短」，好。");
    expect(pasted).toBe(doc);
    expect(owners(pasted)).toEqual(["H:书上说「", "Q@a:纸短", "H:」，好。"]);
  });

  it("keeps it when the copy ends at the closing quotation mark", () => {
    const doc = "书上说「纸短」[@a]，好。";
    expect(copyBack(doc, 0, doc.indexOf("」") + 1).pasted).toBe("书上说「纸短」[@a]");
  });

  it("does not add a [@key] to part of a quote", () => {
    const doc = "书上说「纸短」[@a]，好。";
    expect(copyBack(doc, doc.indexOf("纸"), doc.length).payload.cites).toBeUndefined();
  });

  it("keeps an AI span's [@key]", () => {
    const doc = "&&AI 话&&[@gpt] 人";
    expect(copyBack(doc, 0, doc.length).pasted).toBe(doc);
  });

  it("keeps a model's claim the model's", () => {
    const doc = "人 &&他说「少即是多」[@mies]。&& 人";
    const { pasted } = copyBack(doc, 0, doc.length);
    expect(pasted).toBe(doc);
    expect(owners(pasted)).toEqual(owners(doc));
  });

  it("keeps a cited blockquote's [@key] line", () => {
    const doc = "> 引文一\n> 引文二\n> [@a]";
    const { pasted } = copyBack(doc, 0, doc.length);
    expect(pasted).toBe(doc);
    expect(owners(pasted)).toEqual(["Q@a:引文一引文二"]);
  });

  it("puts each [@key] back after the right character when several ranges are copied", () => {
    const payload: ClipPayload = { plain: "「甲」\n「乙」", owners: "HHHHHHH", cites: [[3, "[@a]"], [7, "[@b]"]] };
    const v = view("|");
    pasteWithOwners(v, payload);
    expect(text(v)).toBe("「甲」[@a]\n「乙」[@b]");
  });

  it("ignores a [@key] that is not one", () => {
    const v = view("|");
    pasteWithOwners(v, { plain: "「甲」", owners: "HHH", cites: [[3, "&&x&&"], [9, "[@a]"]] });
    expect(text(v)).toBe("「甲」");
  });

  it("handles multiple quotes on one line and partial first-quote selections", () => {
    const doc = "前「第一句」[@a] 中「第二句」[@b] 后";
    const from = doc.indexOf("一句");
    const to = doc.length;
    const { payload, pasted } = copyBack(doc, from, to);
    expect(payload.plain).toBe("一句」 中「第二句」 后");
    expect(payload.cites).toEqual([[payload.plain.indexOf("」 后") + 1, "[@b]"]]);
    expect(pasted).toBe("一句」 中「第二句」[@b] 后");
  });

  it("preserves mixed blockquote claims and inline claims across full and ranged copies", () => {
    const doc = [
      "&& Claude",
      "",
      "模型说「行内引文」[@a]，然后引用：",
      "",
      "> 块引文一",
      "> 块引文二",
      "> [@b]",
      "",
      "模型又说「第二句」[@c]。",
      "",
      "&&",
    ].join("\n");
    const full = copyBack(doc, 0, doc.length);
    expect(full.payload.cites?.map(([, c]) => c)).toEqual(["[@a]", "[@b]", "[@c]"]);

    // Copy only the blockquote claim's cite line and surrounding text.
    const bqFrom = doc.indexOf("> 块引文二");
    const bqTo = doc.indexOf("\n\n模型又说");
    const bqCopy = copyBack(doc, bqFrom, bqTo);
    expect(bqCopy.payload.cites?.map(([, c]) => c)).toEqual(["[@b]"]);

    // Copy only the second inline claim.
    const inFrom = doc.indexOf("模型又说");
    const inTo = doc.indexOf("。", inFrom) + 1;
    const inCopy = copyBack(doc, inFrom, inTo);
    expect(inCopy.payload.cites?.map(([, c]) => c)).toEqual(["[@c]"]);

    // Verify rangePayload does not rely on r.claims being sorted.
    const r = view(doc + "|").state.field(parseField);
    const unsorted = { ...r, claims: [...r.claims].reverse() };
    expect(rangePayload(unsorted, 0, doc.length)).toEqual(full.payload);
    expect(rangePayload(unsorted, inFrom, inTo)).toEqual(inCopy.payload);
  });
});

describe("marking whole paragraphs as AI", () => {
  it("escapes a literal @@ so it does not become a human island", () => {
    const doc = "邮件 a@@b 和 x@@y@@z\n\n第二段";
    const v = view(`⟦${doc}⟧`);
    markSelection(v, "ai", "Claude");
    expect(text(v)).toBe(BLOCK("邮件 a\\@@b 和 x\\@@y\\@@z\n\n第二段"));
    expect(owners(text(v))).toEqual(["A:邮件 a\\@@b 和 x\\@@y\\@@z第二段"]);
  });

  it("leaves @@ in inline code and runs of three alone", () => {
    const v = view("⟦跑 `a@@b` 和 x@@@y⟧");
    markSelection(v, "ai", "Claude");
    expect(text(v)).toBe(BLOCK("跑 `a@@b` 和 x@@@y"));
  });
});

describe("removing markers in the selection", () => {
  it("leaves no marker without its pair when the selection takes one of them", () => {
    const v = view("人 &&AI ⟦写的&& 人⟧");
    stripSelection(v);
    expect(text(v)).toBe("人 &&AI&& 写的 人");
    expect(owners(text(v))).toEqual(["H:人 ", "A:AI", "H: 写的 人"]);
  });

  it("takes an island in an AI block back into the block's text", () => {
    const v = view(BLOCK("AI @@我⟦写@@ 的⟧"));
    stripSelection(v);
    expect(text(v)).toBe(BLOCK("AI @@我@@写 的"));
  });

  it("removes a block whole when the selection holds one of its lines", () => {
    const v = view("⟦人写的\n\n&& Claude⟧\n\nAI 写的 @@我@@\n\n&&\n\n后文");
    stripSelection(v);
    expect(text(v)).toBe("人写的\n\nAI 写的 我\n\n后文");
    expect(owners(text(v))).toEqual(["H:人写的AI 写的 我后文"]);
    const w = view("人写的\n\n&& Claude\n\nAI 写的\n\n⟦&&⟧\n\n后文");
    stripSelection(w);
    expect(text(w)).toBe("人写的\n\nAI 写的\n\n后文");
  });

  it("still strips the whole note when nothing is selected", () => {
    const v = view("人 &&AI&& 人\n\n&& Claude\n\nAI\n\n&&\n|");
    stripSelection(v);
    expect(text(v)).toBe("人 AI 人\n\nAI\n\n");
  });
});

describe("collapseField caching and updates", () => {
  const collapseDecos = (state: EditorState): DecorationSet => {
    const decos = state.facet(EditorView.decorations);
    const set = decos.find((d): d is DecorationSet => typeof d !== "function");
    if (!set) throw new Error("expected collapseField DecorationSet");
    return set;
  };

  const rangeList = (set: DecorationSet): Array<[number, number]> => {
    const out: Array<[number, number]> = [];
    const cur = set.iter();
    while (cur.value) {
      out.push([cur.from, cur.to]);
      cur.next();
    }
    return out;
  };

  function createCollapseState(doc: string, options?: { hide?: () => boolean; multiCursor?: boolean }) {
    const hide = options?.hide ?? (() => true);
    return EditorState.create({
      doc,
      extensions: [
        ...(options?.multiCursor ? [EditorState.allowMultipleSelections.of(true)] : []),
        rakkanEditor({
          styles: () => ({}) as StyleSettings,
          hideMarkers: hide,
          stripOnCopy: () => true,
          autoAnnotate: () => false,
        }),
      ],
    });
  }

  const sampleDoc = "Human intro text.\n\n&& Claude\n\nAI paragraph one.\n\n&&\n\nHuman middle text.\n\n&& GPT\n\nAI paragraph two.\n\n&&\n\nHuman outro.";

  it("reuses DecorationSet on empty transactions and cursor moves outside block markers", () => {
    let state = createCollapseState(sampleDoc);
    const initialSet = collapseDecos(state);
    const openerPos = sampleDoc.indexOf("&& Claude");
    expect(rangeList(initialSet)).toHaveLength(4);
    expect(collapsedAt(state, openerPos)).toBe(true);

    // Empty transaction
    state = state.update({}).state;
    expect(collapseDecos(state)).toBe(initialSet);
    expect(collapsedAt(state, openerPos)).toBe(true);

    // Cursor moves within plain human text and inside AI body text (outside markers)
    for (const pos of [5, 10, sampleDoc.indexOf("AI paragraph one"), sampleDoc.indexOf("Human middle"), sampleDoc.indexOf("Human outro")]) {
      state = state.update({ selection: EditorSelection.cursor(pos) }).state;
      expect(collapseDecos(state)).toBe(initialSet);
      expect(collapsedAt(state, openerPos)).toBe(true);
    }
  });

  it("rebuilds when cursor enters or leaves a block marker and reuses while staying inside the same marker", () => {
    let state = createCollapseState(sampleDoc);
    const initialSet = collapseDecos(state);
    const openerPos = sampleDoc.indexOf("&& Claude");

    // Enter first block opener
    state = state.update({ selection: EditorSelection.cursor(openerPos) }).state;
    const insideOpenerSet = collapseDecos(state);
    expect(insideOpenerSet).not.toBe(initialSet);
    expect(rangeList(insideOpenerSet)).toHaveLength(3);
    expect(collapsedAt(state, openerPos)).toBe(false);

    // Move within the same block opener -> reuses DecorationSet
    state = state.update({ selection: EditorSelection.cursor(openerPos + 4) }).state;
    expect(collapseDecos(state)).toBe(insideOpenerSet);
    expect(collapsedAt(state, openerPos)).toBe(false);

    // Leave the block opener back to plain text -> rebuilds
    state = state.update({ selection: EditorSelection.cursor(0) }).state;
    const leftOpenerSet = collapseDecos(state);
    expect(leftOpenerSet).not.toBe(insideOpenerSet);
    expect(rangeList(leftOpenerSet)).toHaveLength(4);
    expect(collapsedAt(state, openerPos)).toBe(true);
  });

  it("handles multi-cursor selections touching overlapping or multiple block ranges", () => {
    let state = createCollapseState(sampleDoc, { multiCursor: true });
    const opener1 = sampleDoc.indexOf("&& Claude");
    const opener2 = sampleDoc.indexOf("&& GPT");

    // Two cursors inside the same opener range -> deduplicated to [0]
    state = state.update({
      selection: EditorSelection.create([EditorSelection.cursor(opener1), EditorSelection.cursor(opener1 + 5)]),
    }).state;
    const sameRangeSet = collapseDecos(state);
    expect(rangeList(sameRangeSet)).toHaveLength(3);
    expect(collapsedAt(state, opener1)).toBe(false);
    expect(collapsedAt(state, opener2)).toBe(true);

    // Single cursor in the same opener range -> still [0], reuses DecorationSet
    state = state.update({ selection: EditorSelection.cursor(opener1 + 2) }).state;
    expect(collapseDecos(state)).toBe(sameRangeSet);

    // Two cursors touching two different openers -> [0, 2], rebuilds
    state = state.update({
      selection: EditorSelection.create([EditorSelection.cursor(opener1), EditorSelection.cursor(opener2)]),
    }).state;
    const twoRangesSet = collapseDecos(state);
    expect(twoRangesSet).not.toBe(sameRangeSet);
    expect(rangeList(twoRangesSet)).toHaveLength(2);
    expect(collapsedAt(state, opener1)).toBe(false);
    expect(collapsedAt(state, opener2)).toBe(false);
  });

  it("rebuilds on document changes, refreshEffect, and hideMarkers toggling", () => {
    let hide = true;
    let state = createCollapseState(sampleDoc, { hide: () => hide });
    const initialSet = collapseDecos(state);
    const openerPos = sampleDoc.indexOf("&& Claude");

    // Document edit rebuilds
    state = state.update({ changes: { from: 0, to: 0, insert: "Prefix " } }).state;
    const editedSet = collapseDecos(state);
    expect(editedSet).not.toBe(initialSet);
    expect(collapsedAt(state, openerPos + 7)).toBe(true);

    // refreshEffect rebuilds
    state = state.update({ effects: refreshEffect.of(null) }).state;
    const refreshedSet = collapseDecos(state);
    expect(refreshedSet).not.toBe(editedSet);
    expect(collapsedAt(state, openerPos + 7)).toBe(true);

    // Toggle hideMarkers off -> collapses cleared
    hide = false;
    state = state.update({}).state;
    const hiddenOffSet = collapseDecos(state);
    expect(rangeList(hiddenOffSet)).toHaveLength(0);
    expect(collapsedAt(state, openerPos + 7)).toBe(false);

    // Stay off across cursor move -> reuses DecorationSet
    state = state.update({ selection: EditorSelection.cursor(5) }).state;
    expect(collapseDecos(state)).toBe(hiddenOffSet);
    expect(collapsedAt(state, openerPos + 7)).toBe(false);

    // Toggle hideMarkers back on -> rebuilds
    hide = true;
    state = state.update({}).state;
    const hiddenOnSet = collapseDecos(state);
    expect(hiddenOnSet).not.toBe(hiddenOffSet);
    expect(rangeList(hiddenOnSet)).toHaveLength(4);
    expect(collapsedAt(state, openerPos + 7)).toBe(true);
  });
});

describe("viewport-scoped span lookup", () => {
  it("matches full-document spanAt for all marks in visible ranges without indexing off-screen spans", () => {
    const para = "人写的字，&&AI 写的字&&[@gpt]，「引文 @@我@@」[@a]。\n\n&& Claude\n\n块里 @@人@@\n\n&&\n\n";
    const doc = para.repeat(300);
    const state = EditorState.create({ doc, extensions: [parseField] });
    const r = state.field(parseField);

    // Pick a narrow visible range in the middle of the document (starting mid-line inside a span)
    const midFrom = Math.floor(doc.length / 2) + 7;
    const midTo = midFrom + 300;
    const scoped = visibleSpanAt(state, r, [{ from: midFrom, to: midTo }]);

    // Build reference full-document spanAt
    const full = new Map<number, (typeof r.spans)[number]>();
    for (const s of r.spans) {
      full.set(s.from, s);
      full.set(s.contentTo, s);
      if (s.to > s.contentTo) {
        for (let k = s.contentTo + 1; k < s.to; k++) if (r.text[k] === "[") full.set(k, s);
      }
    }

    // Every mark segment in the visible range resolves to the exact same span
    for (const seg of r.segments) {
      if (seg.to <= midFrom || seg.from >= midTo) continue;
      if (seg.role === "mark" && (seg.mark === "open" || seg.mark === "close" || seg.mark === "cite")) {
        expect(scoped.get(seg.from)).toBe(full.get(seg.from));
      }
    }

    // Only spans overlapping the visible range are indexed
    expect(scoped.size).toBeGreaterThan(0);
    expect(scoped.size).toBeLessThan(100);
    expect(full.size).toBeGreaterThan(1000);
  });
});
