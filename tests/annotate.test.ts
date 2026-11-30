import { EditorSelection, EditorState, Transaction } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { annotate, cleanupSpec, flushSpec, pendingField } from "../src/cm6/annotate";
import { diffChanges } from "../src/core";
import { owners } from "./helpers";

const cfg = { enabled: () => true };

/** A state with the cursor at `|` (removed from the text). */
function make(doc: string, on = true) {
  const head = Math.max(0, doc.indexOf("|"));
  const text = doc.replace("|", "");
  return EditorState.create({
    doc: text,
    selection: EditorSelection.cursor(head),
    extensions: [annotate(on ? cfg : { enabled: () => false })],
  });
}

function type(state: EditorState, insert: string, event = "input.type", at?: { from: number; to?: number }) {
  const sel = state.selection.main;
  const from = at?.from ?? sel.from;
  const to = at ? (at.to ?? at.from) : sel.to;
  return state.update({ changes: { from, to, insert }, selection: EditorSelection.cursor(from + insert.length), userEvent: event }).state;
}

/** The document with `|` at the cursor. */
function show(state: EditorState): string {
  const t = state.doc.toString();
  const h = state.selection.main.head;
  return t.slice(0, h) + "|" + t.slice(h);
}

const BLOCK = (body: string) => `&& Claude\n\n${body}\n\n&&`;

describe("typing in AI regions", () => {
  it("wraps typed text in an island and keeps the cursor inside it", () => {
    const s = type(make(BLOCK("AI 写的|")), "我");
    expect(show(s)).toBe(BLOCK("AI 写的@@我|@@"));
  });

  it("keeps extending the same island", () => {
    let s = make(BLOCK("AI|"));
    for (const ch of "我写的") s = type(s, ch);
    expect(show(s)).toBe(BLOCK("AI@@我写的|@@"));
  });

  it("allows spaces and punctuation inside the island", () => {
    let s = make(BLOCK("AI|"));
    for (const ch of "a b, c") s = type(s, ch);
    expect(show(s)).toBe(BLOCK("AI@@a b, c|@@"));
  });

  it("does not wrap leading spaces", () => {
    expect(show(type(make(BLOCK("AI|")), " "))).toBe(BLOCK("AI |"));
  });

  it("merges with an island that sits right before the cursor", () => {
    const s = type(make(BLOCK("AI @@ab@@|")), "c");
    expect(show(s)).toBe(BLOCK("AI @@abc|@@"));
  });

  it("merges with an island right after the cursor", () => {
    const s = type(make(BLOCK("AI |@@cd@@")), "b");
    expect(show(s)).toBe(BLOCK("AI @@b|cd@@"));
  });

  it("types inside an existing island without touching it", () => {
    const s = type(make(BLOCK("AI @@a|c@@")), "b");
    expect(show(s)).toBe(BLOCK("AI @@ab|c@@"));
  });

  it("splits an inline AI span around text typed in its middle", () => {
    // Same ownership as an island inside the span, with the same number of markers.
    const s = type(make("人 &&AI |写的&& 人"), "我");
    expect(show(s)).toBe("人 &&AI&& 我|&&写的&& 人");
  });

  it("writes text typed at the end of an inline AI span as plain human text after it", () => {
    // Same ownership as `&&AI 写的@@我@@&&`, with fewer markers.
    const s = type(make("人 &&AI 写的|&& 人"), "我");
    expect(show(s)).toBe("人 &&AI 写的&&我| 人");
  });

  it("leaves human text alone", () => {
    expect(show(type(make("人写的|"), "我"))).toBe("人写的我|");
  });

  it("leaves text outside a quote alone", () => {
    expect(show(type(make("「引」[@a] 外|"), "我"))).toBe("「引」[@a] 外我|");
  });

  it("wraps text typed inside a quote and keeps the cite", () => {
    expect(show(type(make("书上说「纸短|」[@a]，好。"), "我"))).toBe("书上说「纸短@@我|@@」[@a]，好。");
    expect(show(type(make('书上说"less|"[@a]。'), "x"))).toBe('书上说"less@@x|@@"[@a]。');
  });

  it("types inside an island in a quote without touching it", () => {
    expect(show(type(make("「纸@@我|@@短」[@a]"), "们"))).toBe("「纸@@我们|@@短」[@a]");
  });

  it("wraps in the middle of a quote and joins with a neighbouring island", () => {
    expect(show(type(make("「纸短|@@我@@长」[@a]"), "们"))).toBe("「纸短@@们|我@@长」[@a]");
  });

  it("wraps in a quote inside an AI block", () => {
    expect(show(type(make(BLOCK('AI 引 "less|"[@x]。')), "m"))).toBe(BLOCK('AI 引 "less@@m|@@"[@x]。'));
  });

  it("wraps in a cited blockquote", () => {
    expect(show(type(make("> 引用|\n> [@a]\n\n后"), "我"))).toBe("> 引用@@我|@@\n> [@a]\n\n后");
  });

  it("leaves the cite line of a blockquote alone", () => {
    expect(show(type(make("> 引用\n> [@a|]\n\n后"), "b"))).toBe("> 引用\n> [@ab|]\n\n后");
  });

  it("leaves marker characters the user types by hand", () => {
    expect(show(type(make(BLOCK("AI|")), "@"))).toBe(BLOCK("AI@|"));
  });

  it("never splits a wikilink, and never hands the model's part of it to the person", () => {
    // A marker can't go inside `[[…]]`, and 笔记 is the model's: the typed character goes with the link.
    const s = type(make(BLOCK("见 [[笔记|]] 吧")), "2");
    expect(show(s)).toBe(BLOCK("见 [[笔记2|]] 吧"));
  });

  it("puts no marker next to a delimiter of bold text", () => {
    // `**加粗@@字@@**哦` would break the bold (CommonMark flanking), and 加粗 is the model's.
    const s = type(make(BLOCK("这是**加粗|**哦")), "字");
    expect(show(s)).toBe(BLOCK("这是**加粗字|**哦"));
  });

  it("wraps text typed over a selection", () => {
    const s = make(BLOCK("AI 写的话"));
    const from = s.doc.toString().indexOf("写的");
    const next = type(s, "我", "input.type", { from, to: from + 2 });
    expect(next.doc.toString()).toBe(BLOCK("AI @@我@@话"));
  });

  it("is one undo step with the typed text", () => {
    const s = make(BLOCK("AI|"));
    const tr = s.update({ changes: { from: s.selection.main.head, insert: "我" }, userEvent: "input.type" });
    expect(tr.state.doc.toString()).toBe(BLOCK("AI@@我@@"));
    // One transaction: the markers are part of the same change as the typed text.
    expect(tr.changes.empty).toBe(false);
    expect(tr.annotation(Transaction.userEvent)).toBe("input.type");
  });

  it("does nothing when switched off", () => {
    expect(show(type(make(BLOCK("AI|"), false), "我"))).toBe(BLOCK("AI我|"));
  });

  it("ignores events that are not typing", () => {
    expect(show(type(make(BLOCK("AI|")), "我", "input.paste"))).toBe(BLOCK("AI我|"));
    expect(show(type(make(BLOCK("AI|")), "我", "input.rakkan"))).toBe(BLOCK("AI我|"));
  });

  it("keeps working in a blockquote inside an AI block", () => {
    const s = type(make(BLOCK("> AI|")), "我");
    expect(show(s)).toBe(BLOCK("> AI@@我|@@"));
  });
});

