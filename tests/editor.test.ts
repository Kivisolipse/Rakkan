// Copy, paste and the commands that rewrite markers, on an editor state (no DOM).

import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { annotate } from "../src/cm6/annotate";
import { parseField, pasteWithOwners, rangePayload, type ClipPayload } from "../src/cm6/editor";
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
