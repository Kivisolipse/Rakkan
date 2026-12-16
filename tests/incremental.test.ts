import { EditorSelection, EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { annotate } from "../src/cm6/annotate";
import { parseField } from "../src/cm6/parsefield";
import { _perfCounters, parse, Parser, type ParseResult } from "../src/core";

// Small deterministic PRNG so failures are reproducible.
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

const PIECES = [
  "&&", "@@", "&& Claude (claude-opus-5-5)", "\n", "\n\n", "```", "```ts @@", "~~~", "$", "$$",
  "%%", "「", "」", "[@k]", '"', "`", "> ", "\\", "人", "AI", " ", "&&&", "---\n", "@k: def",
];

function snapshot(r: ParseResult) {
  return {
    text: r.text,
    lines: r.lines,
    lineContexts: r.lineContexts,
    segments: r.segments,
    spans: r.spans,
    claims: r.claims,
    blocks: r.blocks,
    diagnostics: r.diagnostics,
    definitions: r.definitions,
    stats: r.stats,
    bodyStart: r.bodyStart,
  };
}

describe("memoised parser", () => {
  it("matches a fresh parse after random edits", () => {
    const rand = rng(42);
    const parser = new Parser();
    let doc = "前言\n\n&& Claude\n\n块里 @@人@@\n\n&&\n\n后记 &&AI&&";
    for (let step = 0; step < 1500; step++) {
      const pos = Math.floor(rand() * (doc.length + 1));
      if (rand() < 0.3 && doc.length > 0) {
        const len = Math.ceil(rand() * 6);
        doc = doc.slice(0, pos) + doc.slice(pos + len);
      } else {
        const piece = PIECES[Math.floor(rand() * PIECES.length)];
        doc = doc.slice(0, pos) + piece + doc.slice(pos);
      }
      if (doc.length > 600) doc = doc.slice(0, 300);
      const a = parser.parse(doc);
      const b = parse(doc);
      expect({ ...a, step }).toEqual({ ...b, step });
    }
  });

  it("parses ten thousand lines quickly", () => {
    const para = "人写的字，&&AI 写的字&&[@gpt]，「引文」[@a]。\n\n&& Claude\n\n块里 @@人@@ 和 `code && x`\n\n&&\n\n";
    const doc = para.repeat(1250); // 10k lines
    const parser = new Parser();
    let t = performance.now();
    parser.parse(doc);
    const cold = performance.now() - t;
    // Best of a few, so a garbage collection in the middle of one run does not decide it.
    let warm = Infinity;
    for (let k = 0; k < 5; k++) {
      const edited = doc.slice(0, 5000) + "新".repeat(k + 1) + doc.slice(5000);
      t = performance.now();
      parser.parse(edited);
      warm = Math.min(warm, performance.now() - t);
    }
    expect(cold).toBeLessThan(2000);
    expect(warm).toBeLessThan(cold);
  });
});

describe("dirty-range incremental parseField + annotate", () => {
  it("matches fresh parse(doc.toString()) across random edits with parseField and annotate", () => {
    const rand = rng(1337);
    const initial =
      "---\ntitle: Test\n---\n\n前言 &&AI&& 「引文」[@a]\n\n&& Claude\n\n块里 @@人@@ 和 `code`\n\n> 引一\n> 引二\n> [@k]\n\n&&\n\n```ts @@\ncode @@me@@\n```\n\n后记\n\n@a: Author A";
    let state = EditorState.create({
      doc: initial,
      extensions: [parseField, annotate({ enabled: () => true })],
    });
    expect(snapshot(state.field(parseField))).toEqual(snapshot(parse(state.doc.toString())));

    const singleChars = ["a", "人", " ", "\n", ">", "&", "@", "`", "$", "%"];
    const blockEdits = [
      "\n\n&& GPT\n\n模型文字\n\n&&\n\n",
      "\n```\ncode\n```\n",
      "\n$$\nx+y\n$$\n",
      "\n> 引用\n> [@k]\n",
      "\n%% comment\nline\n%%\n",
      "\n@z: Def Z\n",
      "\n---\nAnnotations:\n",
    ];

    for (let step = 0; step < 500; step++) {
      const len = state.doc.length;
      const roll = rand();
      let from = Math.floor(rand() * (len + 1));
      let to = from;
      let insert = "";
      let userEvent: string | undefined;

      if (roll < 0.35) {
        // Single-char insert or newline
        insert = singleChars[Math.floor(rand() * singleChars.length)];
        userEvent = "input.type";
      } else if (roll < 0.65 && len > 0) {
        // Deletion
        const delLen = Math.min(len - from, Math.ceil(rand() * 8));
        to = from + delLen;
        if (to === from && from > 0) from--;
        userEvent = "delete.backward";
      } else if (roll < 0.85) {
        // Structural / marker piece insert
        insert = PIECES[Math.floor(rand() * PIECES.length)];
        userEvent = rand() < 0.5 ? "input.paste" : undefined;
      } else {
        // Block-level edit
        insert = blockEdits[Math.floor(rand() * blockEdits.length)];
        userEvent = "input.paste";
      }

      // Keep document size bounded so 500 full-parse comparisons stay fast
      if (len > 900 && !insert) {
        from = Math.floor(len * 0.4);
        to = Math.floor(len * 0.7);
      } else if (len > 1100) {
        from = Math.floor(len * 0.4);
        to = Math.floor(len * 0.75);
        insert = "";
        userEvent = undefined;
      }

      const tr = state.update({
        changes: { from, to, insert },
        selection: EditorSelection.cursor(Math.min(from + insert.length, len - (to - from) + insert.length)),
        ...(userEvent ? { userEvent } : {}),
      });
      state = tr.state;

      const inc = state.field(parseField);
      const fresh = parse(state.doc.toString());
      // Only materialize stats on every 5th step (and the final step) to also exercise skipping stats across edits
      if (step % 5 === 0 || step === 499) {
        expect({ ...snapshot(inc), step }).toEqual({ ...snapshot(fresh), step });
      } else {
        expect({
          lines: inc.lines,
          lineContexts: inc.lineContexts,
          segments: inc.segments,
          spans: inc.spans,
          claims: inc.claims,
          blocks: inc.blocks,
          diagnostics: inc.diagnostics,
          definitions: inc.definitions,
          bodyStart: inc.bodyStart,
          step,
        }).toEqual({
          lines: fresh.lines,
          lineContexts: fresh.lineContexts,
          segments: fresh.segments,
          spans: fresh.spans,
          claims: fresh.claims,
          blocks: fresh.blocks,
          diagnostics: fresh.diagnostics,
          definitions: fresh.definitions,
          bodyStart: fresh.bodyStart,
          step,
        });
      }
    }
  });

  it("does not invoke codePoints() on unchanged lines or trigger full parse on localized edits in a 5,505-line note", () => {
    const para =
      "人写的字，&&AI 写的字&&[@gpt]，「引文」[@a]。\n\n&& Claude\n\n块里 @@人@@ 和 `code && x`\n\n&&\n\n";
    const repeats = Math.floor((5505 - 5) / 8);
    let doc = "---\ntitle: Long\n---\n\n" + para.repeat(repeats);
    while (doc.split("\n").length < 5505) doc += "\n尾部普通段落内容。";
    expect(doc.split("\n").length).toBe(5505);

    let state = EditorState.create({
      doc,
      extensions: [parseField, annotate({ enabled: () => true })],
    });
    // Warm up initial stats so unchanged lines are cached in lineStats
    const initialStats = state.field(parseField).stats;
    expect(initialStats.human).toBeGreaterThan(0);

    // 1. Plain single-char edit in the middle: zero full parses, zero codePoints during edit
    _perfCounters.reset();
    const mid = Math.floor(doc.length / 2);
    state = state.update({ changes: { from: mid, to: mid, insert: "新" } }).state;
    const afterPlain = state.field(parseField);
    expect(_perfCounters.fullParse).toBe(0);
    expect(_perfCounters.codePoints).toBe(0);

    // Reading stats after localized edit should only call codePoints() on the tiny dirty window (<< 5,505 lines)
    const statsAfterPlain = afterPlain.stats;
    expect(_perfCounters.codePoints).toBeGreaterThan(0);
    expect(_perfCounters.codePoints).toBeLessThan(30);
    expect(statsAfterPlain).toEqual(parse(state.doc.toString()).stats);

    // 2. AI-block typing through annotate: zero full parses, zero codePoints during edit
    _perfCounters.reset();
    const aiNeedle = "块里 @@人@@ 和";
    const aiPos = state.doc.toString().indexOf(aiNeedle, Math.floor(state.doc.length / 2)) + 2;
    state = state.update({
      changes: { from: aiPos, to: aiPos, insert: "字" },
      selection: EditorSelection.cursor(aiPos + 1),
      userEvent: "input.type",
    }).state;
    const afterAi = state.field(parseField);
    expect(_perfCounters.fullParse).toBe(0);
    expect(_perfCounters.codePoints).toBe(0);
    expect(afterAi.stats).toEqual(parse(state.doc.toString()).stats);

    // 3. breakSpans (Enter inside inline AI span): zero full parses, zero codePoints during edit
    _perfCounters.reset();
    const spanNeedle = "&&AI 写的字&&";
    const spanPos = state.doc.toString().indexOf(spanNeedle, Math.floor(state.doc.length / 2)) + 5;
    state = state.update({
      changes: { from: spanPos, to: spanPos, insert: "\n" },
      selection: EditorSelection.cursor(spanPos + 1),
      userEvent: "input.type",
    }).state;
    const afterBreak = state.field(parseField);
    expect(_perfCounters.fullParse).toBe(0);
    expect(_perfCounters.codePoints).toBe(0);
    expect(afterBreak.stats).toEqual(parse(state.doc.toString()).stats);

    // 4. Orphan deletion (deleting text + half of closing marker): zero full parses, zero codePoints during edit
    _perfCounters.reset();
    const delStart = state.doc.toString().indexOf(spanNeedle, Math.floor(state.doc.length * 0.6));
    state = state.update({
      changes: { from: delStart + 7, to: delStart + 9, insert: "" },
      selection: EditorSelection.cursor(delStart + 7),
      userEvent: "delete.backward",
    }).state;
    const afterOrphan = state.field(parseField);
    expect(_perfCounters.fullParse).toBe(0);
    expect(_perfCounters.codePoints).toBe(0);
    expect(afterOrphan.stats).toEqual(parse(state.doc.toString()).stats);
  });

  it("clears stale hasUnclosedFence metadata when an earlier edit closes the fence", () => {
    const initial = [
      "Header line",
      "Line 1",
      "Line 2",
      "Line 3",
      "```",
      "inside fence",
      "after line",
    ].join("\n");

    let state = EditorState.create({
      doc: initial,
      extensions: [parseField],
    });
    expect(state.field(parseField).diagnostics.some((d) => d.code === "unclosed-fence")).toBe(true);

    // Insert an opening fence on Line 2 so the original unclosed fence on line 4 closes it.
    const line2Pos = state.doc.line(3).from;
    state = state.update({
      changes: { from: line2Pos, to: line2Pos, insert: "```\n" },
    }).state;
    expect(snapshot(state.field(parseField))).toEqual(snapshot(parse(state.doc.toString())));
    expect(state.field(parseField).diagnostics.some((d) => d.code === "unclosed-fence")).toBe(false);

    // Subsequent edit after the former unclosed fence line must update incrementally (no stale full parse) and match fresh parse.
    _perfCounters.reset();
    const tailPos = state.doc.length;
    state = state.update({
      changes: { from: tailPos, to: tailPos, insert: " updated" },
    }).state;
    expect(_perfCounters.fullParse).toBe(0);
    expect(snapshot(state.field(parseField))).toEqual(snapshot(parse(state.doc.toString())));
  });
});