describe("typing that completes Markdown syntax next to AI text", () => {
  it("keeps a link, emphasis or code span the model's when the typed character completes it", () => {
    expect(show(type(make(BLOCK("AI 写的 [链接](http://x.com|")), ")"))).toBe(BLOCK("AI 写的 [链接](http://x.com)|"));
    expect(show(type(make(BLOCK("AI 写的 *强调|")), "*"))).toBe(BLOCK("AI 写的 *强调*|"));
    expect(show(type(make(BLOCK("AI 写的 **强调*|")), "*"))).toBe(BLOCK("AI 写的 **强调**|"));
    expect(show(type(make(BLOCK("AI 写的 `code|")), "`"))).toBe(BLOCK("AI 写的 `code`|"));
    expect(show(type(make("人 &&AI *强调|&& 人"), "*"))).toBe("人 &&AI *强调*|&& 人");
    expect(show(type(make("人 &&AI [链接](http://x.com|&& 人"), ")"))).toBe("人 &&AI [链接](http://x.com)|&& 人");
  });

  it("does not let a link closed over a marker take the model's words", () => {
    let s = make("人 &&AI [链接](|&& 人");
    for (const ch of "url)") s = type(s, ch);
    // `[链接](&&url)` would make `&&url` the link's address and the model's words the person's.
    expect(s.doc.toString()).toBe("人 &&AI [链接](url)&& 人");
    expect(owners(s.doc.toString())).toEqual(["H:人 ", "A:AI [链接](url)", "H: 人"]);
  });

  it("does not let a code span or an escape typed after a span take its closer", () => {
    expect(type(make("人 &&AI `code&&|"), "`").doc.toString()).toBe("人 &&AI `code`&&");
    const s = type(make("人 &&AI 写的|&& 人"), "\\");
    expect(owners(s.doc.toString())).toEqual(["H:人 ", "A:AI 写的", "H:\\ 人"]);
  });

  it("makes an island inside link text and in the middle of emphasis", () => {
    expect(show(type(make(BLOCK("见 [链|接](http://x.com) 吧")), "我"))).toBe(BLOCK("见 [链@@我|@@接](http://x.com) 吧"));
    expect(show(type(make(BLOCK("见 [链接|](http://x.com) 吧")), "我"))).toBe(BLOCK("见 [链接@@我|@@](http://x.com) 吧"));
    expect(show(type(make(BLOCK("这是**加|粗字**哦")), "我"))).toBe(BLOCK("这是**加@@我|@@粗字**哦"));
    expect(show(type(make("人 &&[链接|](u)&& 人"), "我"))).toBe("人 &&[链接&&我|&&](u)&& 人");
  });

  it("keeps images, code and the edges of emphasis whole", () => {
    expect(show(type(make(BLOCK("见 ![图|](http://x.com/a.png) 吧")), "我"))).toBe(BLOCK("见 ![图我|](http://x.com/a.png) 吧"));
    expect(show(type(make(BLOCK("跑 `npm| i` 吧")), "x"))).toBe(BLOCK("跑 `npmx| i` 吧"));
    expect(show(type(make(BLOCK("这是**|加粗字**哦")), "我"))).toBe(BLOCK("这是**我|加粗字**哦"));
  });

  it("wraps a whole link the person wrote as theirs", () => {
    let s = make(BLOCK("AI |"));
    for (const ch of "[t](u)") s = type(s, ch);
    expect(owners(s.doc.toString())).toEqual(["A:AI ", "h:[t](u)"]);
  });
});

describe("typing in code blocks of a cited blockquote", () => {
  const FENCE = "```";
  const quote = (info: string, ...lines: string[]) => ["> 引文", `> ${FENCE}${info}`, ...lines.map((l) => `> ${l}`), `> ${FENCE}`, "> [@k]"].join("\n");

  it("declares @@ on the fence and wraps the typed text, which is the person's", () => {
    const s = type(make(quote("ts", "let a = |")), "0");
    expect(show(s)).toBe(quote("ts @@", "let a = @@0|@@"));
    expect(owners(s.doc.toString())).toEqual(["Q@k:引文let a = ", "h:0"]);
  });

  it("wraps with the declared marker when the fence already has one", () => {
    const s = type(make(quote("ts @@", "return x|")), "y");
    expect(show(s)).toBe(quote("ts @@", "return x@@y|@@"));
  });

  it("leaves code in a blockquote without a source alone", () => {
    const doc = ["> 引文", `> ${FENCE}js`, "> let a|", `> ${FENCE}`].join("\n");
    expect(show(type(make(doc), "b"))).toBe(doc.replace("a|", "ab|"));
  });
});

