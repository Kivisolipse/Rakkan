// Copy, paste and the commands that rewrite markers, on an editor state (no DOM).

import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { annotate } from "../src/cm6/annotate";
import { parseField, pasteWithOwners, rangePayload, visibleSpanAt, type ClipPayload } from "../src/cm6/editor";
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
