import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import {
  applyArchiveEdits,
  applyOwners,
  archiveNote,
  exportPandoc,
  exportPublish,
  plainWithMap,
  restoreNote,
} from "../src/core";
import { applyEdits, type TextEdit } from "../src/core/edits";

/** Reference back-to-front applicator matching the original convert() tie-breaking. */
function applyBackToFront(text: string, edits: ReadonlyArray<TextEdit>): string {
  const isInsert = (e: TextEdit) => (e.to === e.from ? 1 : 0);
  const sorted = [...edits].sort((a, b) => b.from - a.from || isInsert(a) - isInsert(b));
  let out = text;
  for (const e of sorted) out = out.slice(0, e.from) + e.insert + out.slice(e.to);
  return out;
}

describe("applyEdits", () => {
  it("returns the original string when given no edits", () => {
    expect(applyEdits("hello world", [])).toBe("hello world");
  });

  it("applies sorted and unsorted edits identically without mutating input", () => {
    const text = "0123456789";
    const sorted: TextEdit[] = [
      { from: 0, to: 0, insert: "[" },
      { from: 2, to: 4, insert: "AB" },
      { from: 6, to: 8, insert: "" },
      { from: 10, to: 10, insert: "]" },
    ];
    const unsorted: TextEdit[] = [sorted[2], sorted[0], sorted[3], sorted[1]];
    const snapshot = [...unsorted];

    expect(applyEdits(text, sorted)).toBe("[01AB4589]");
    expect(applyEdits(text, unsorted)).toBe("[01AB4589]");
    expect(unsorted).toEqual(snapshot);
  });

  it("places insertions before replacements at the same offset, matching back-to-front order", () => {
    const text = "abcdef";
    const insertFirst: TextEdit[] = [
      { from: 2, to: 2, insert: "INS" },
      { from: 2, to: 4, insert: "REP" },
    ];
    const replaceFirst: TextEdit[] = [
      { from: 2, to: 4, insert: "REP" },
      { from: 2, to: 2, insert: "INS" },
    ];

    expect(applyEdits(text, insertFirst)).toBe("abINSREPef");
    expect(applyEdits(text, replaceFirst)).toBe("abINSREPef");
    expect(applyEdits(text, insertFirst)).toBe(applyBackToFront(text, insertFirst));
    expect(applyEdits(text, replaceFirst)).toBe(applyBackToFront(text, replaceFirst));
  });

  it("handles already-sorted and unsorted archive edits via applyArchiveEdits", () => {
    const plain = "hello world";
    expect(applyArchiveEdits(plain, [])).toBe(plain);
    expect(
      applyArchiveEdits(plain, [
        [0, 0, "&&"],
        [5, 1, "—"],
        [11, 0, "&&"],
      ]),
    ).toBe("&&hello—world&&");
  });
});

function buildAnnotatedNote(lines: number): string {
  const out: string[] = [];
  for (let i = 0; i < lines; i++) {
    if (i % 40 === 0) out.push("&& Claude (claude-opus-5-5)");
    else if (i % 40 === 20) out.push("&&");
    else if (i % 5 === 0) out.push(`第 ${i} 行：人写的，&&模型补的一段话&&[@gpt]，书上说「纸短情长」[@fakebook]。`);
    else if (i % 5 === 1) out.push(`> 引用第 ${i} 行内容`);
    else if (i % 5 === 2) out.push(`> [@fakebook]`);
    else out.push(`普通第 ${i} 行，包含 &&AI 句子&&[@claude] 和 「原话」[@fakebook]。`);
  }
  return out.join("\n") + "\n";
}

function buildPlainAndOwners(lines: number): { plain: string; owners: string } {
  const plainLines: string[] = [];
  const ownerLines: string[] = [];
  for (let i = 0; i < lines; i++) {
    const line = `第 ${i} 行人写的，模型补的一段话，书上说「纸短情长」[@fakebook]，继续写。`;
    plainLines.push(line);
    ownerLines.push("H".repeat(8) + "A".repeat(8) + "H".repeat(line.length - 16));
  }
  return { plain: plainLines.join("\n") + "\n", owners: ownerLines.join("H") + "H" };
}

describe("large note scaling regression (4,400 lines)", () => {
  it("exports, archives, restores, and applies owners quickly with exact round-trip integrity", () => {
    const note = buildAnnotatedNote(4400);
    const { plain, owners } = buildPlainAndOwners(4400);
    const describeAttr = (a: { kind: string; key?: string }) =>
      a.kind === "human" ? null : { cls: "rk rk-ai", label: a.key ?? "Claude" };

    const tPub0 = performance.now();
    const published = exportPublish(note, { describe: describeAttr });
    const tPub = performance.now() - tPub0;

    const tPan0 = performance.now();
    const pandoc = exportPandoc(note);
    const tPan = performance.now() - tPan0;

    const tMap0 = performance.now();
    const mapped = plainWithMap(note);
    const tMap = performance.now() - tMap0;

    const tArch0 = performance.now();
    const archived = archiveNote(note);
    const tArch = performance.now() - tArch0;

    expect(archived).not.toBeNull();
    const tRes0 = performance.now();
    const restored = restoreNote(archived!.plain, {
      path: "large.md",
      sha256: archived!.sha256,
      edits: archived!.edits,
    });
    const tRes = performance.now() - tRes0;

    const tOwn0 = performance.now();
    const owned = applyOwners(plain, owners);
    const tOwn = performance.now() - tOwn0;

    // Correctness checks
    expect(published).toContain('<div class="rk-block');
    expect(published).toContain('<sup class="rk-cite">fakebook</sup>');
    expect(pandoc).toContain("::: {.rk-ai");
    expect(pandoc).toContain('[「纸短情长」]{.rk-quote author="fakebook"}[@fakebook]');
    expect(restored).toBe(note);
    expect(mapped.text).toBe(archived!.plain);
    expect(mapped.map.length).toBe(mapped.text.length);
    let mapMismatches = 0;
    for (let i = 0; i < mapped.map.length; i++) {
      if (mapped.map[i] >= 0 && note[mapped.map[i]] !== mapped.text[i]) mapMismatches++;
    }
    expect(mapMismatches).toBe(0);
    expect(owned).toContain("&&");
    expect(owned).toContain("「纸短情长」[@fakebook]");

    // Regression guards: all routines should stay far below the quadratic 1.3s–4.6s baseline.
    expect(tPub).toBeLessThan(1500);
    expect(tPan).toBeLessThan(1500);
    expect(tMap).toBeLessThan(1500);
    expect(tArch).toBeLessThan(1500);
    expect(tRes).toBeLessThan(500);
    expect(tOwn).toBeLessThan(1500);
  });
});