describe("typing in code blocks of an AI block", () => {
  const FENCE = "```";
  const code = (info: string, ...lines: string[]) => BLOCK([FENCE + info, ...lines, FENCE].join("\n"));

  it("declares @@ on the fence and wraps the typed text", () => {
    const s = type(make(code("ts", "let count = |")), "0");
    expect(show(s)).toBe(code("ts @@", "let count = @@0|@@"));
  });

  it("wraps with the declared marker when the fence already has one", () => {
    const s = type(make(code("ts @@", "return x|")), "y");
    expect(show(s)).toBe(code("ts @@", "return x@@y|@@"));
  });

  it("declares a longer marker when the code already has @@ in it", () => {
    const s = type(make(code("diff", "@@ -1 +1 @@", "line|")), "x");
    expect(show(s)).toBe(code("diff @@@", "@@ -1 +1 @@", "line@@@x|@@@"));
  });

  it("wraps & like any other code character, but leaves a typed @ alone", () => {
    expect(show(type(make(code("js", "if (a |")), "&"))).toBe(code("js @@", "if (a @@&|@@"));
    expect(show(type(make(code("js", "x|")), "@"))).toBe(code("js", "x@|"));
  });

  it("declares @@ beside &&&, and wraps text typed inside an idle &&& pair", () => {
    const s = type(make(code("c &&&", "return &&&fall|back()&&&;")), "x");
    expect(show(s)).toBe(code("c &&& @@", "return &&&fall@@x|@@back()&&&;"));
    const t = type(make(code("c @@ &&&", "return &&&fall|back()&&&;")), "x");
    expect(show(t)).toBe(code("c @@ &&&", "return &&&fall@@x|@@back()&&&;"));
  });

  it("types inside an island without touching it", () => {
    const s = type(make(code("ts @@", "let @@a|c@@")), "b");
    expect(show(s)).toBe(code("ts @@", "let @@ab|c@@"));
  });

  it("leaves code in human text alone", () => {
    expect(show(type(make([FENCE + "js", "let a|", FENCE].join("\n")), "b"))).toBe([FENCE + "js", "let ab|", FENCE].join("\n"));
  });

  it("does not touch the fence line itself", () => {
    expect(show(type(make(code("ts|", "x")), "x"))).toBe(code("tsx|", "x"));
  });

  it("closes a code island at the end of the line on Enter", () => {
    const s = type(make(code("ts @@", "let @@ab|@@")), "\n", "input");
    expect(show(s)).toBe(code("ts @@", "let @@ab@@", "|"));
  });

  it("removes the markers of an emptied code island, whatever their length", () => {
    const del = (state: EditorState) => {
      const h = state.selection.main.head;
      return state.update({ changes: { from: h - 1, to: h }, selection: EditorSelection.cursor(h - 1), userEvent: "delete.backward" }).state;
    };
    // Keep another island in the block so the declaration stays and only the markers go.
    expect(show(del(make(code("ts @@", "let @@a|@@", "x @@y@@"))))).toBe(code("ts @@", "let |", "x @@y@@"));
    expect(show(del(make(code("ts @@@", "let @@@a|@@@", "x @@@y@@@"))))).toBe(code("ts @@@", "let |", "x @@@y@@@"));
  });

  it("removes the declaration when the last island of the block is emptied", () => {
    const del = (state: EditorState) => {
      const h = state.selection.main.head;
      return state.update({ changes: { from: h - 1, to: h }, selection: EditorSelection.cursor(h - 1), userEvent: "delete.backward" }).state;
    };
    expect(show(del(make(code("ts @@", "let @@a|@@", "return x"))))).toBe(code("ts", "let |", "return x"));
    // Another island keeps it.
    expect(show(del(make(code("ts @@", "let @@a|@@", "return @@x@@"))))).toBe(code("ts @@", "let |", "return @@x@@"));
  });

  it("removes the declaration when the last island is deleted whole, markers and all", () => {
    const s = make(code("ts @@", "let @@abc@@", "return x"));
    const t = s.doc.toString();
    const a = t.indexOf("@@abc@@");
    const next = s.update({ changes: { from: a, to: a + 7 }, userEvent: "delete.selection" }).state;
    expect(next.doc.toString()).toBe(code("ts", "let ", "return x"));
    // A whole line with the island goes too.
    const l = t.indexOf("let @@abc@@\n");
    const gone = s.update({ changes: { from: l, to: l + 12 }, userEvent: "delete.selection" }).state;
    expect(gone.doc.toString()).toBe(code("ts", "return x"));
    // Another island keeps it.
    const k = make(code("ts @@", "let @@abc@@", "return @@x@@"));
    const kept = k.update({ changes: { from: a, to: a + 7 }, userEvent: "delete.selection" }).state;
    expect(kept.doc.toString()).toBe(code("ts @@", "let ", "return @@x@@"));
  });

  it("joins two code islands when the text between them is deleted", () => {
    const s = make(code("ts @@", "@@a@@xy@@b@@"));
    const t = s.doc.toString();
    const a = t.indexOf("xy");
    const next = s.update({ changes: { from: a, to: a + 2 }, userEvent: "delete.selection" }).state;
    expect(next.doc.toString()).toBe(code("ts @@", "@@ab@@"));
  });
});

describe("【@ from a Chinese input method", () => {
  it("becomes [@", () => {
    expect(show(type(make("见【|"), "@"))).toBe("见[@|");
  });

  it("only applies right after 【", () => {
    expect(show(type(make("见|"), "@"))).toBe("见@|");
    expect(show(type(make("见[|"), "@"))).toBe("见[@|");
  });

  it("works while the author menu is open: the key can follow", () => {
    let s = make("「引」|");
    s = type(s, "【");
    s = type(s, "@");
    s = type(s, "a");
    expect(show(s)).toBe("「引」[@a|");
  });
});

describe("Enter inside an island", () => {
  it("closes the island before the line break", () => {
    const s = type(make(BLOCK("AI @@我写的|@@")), "\n", "input");
    expect(show(s)).toBe(BLOCK("AI @@我写的@@\n|"));
  });

  it("splits an island in the middle", () => {
    const s = type(make(BLOCK("AI @@我|写的@@")), "\n", "input");
    expect(show(s)).toBe(BLOCK("AI @@我@@\n|@@写的@@"));
  });

  it("moves a line break at the very start out of the island", () => {
    const s = type(make(BLOCK("AI @@|我写的@@")), "\n", "input");
    expect(show(s)).toBe(BLOCK("AI \n|@@我写的@@"));
  });

  it("leaves Enter alone outside islands", () => {
    expect(show(type(make(BLOCK("AI|")), "\n", "input"))).toBe(BLOCK("AI\n|"));
  });

  it("splits an island in a cited blockquote", () => {
    const s = type(make("> 引@@我|的@@用\n> [@a]"), "\n> ", "input");
    expect(show(s)).toBe("> 引@@我@@\n> |@@的@@用\n> [@a]");
  });
});

describe("a line break inside an inline span or a quote", () => {
  const enter = (doc: string, insert = "\n") => show(type(make(doc), insert, "input"));

  it("closes an inline AI span before the break and opens it again after", () => {
    expect(enter("人 &&AI 写|的&& 人")).toBe("人 &&AI 写&&\n|&&的&& 人");
    expect(owners(enter("人 &&AI 写|的&& 人").replace("|", ""))).toEqual(["H:人 ", "A:AI 写的", "H: 人"]);
  });

  it("gives each line the span's [@key]", () => {
    expect(enter("人 &&AI 写|的&&[@gpt] 人")).toBe("人 &&AI 写&&[@gpt]\n|&&的&&[@gpt] 人");
  });

  it("opens the span after a list item's leader", () => {
    expect(enter("- 人 &&AI 写|的&& 人", "\n- ")).toBe("- 人 &&AI 写&&\n- |&&的&& 人");
  });

  it("moves a span whose content is all on one side of the break", () => {
    expect(enter("人 &&|AI 写的&& 人")).toBe("人 \n|&&AI 写的&& 人");
    expect(enter("人 &&AI 写的|&& 人")).toBe("人 &&AI 写的&&\n| 人");
  });

  it("keeps every owner with an island inside an inline AI span", () => {
    // The island's words stay the person's; on each line they need no island of their own.
    expect(enter("人 &&AI @@我|的@@ 写&& 人")).toBe("人 &&AI&& 我\n|的 &&写&& 人");
  });

  it("replaces a selection inside the span", () => {
    const s = make("人 &&AI 写的话&& 人");
    const a = s.doc.toString().indexOf("的");
    expect(show(type(s, "\n", "input", { from: a, to: a + 1 }))).toBe("人 &&AI 写&&\n|&&话&& 人");
  });

  it("closes a quote before the break and opens it again after, each line with its [@key]", () => {
    expect(enter("书上说「纸短|情长」[@a]，好。")).toBe("书上说「纸短」[@a]\n「|情长」[@a]，好。");
    expect(owners(enter("书上说「纸短|情长」[@a]，好。").replace("|", ""))).toEqual(["H:书上说「", "Q@a:纸短", "H:」「", "Q@a:情长", "H:」，好。"]);
    expect(enter('他说"less is| more"[@m]。')).toBe('他说"less is"[@m]\n"| more"[@m]。');
  });

  it("moves a quotation mark when the quote's words are all on one side of the break", () => {
    expect(enter("书上说「|纸短」[@a]")).toBe("书上说\n「|纸短」[@a]");
    expect(enter("书上说「纸短|」[@a]，好。")).toBe("书上说「纸短」[@a]\n|，好。");
  });

  it("closes a model's claim before the break and opens it again after", () => {
    expect(enter(BLOCK("AI 「纸短|情长」[@k] 尾"))).toBe(BLOCK("AI 「纸短」[@k]\n「|情长」[@k] 尾"));
    expect(enter("人 &&AI 「纸短|情长」[@k] 尾&& 人")).toBe("人 &&AI 「纸短」[@k]&&\n&&「|情长」[@k] 尾&& 人");
  });

  it("closes an island inside a quote together with the quote", () => {
    expect(enter("书上说「纸@@我|写@@短」[@a]，好。")).toBe("书上说「纸@@我@@」[@a]\n「@@|写@@短」[@a]，好。");
  });

  it("splits a quote a person cited inside an island", () => {
    const s = enter(BLOCK("AI @@「纸短|情长」[@a]@@")).replace("|", "");
    expect(s).toBe(BLOCK("AI @@「纸短」[@a]@@\n@@「情长」[@a]@@"));
    expect(owners(s)).toEqual(["A:AI ", "h:「", "Q@a:纸短", "h:」「", "Q@a:情长", "h:」"]);
  });

  it("closes the span around pasted lines, which take its owner", () => {
    const paste = (doc: string, text: string) => type(make(doc), text, "input.paste").doc.toString();
    expect(paste("人 &&AI 写|的&& 人", "x\ny")).toBe("人 &&AI 写x&&\n&&y的&& 人");
    expect(paste("人 &&AI 写|的&& 人", "x\n\ny")).toBe("人 &&AI 写x&&\n\n&&y的&& 人");
    expect(paste("书上说「纸短|情长」[@a]", "x\ny")).toBe("书上说「纸短x」[@a]\n「y情长」[@a]");
  });
});

describe("deleting", () => {
  const del = (state: EditorState, from: number, to: number, event = "delete.backward") =>
    state.update({ changes: { from, to }, selection: EditorSelection.cursor(from), userEvent: event }).state;

  it("removes the markers of an island that was emptied", () => {
    const s = make(BLOCK("AI @@我|@@"));
    const h = s.selection.main.head;
    expect(show(del(s, h - 1, h))).toBe(BLOCK("AI |"));
  });

  it("removes the markers when a selection covers the whole content", () => {
    const s = make(BLOCK("AI @@我写的@@"));
    const t = s.doc.toString();
    const a = t.indexOf("我");
    expect(del(s, a, a + 3, "delete.selection").doc.toString()).toBe(BLOCK("AI "));
  });

  it("keeps islands that still have content", () => {
    const s = make(BLOCK("AI @@我写|的@@"));
    const h = s.selection.main.head;
    expect(show(del(s, h - 1, h))).toBe(BLOCK("AI @@我|的@@"));
  });

  it("joins two islands when the text between them is deleted", () => {
    const s = make(BLOCK("@@甲@@xy@@乙@@"));
    const t = s.doc.toString();
    const a = t.indexOf("xy");
    expect(del(s, a, a + 2, "delete.selection").doc.toString()).toBe(BLOCK("@@甲乙@@"));
  });

  it("joins islands when a line break between them is deleted", () => {
    const s = make(BLOCK("@@甲@@\n@@乙@@"));
    const t = s.doc.toString();
    const a = t.indexOf("\n@@乙");
    expect(del(s, a, a + 1).doc.toString()).toBe(BLOCK("@@甲乙@@"));
  });

  it("does not join islands that were separated by something else", () => {
    const s = make(BLOCK("@@甲@@x@@乙@@"));
    const t = s.doc.toString();
    const a = t.indexOf("乙");
    expect(del(s, a, a + 1).doc.toString()).toBe(BLOCK("@@甲@@x"));
  });

  it("joins inline AI spans too", () => {
    const s = make("&&甲&&xy&&乙&&");
    expect(del(s, 5, 7, "delete.selection").doc.toString()).toBe("&&甲乙&&");
  });

  describe("a range that takes one marker of a pair", () => {
    /** Delete from the first `from` to the end of the last `to` (or to the end). */
    const cut = (doc: string, from: string, to?: string) => {
      const s = make(doc);
      const a = doc.indexOf(from);
      const b = to === undefined ? doc.length : doc.lastIndexOf(to) + to.length;
      return del(s, a, b, "delete.selection").doc.toString();
    };

    it("closes an inline AI span whose closer went", () => {
      expect(cut("人 &&AI 写的&& 人", "写")).toBe("人 &&AI&& ");
      expect(owners(cut("人 &&AI 写的&& 人", "写"))).toEqual(["H:人 ", "A:AI"]);
    });

    it("opens an inline AI span whose opener went", () => {
      expect(cut("人 &&AI 写的&& 人", "人 &&A", "人 &&A")).toBe("&&I 写的&& 人");
    });

    it("keeps the span's [@key]", () => {
      expect(cut("人 &&AI 写的&&[@gpt] 人", "写")).toBe("人 &&AI&&[@gpt] ");
    });

    it("closes an island in an AI block", () => {
      expect(cut(BLOCK("AI @@我写的@@ AI"), "的", "@@ AI")).toBe(BLOCK("AI @@我写@@"));
      expect(owners(cut(BLOCK("AI @@我写的@@ AI"), "的", "@@ AI"))).toEqual(["A:AI ", "h:我写"]);
    });

    it("keeps owners when the range spans lines", () => {
      // The closer of the first span and the opener of the second go; what is left of both is the model's.
      expect(cut("人 &&AI 一&&\n\n&&AI 二&& 人", " 一", "&&AI")).toBe("人 &&AI 二&& 人");
      expect(cut("人 &&AI 一&&\n\n人 &&AI 二&& 人", " 一", "人 &&A")).toBe("人 &&AII 二&& 人");
    });

    it("removes what is left of a marker the range took part of", () => {
      expect(cut(BLOCK("AI @@人@@ 又"), "@人@@", "@人@@")).toBe(BLOCK("AI  又"));
      expect(cut("- 列表 &&AI 项 @@人@@ 又&& 尾", "项", "项 @@人@")).toBe("- 列表 &&AI  又&& 尾");
    });

    it("gives AI text without a key the key of the span it runs into", () => {
      // `&&AI 写&&&&又一段&&[@gpt]` is no span: the words stay the model's, under one key.
      expect(cut("人 &&AI 写的&& 人写的 &&又一段&&[@gpt] 尾", "的&&", "人写的 ")).toBe("人 &&AI 写又一段&&[@gpt] 尾");
    });

    it("closes an island in a cited blockquote", () => {
      expect(cut("> 引 @@我写@@ 文\n> [@a]", "写", "@@ 文")).toBe("> 引 @@我@@\n> [@a]");
      expect(owners(cut("> 引 @@我写@@ 文\n> [@a]", "写", "@@ 文"))).toEqual(["Q@a:引 ", "h:我"]);
    });

    it("keeps an island inside a quote on the line it writes anew", () => {
      expect(cut("书「他@@我@@说」[@a] 人 &&AI 写的&& 尾", "写")).toBe("书「他@@我@@说」[@a] 人 &&AI&& ");
    });

    it("leaves markers deleted by themselves deleted", () => {
      // The person editing the markers by hand.
      const s = make("人 &&AI&& 人");
      expect(del(s, 6, 8, "delete.selection").doc.toString()).toBe("人 &&AI 人");
      expect(del(s, 7, 8).doc.toString()).toBe("人 &&AI& 人");
      expect(cut("人 &&AI&&[@gpt] 人", "[@gpt]", "[@gpt]")).toBe("人 &&AI&& 人");
    });
  });

  it("removes the markers and the [@key] of a span that was emptied", () => {
    const s = make("人 &&又一段&&[@gpt] 尾");
    const a = s.doc.toString().indexOf("又");
    expect(del(s, a, a + 3, "delete.selection").doc.toString()).toBe("人  尾");
  });
});

describe("IME composition", () => {
  const compose = (state: EditorState, from: number, to: number, insert: string) =>
    state.update({
      changes: { from, to, insert },
      selection: EditorSelection.cursor(from + insert.length),
      userEvent: "input.type.compose",
    }).state;

  it("does not touch the document while composing, and remembers the text", () => {
    let s = make(BLOCK("AI|"));
    const at = s.selection.main.head;
    s = compose(s, at, at, "ni");
    expect(show(s)).toBe(BLOCK("AIni|"));
    s = compose(s, at, at + 2, "你");
    expect(show(s)).toBe(BLOCK("AI你|"));
    expect(s.field(pendingField)).toEqual([{ from: at, to: at + 1 }]);
  });

  it("wraps the composed text after the pause, outside the undo history", () => {
    let s = make(BLOCK("AI|"));
    const at = s.selection.main.head;
    s = compose(s, at, at, "你好");
    const spec = flushSpec(s, cfg)!;
    expect(spec).toBeTruthy();
    const tr = s.update(spec);
    expect(show(tr.state)).toBe(BLOCK("AI@@你好|@@"));
    expect(tr.annotation(Transaction.addToHistory)).toBe(false);
    expect(tr.state.field(pendingField)).toEqual([]);
  });

  it("follows later edits with the pending range", () => {
    let s = make(BLOCK("AI|"));
    const at = s.selection.main.head;
    s = compose(s, at, at, "你好");
    s = s.update({ changes: { from: 0, insert: "前" }, userEvent: "input.type.compose" }).state; // before it
    expect(s.field(pendingField)[0].from).toBe(at + 1 + 0);
  });

  it("does not track composition inside an island", () => {
    let s = make(BLOCK("AI @@我|@@"));
    const at = s.selection.main.head;
    s = compose(s, at, at, "你");
    expect(s.field(pendingField)).toEqual([]);
    expect(show(s)).toBe(BLOCK("AI @@我你|@@"));
  });

  it("just clears the pending range when switched off", () => {
    let s = make(BLOCK("AI|"));
    const at = s.selection.main.head;
    s = compose(s, at, at, "你");
    const spec = flushSpec(s, { enabled: () => false })!;
    const next = s.update(spec).state;
    expect(next.doc.toString()).toBe(BLOCK("AI你"));
    expect(next.field(pendingField)).toEqual([]);
  });
});

describe("undo after IME text was wrapped", () => {
  /** Type with the IME, let the pause wrap it, then undo the typed text the way history does. */
  function composeWrapUndo(body: string, typed: string) {
    let s = make(BLOCK(body));
    const at = s.selection.main.head;
    s = s.update({ changes: { from: at, insert: typed }, userEvent: "input.type.compose" }).state;
    s = s.update(flushSpec(s, cfg)!).state;
    const t = s.doc.toString();
    const a = t.indexOf(typed);
    const undo = s.update({ changes: { from: a, to: a + typed.length }, userEvent: "undo", filter: false });
    return { undo, state: undo.state };
  }

  it("leaves an empty pair behind without the cleanup (the bug)", () => {
    const { state } = composeWrapUndo("AI|", "你好");
    expect(state.doc.toString()).toBe(BLOCK("AI@@@@"));
  });

  it("removes the empty pair", () => {
    const { undo, state } = composeWrapUndo("AI|", "你好");
    const spec = cleanupSpec(state, undo.changes)!;
    expect(spec).toBeTruthy();
    const next = state.update(spec);
    expect(next.state.doc.toString()).toBe(BLOCK("AI"));
    expect(next.annotation(Transaction.addToHistory)).toBe(false);
  });

  it("removes it in the middle of an island that has other text", () => {
    const { undo, state } = composeWrapUndo("AI @@我@@|", "你好");
    // The IME text joined the existing island, so nothing is left over.
    expect(state.doc.toString()).toBe(BLOCK("AI @@我@@"));
    expect(cleanupSpec(state, undo.changes)).toBeNull();
  });

  it("needs no cleanup inside an inline AI span, and the AI text keeps its owner", () => {
    // The typed character becomes plain human text between two AI spans: no `@@` is involved.
    let s = make("人 &&AI |写的&&");
    const at = s.selection.main.head;
    s = s.update({ changes: { from: at, insert: "你" }, userEvent: "input.type.compose" }).state;
    s = s.update(flushSpec(s, cfg)!).state;
    const a = s.doc.toString().indexOf("你");
    const undo = s.update({ changes: { from: a, to: a + 1 }, userEvent: "undo", filter: false });
    expect(cleanupSpec(undo.state, undo.changes)).toBeNull();
    const kinds = visible(parse(undo.state.doc.toString())).map((c) => c.ch + c.kind);
    expect(kinds).toEqual(["人human", "Aai", "Iai", "写ai", "的ai"]);
  });

  it("leaves a literal @@@@ in human text alone", () => {
    const s = make("人写的 @@@@ 字|");
    const tr = s.update({ changes: { from: 5, to: 6 }, userEvent: "undo", filter: false });
    expect(cleanupSpec(tr.state, tr.changes)).toBeNull();
  });

  it("leaves a literal @@@@ far from the change alone", () => {
    const s = make(BLOCK("甲 @@@@ 乙 AI 丙|"));
    const t = s.doc.toString();
    const a = t.indexOf("丙");
    const tr = s.update({ changes: { from: a, to: a + 1 }, userEvent: "undo", filter: false });
    expect(cleanupSpec(tr.state, tr.changes)).toBeNull();
  });

  it("wraps text that redo puts back", () => {
    let s = make(BLOCK("AI|"));
    const at = s.selection.main.head;
    s = s.update({ changes: { from: at, insert: "你好" }, userEvent: "redo", filter: false }).state;
    expect(s.field(pendingField)).toEqual([{ from: at, to: at + 2 }]);
    s = s.update(flushSpec(s, cfg)!).state;
    expect(s.doc.toString()).toBe(BLOCK("AI@@你好@@"));
  });
});

describe("diffChanges", () => {
  const apply = (a: string, changes: ReturnType<typeof diffChanges>) => {
    let out = a;
    for (const c of [...changes].reverse()) out = out.slice(0, c.from) + c.insert + out.slice(c.to);
    return out;
  };

  it("reproduces the target", () => {
    for (const [a, b] of [
      ["ab c", "ab @@c@@"],
      ["@@ab@@c", "@@abc@@"],
      ["x@@a@@@@b@@y", "x@@ab@@y"],
      ["", "abc"],
      ["abc", ""],
    ]) {
      expect(apply(a, diffChanges(a, b))).toBe(b);
    }
  });

  it("keeps typed text in place when joining islands", () => {
    // The typed `c` must not be deleted and re-inserted.
    const changes = diffChanges("@@ab@@c", "@@abc@@");
    expect(changes).toEqual([
      { from: 4, to: 6, insert: "" },
      { from: 7, to: 7, insert: "@@" },
    ]);
  });
});

// ── Invariant: an edit never changes who owns the other characters ─────

import { parse, type ParseResult } from "../src/core";

function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

/** Visible non-space characters with their owner kind, and their source offsets. */
function visible(r: ParseResult): Array<{ ch: string; kind: string; at: number }> {
  const out: Array<{ ch: string; kind: string; at: number }> = [];
  for (const s of r.segments) {
    if (s.role !== "text") continue;
    for (let k = s.from; k < s.to; k++) {
      const ch = r.text[k];
      if (/\s/.test(ch)) continue;
      out.push({ ch, kind: s.attr.kind, at: k });
    }
  }
  return out;
}

describe("random typing and deleting", () => {
  const BASES = [
    BLOCK("AI 写的一段话，@@我补的@@，又是 AI 写的。"),
    BLOCK("第一行 AI\n\n第二行 @@我@@ AI\n\n- 列表 @@项@@"),
    "人写的 &&AI 写的&& 人写的 &&又一段 @@人@@ AI&&",
    BLOCK("> 引用里的 AI @@人@@") + "\n\n人写的",
    "人写的 「引用的话 @@人@@ 在里面」[@a] 之后",
    "> 引用的话 @@人@@ 在里面\n> [@a]\n\n之后",
    BLOCK("见 [[笔记]] 和 **加粗** 以及 `code` 的 AI @@我@@"),
  ];
  const ALPHABET = "abc你好我的 ";

  it("typing keeps every other character's owner and makes the typed one human", () => {
    const rand = rng(7);
    for (let round = 0; round < 300; round++) {
      // Links and bold are wrapped as a whole on purpose, so they stay out of this check.
      let s = make(BASES[round % (BASES.length - 1)]);
      for (let step = 0; step < 6; step++) {
        const before = parse(s.doc.toString());
        const chars = visible(before);
        // Cursor right after a random visible character. (Typing inside a `&&` line
        // edits the marker itself, which changes the structure on purpose.)
        const letters = chars.map((c, k) => (/[\p{L}\p{N}]/u.test(c.ch) ? k : -1)).filter((k) => k >= 0);
        const i = letters[Math.floor(rand() * letters.length)] + 1;
        const pos = chars[i - 1].at + 1;
        const ch = ALPHABET[Math.floor(rand() * ALPHABET.length)];
        s = type(s, ch, "input.type", { from: pos });
        const after = parse(s.doc.toString());
        if (ch === " ") {
          expect(visible(after).map((c) => c.ch + c.kind)).toEqual(chars.map((c) => c.ch + c.kind));
          continue;
        }
        const expected = chars.map((c) => c.ch + c.kind);
        // In human text the typed char is human; in AI text it must be human as well.
        expected.splice(i, 0, ch + "human");
        expect(visible(after).map((c) => c.ch + c.kind), `${JSON.stringify(before.text)} + ${ch} at ${pos}`).toEqual(expected);
      }
    }
  });

  it("deleting a visible character keeps every other owner", () => {
    const rand = rng(11);
    for (let round = 0; round < 300; round++) {
      let s = make(BASES[round % BASES.length]);
      for (let step = 0; step < 4; step++) {
        const before = parse(s.doc.toString());
        const chars = visible(before);
        if (!chars.length) break;
        // Letters only: deleting a delimiter (a quote mark, `*`) changes the structure on purpose.
        const letters = chars.map((c, k) => (/[\p{L}\p{N}]/u.test(c.ch) ? k : -1)).filter((k) => k >= 0);
        if (!letters.length) break;
        const i = letters[Math.floor(rand() * letters.length)];
        const at = chars[i].at;
        s = s.update({ changes: { from: at, to: at + 1 }, userEvent: "delete.backward" }).state;
        const after = parse(s.doc.toString());
        const expected = chars.map((c) => c.ch + c.kind);
        expected.splice(i, 1);
        expect(visible(after).map((c) => c.ch + c.kind), `${JSON.stringify(before.text)} - ${at}`).toEqual(expected);
      }
    }
  });
});

describe("moving lines", () => {
  /** What moveLineUp / moveLineDown of @codemirror/commands do to one line. */
  function moveLine(state: EditorState, line: number, forward: boolean) {
    const block = state.doc.line(line);
    const next = state.doc.line(forward ? line + 1 : line - 1);
    const changes = forward
      ? [{ from: block.to, to: next.to }, { from: block.from, insert: next.text + "\n" }]
      : [{ from: next.from, to: block.from }, { from: block.to, insert: "\n" + next.text }];
    return state.update({ changes, userEvent: "move.line" }).state;
  }
  const doc = (...lines: string[]) => lines.join("\n");

  it("keeps a human line human when the block closer moves above it", () => {
    const s = moveLine(make(doc("&& Claude", "AI 一", "&&", "人写的")), 4, false);
    expect(s.doc.toString()).toBe(doc("&& Claude", "AI 一", "@@人写的@@", "&&"));
  });

  it("keeps an AI line AI when it moves out of its block", () => {
    const s = moveLine(make(doc("&& Claude", "AI 一", "AI 二", "&&", "人写的")), 3, true);
    expect(s.doc.toString()).toBe(doc("&& Claude", "AI 一", "&&", "&&AI 二&&", "人写的"));
  });

  it("keeps an island human when its line moves out of a block", () => {
    const s = moveLine(make(doc("&& Claude", "AI 一@@我补的@@", "&&", "人写的")), 2, true);
    expect(s.doc.toString()).toBe(doc("&& Claude", "&&", "&&AI 一&&我补的", "人写的"));
  });

  it("leaves lines alone that move within one region", () => {
    const s = moveLine(make(doc("&& Claude", "AI 一", "AI 二", "&&")), 3, false);
    expect(s.doc.toString()).toBe(doc("&& Claude", "AI 二", "AI 一", "&&"));
  });

  it("only acts on the move-line command", () => {
    const st = make(doc("&& Claude", "AI 一", "&&", "人写的"));
    const next = st.update({ changes: [{ from: st.doc.line(3).from, to: st.doc.line(4).to, insert: "人写的\n&&" }], userEvent: "input.paste" }).state;
    expect(next.doc.toString()).toBe(doc("&& Claude", "AI 一", "人写的", "&&"));
  });
});

describe("pasting into a declared code block", () => {
  const FENCE = "```";
  const code = (decl: string, ...lines: string[]) => ["&& Claude", "", FENCE + "ts" + decl, ...lines, FENCE, "", "&&"].join("\n");
  const paste = (state: EditorState, at: number, insert: string) =>
    state.update({ changes: { from: at, insert }, userEvent: "input.paste" }).state;

  it("makes the marker longer when the pasted text has a run of the same length", () => {
    const st = make(code(" @@", "let @@a@@ = 1", "x"));
    const at = st.doc.toString().indexOf("x");
    expect(paste(st, at, "@@ -1 +1 @@ ").doc.toString()).toBe(code(" @@@", "let @@@a@@@ = 1", "@@ -1 +1 @@ x"));
  });

  it("leaves other pasted text and other lengths alone", () => {
    const st = make(code(" @@", "let @@a@@ = 1", "x"));
    const at = st.doc.toString().indexOf("x");
    expect(paste(st, at, "a@b @@@ ").doc.toString()).toBe(code(" @@", "let @@a@@ = 1", "a@b @@@ x"));
  });

  it("does not touch code that declares nothing", () => {
    const st = make(code("", "x"));
    expect(paste(st, st.doc.toString().indexOf("x"), "@@ ").doc.toString()).toBe(code("", "@@ x"));
  });
});

describe("moving text by drag and drop or by another plugin", () => {
  const doc = (...lines: string[]) => lines.join("\n");
  const run = (state: EditorState, changes: Array<{ from: number; to?: number; insert?: string }>, userEvent?: string) =>
    state.update({ changes, ...(userEvent ? { userEvent } : {}) }).state.doc.toString();

  it("keeps a dragged word human when it lands in an AI block", () => {
    const st = make(doc("&& Claude", "AI 一", "&&", "人 甲乙 丙"));
    const t = st.doc.toString();
    const cut = t.indexOf("甲乙");
    const at = t.indexOf("一") + 1;
    expect(run(st, [{ from: cut, to: cut + 2 }, { from: at, insert: "甲乙" }], "move.drop")).toBe(doc("&& Claude", "AI 一@@甲乙@@", "&&", "人  丙"));
  });

  it("keeps a dragged AI word AI when it leaves the block", () => {
    const st = make(doc("&& Claude", "AI 一二三", "&&", "人写的"));
    const t = st.doc.toString();
    const cut = t.indexOf("二三");
    expect(run(st, [{ from: cut, to: cut + 2 }, { from: t.length, insert: "二三" }], "move.drop")).toBe(doc("&& Claude", "AI 一", "&&", "人写的&&二三&&"));
  });

  it("follows lines that a plugin reorders without any event", () => {
    const st = make(doc("&& Claude", "AI 一", "&&", "人写的"));
    const from = st.doc.line(3).from;
    expect(run(st, [{ from, to: st.doc.length, insert: "人写的\n&&" }])).toBe(doc("&& Claude", "AI 一", "@@人写的@@", "&&"));
  });

  it("leaves undo alone", () => {
    const st = make(doc("&& Claude", "AI 一", "&&", "人写的"));
    const from = st.doc.line(3).from;
    expect(run(st, [{ from, to: st.doc.length, insert: "人写的\n&&" }], "undo")).toBe(doc("&& Claude", "AI 一", "人写的", "&&"));
  });

  it("ignores edits that are not a move", () => {
    const st = make(doc("&& Claude", "AI 一", "&&", "人写的"));
    expect(run(st, [{ from: st.doc.length, insert: "又一句" }])).toBe(doc("&& Claude", "AI 一", "&&", "人写的又一句"));
  });
});

describe("typing in a declared formula", () => {
  it("wraps what is typed in the declared marker", () => {
    const s = type(make(["&& Claude", "", "$$ %@@", "x = y|", "$$", "", "&&"].join("\n")), "z");
    expect(show(s)).toBe(["&& Claude", "", "$$ %@@", "x = y@@z|@@", "$$", "", "&&"].join("\n"));
  });
});
