import { describe, expect, it } from "vitest";
import { dropMarkerRuns, excerpt, findLoose, findPlain, findWithRegex, looseQuery, looseRegex, looseRegexSource, parse, plainIndex, replaceKeepingOwners, stripMarkers } from "../src/core";

describe("stripMarkers", () => {
  it("removes inline markers and cites but keeps other syntax", () => {
    const r = parse("这是&&**AI**&&[@gpt]，「引」[@a]，`a && b`");
    expect(stripMarkers(r).text).toBe("这是**AI**，「引」，`a && b`");
  });

  it("removes block lines with one surrounding blank line", () => {
    const r = parse("前\n\n&& Claude\n\n块@@人@@\n\n&&\n\n后");
    expect(stripMarkers(r).text).toBe("前\n\n块人\n\n后");
  });

  it("strips a range and maps back to source offsets", () => {
    const src = "人&&AI&&人";
    const s = stripMarkers(parse(src), 1, 8);
    expect(s.text).toBe("AI人");
    expect(s.map.map((i) => src[i]).join("")).toBe("AI人");
  });

  it("removes code declarations", () => {
    const r = parse("```ts &&&\nx = &&&1&&&\n```");
    expect(stripMarkers(r).text).toBe("```ts\nx = 1\n```");
  });

  it("never touches math", () => {
    const r = parse("$a && b$ 和 &&x&&");
    expect(stripMarkers(r).text).toBe("$a && b$ 和 x");
  });

  it("matches full-document stripping across block, line-ending, and declaration boundaries", () => {
    for (const eol of ["\n", "\r\n", "\r"]) {
      const src = [
        "前",
        "",
        "&& Claude",
        "",
        "块@@人@@",
        "",
        "&&",
        "",
        "```ts &&&",
        "x = &&&1&&&",
        "```",
        "",
        "后",
      ].join(eol);
      const r = parse(src);
      const full = stripMarkers(r);
      // Every offset in the document as a boundary around blocks, blank lines, and decl markers.
      const declSeg = r.segments.find((s) => s.mark === "decl")!;
      const offsets = new Set<number>([
        0,
        src.length,
        declSeg.from - 1,
        declSeg.from,
        declSeg.from + 1,
        declSeg.to,
      ]);
      for (const b of r.blocks) {
        for (const l of [b.openLine, b.closeLine]) {
          if (l === null) continue;
          for (const idx of [l - 1, l, l + 1, l + 2]) {
            const line = r.lines[idx];
            if (!line) continue;
            offsets.add(line.from);
            offsets.add(line.to);
            if (line.to + 1 <= src.length) offsets.add(line.to + 1);
          }
        }
      }
      const pts = [...offsets].sort((a, b) => a - b);
      for (let i = 0; i < pts.length; i++) {
        for (let j = i; j < pts.length; j++) {
          const from = pts[i];
          const to = pts[j];
          const sliced = stripMarkers(r, from, to);
          // For decl: original stripMarkers drops the space before decl only when decl itself overlaps [from, to),
          // so when to === declSeg.from the space at declSeg.from - 1 is kept.
          const expectedChars: string[] = [];
          const expectedMap: number[] = [];
          const fullMapSet = new Set(full.map);
          for (let k = from; k < to; k++) {
            const keptByFull = fullMapSet.has(k);
            const keptSpaceBeforeDecl = k === declSeg.from - 1 && to <= declSeg.from;
            if (keptByFull || keptSpaceBeforeDecl) {
              expectedChars.push(src[k]);
              expectedMap.push(k);
            }
          }
          expect(sliced.text).toBe(expectedChars.join(""));
          expect(sliced.map).toEqual(expectedMap);
        }
      }
    }
  });

  it("handles empty and inverted ranges without allocating", () => {
    const r = parse("人&&AI&&人");
    expect(stripMarkers(r, 3, 3)).toEqual({ text: "", map: [] });
    expect(stripMarkers(r, 5, 2)).toEqual({ text: "", map: [] });
  });

  it("allocates at most Math.max(0, to - from) bytes for its drop array", () => {
    const chunk = "&& Claude\n\nAI @@human@@ text.\n\n&&\n\nHuman &&ai&&[@gpt] text.\n\n";
    const src = chunk.repeat(500);
    const r = parse(src);
    const from = Math.floor(src.length / 2);
    const to = from + 100;

    let maxAlloc = 0;
    let totalAlloc = 0;
    const OrigU8 = globalThis.Uint8Array;
    globalThis.Uint8Array = new Proxy(OrigU8, {
      construct(target, args, newTarget) {
        const inst = Reflect.construct(target, args, newTarget) as Uint8Array;
        totalAlloc += inst.byteLength;
        if (inst.byteLength > maxAlloc) maxAlloc = inst.byteLength;
        return inst;
      },
    });
    try {
      const res = stripMarkers(r, from, to);
      expect(res.text.length).toBeGreaterThan(0);
    } finally {
      globalThis.Uint8Array = OrigU8;
    }
    expect(maxAlloc).toBeLessThanOrEqual(to - from);
    expect(totalAlloc).toBeLessThanOrEqual(to - from);
  });
});

describe("looseRegex", () => {
  it("matches across markers and formatting", () => {
    const re = looseRegex("分页机制");
    expect("这是分&&页@@机**制".match(re)?.[0]).toBe("分&&页@@机**制");
    expect("[[分页]]机制".match(looseRegex("分页机制"))?.[0]).toBe("分页]]机制");
  });

  it("matches across citations", () => {
    expect("写的&&[@claude]句子".match(looseRegex("写的句子"))?.[0]).toBe("写的&&[@claude]句子");
    expect("「引文」[@ji]，后文".match(looseRegex("」，"))?.[0]).toBe("」[@ji]，");
    expect("a [@b c] d".match(looseRegex("ad"))).toBeNull();
  });

  it("is case-insensitive unless told otherwise, and escapes regex syntax", () => {
    expect("Tw**ój**".match(looseRegex("twój"))?.[0]).toBe("Tw**ój");
    expect("STRASSE".match(looseRegex("straße"))).toBeNull();
    expect("aB".match(looseRegex("Ab", "g"))).toBeNull();
    expect("a.b".match(looseRegex("a.b"))?.[0]).toBe("a.b");
    expect("axb".match(looseRegex("a.b"))).toBeNull();
  });

  it("lets a run of whitespace match any run", () => {
    expect("分页\n\n机制".match(looseRegex("分页  机制"))?.[0]).toBe("分页\n\n机制");
  });

  it("stays linear on long runs of formatting characters", () => {
    const t0 = Date.now();
    looseRegex("ab").test("a" + "*".repeat(100000) + "c");
    looseRegex("ab").test("a" + "[@x]".repeat(25000) + "c");
    looseRegex("ab").test("a" + "[@".repeat(50000) + "c");
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("matches prose across citations even when query shares letters with the citation key", () => {
    expect("the&&[@claude] cat".match(looseRegex("the cat"))?.[0]).toBe("the&&[@claude] cat");
    expect("a **&&** b".match(looseRegex("a && b"))?.[0]).toBe("a **&&** b");
    expect("```ts".match(looseRegex("```"))?.[0]).toBe("```");
    expect("***".match(looseRegex("***"))?.[0]).toBe("***");
  });

  it("stays linear in findLoose on repeated gap characters and citation-key letters", () => {
    const gapChars = ["&", "*", "=", "~", "`", "[", "]", "@"];
    for (const ch of gapChars) {
      const t0 = performance.now();
      expect(findLoose(ch.repeat(100), ch.repeat(50) + "x")).toEqual([]);
      expect(performance.now() - t0).toBeLessThan(50);
    }
    const tAll = performance.now();
    expect(findLoose("@&*=~`[]".repeat(20), "@&*=~`[]".repeat(10) + "x")).toEqual([]);
    expect(performance.now() - tAll).toBeLessThan(50);

    const tCite1 = performance.now();
    expect(findLoose("[@a]".repeat(60), "a".repeat(30) + "x")).toEqual([]);
    expect(performance.now() - tCite1).toBeLessThan(50);

    const tCite2 = performance.now();
    expect(findLoose("a[@a]".repeat(60), "a".repeat(30) + "x")).toEqual([]);
    expect(performance.now() - tCite2).toBeLessThan(50);

    const tCite3 = performance.now();
    const distinctText = "a" + Array.from("bcdefghijklmnopqrst").map((c) => `[@${c}][@${c}]`).join("");
    expect(findLoose(distinctText, "abcdefghijklmnopqrstx")).toEqual([]);
    expect(performance.now() - tCite3).toBeLessThan(50);
  });
});

describe("replaceKeepingOwners", () => {
  const replace = (doc: string, n: number, query: string, text: string) => {
    const line = doc.split("\n")[n];
    const ranges = Array.from(line.matchAll(looseRegex(query)), (m) => ({ from: m.index, to: m.index + m[0].length }));
    return replaceKeepingOwners(line, parse(doc).lineContexts[n], ranges, text);
  };

  it("keeps the markers of a match that crosses them paired", () => {
    expect(replace("&&模型写的&&[@gpt]和人写的", 0, "的和", "Z")).toBe("&&模型写&&[@gpt]Z人写的");
    expect(replace("价格&&从三&&[@claude]涨到五", 0, "从三涨", "Y")).toBe("价格Y到五");
  });

  it("gives the typed text to the human, inside an AI block too", () => {
    expect(replace("&& Claude\n\nAI @@人写@@ 的话\n\n&&", 2, "写 的", "W")).toBe("AI @@人W@@话");
    expect(replace("&& Claude\n\nAI 的话 AI 的话\n\n&&", 2, "的话", "V")).toBe("AI @@V@@ AI @@V@@");
  });

  it("replaces every match on the line at once", () => {
    expect(replace("a&&b&&[@x]c a&&b&&[@x]c", 0, "abc", "Q")).toBe("Q Q");
  });

  it("declines lines whose markers it cannot rewrite", () => {
    expect(replace("「引的话」[@a]", 0, "引的", "X")).toBeNull();
  });
});

describe("looseQuery", () => {
  const re = (s: string) => `/${looseRegexSource(s)}/`;
  /** The regex a query became, as Obsidian compiles it (case-insensitive). */
  const compiled = (q: string) => new RegExp(looseQuery(q).slice(1, -1), "gmi");

  it("turns words and phrases into regexes", () => {
    expect(looseQuery("分页机制")).toBe(re("分页机制"));
    expect(looseQuery('"分页 机制" 公式')).toBe(`${re("分页 机制")} ${re("公式")}`);
    expect(looseQuery("-草稿")).toBe(`-${re("草稿")}`);
    expect(looseQuery("e-mail")).toBe(re("e-mail"));
  });

  it("keeps what is not the note's text, regexes, keywords and grouping", () => {
    expect(looseQuery("path:demo tag:#ai #ai [status:done] /a.b/")).toBe("path:demo tag:#ai #ai [status:done] /a.b/");
    expect(looseQuery('file:"my note" path:(a b) 机制')).toBe(`file:"my note" path:(a b) ${re("机制")}`);
    expect(looseQuery("(分页 OR 机制)")).toBe(`(${re("分页")} OR ${re("机制")})`);
    expect(looseQuery("line:分页机制 section:(a b)")).toBe(`line:${re("分页机制")} section:(${re("a")} ${re("b")})`);
    expect(looseQuery("match-case:Ab -task-todo:x")).toBe(`match-case:${re("Ab")} -task-todo:${re("x")}`);
    expect(looseQuery("[status:(a b)] c")).toBe(`[status:(a b)] ${re("c")}`);
  });

  it("leaves a regex or a phrase still being typed in one piece", () => {
    expect(looseQuery("/a b")).toBe("/a b");
    expect(looseQuery("/a\\/b/ c")).toBe(`/a\\/b/ ${re("c")}`);
    expect(compiled('"分页 机').test("介绍分页@@ 机制")).toBe(true);
    expect(compiled('"a \\"b').test('x a "b')).toBe(true);
  });

  it("keeps a phrase to whole words, as Obsidian does", () => {
    expect(compiled('"cat"').test("a ca**t** sat")).toBe(true);
    expect(compiled('"cat"').test("category")).toBe(false);
    expect(compiled('"cat"').test("concat")).toBe(false);
    expect(compiled('"分页"').test("介绍分页机制")).toBe(true);
    // The character before comes with the match, as in Obsidian's own phrase regex.
    expect(compiled('"cat"').exec("a cat")?.[0]).toBe(" cat");
  });

  it("stays linear on repeated gap characters and citation-key letters", () => {
    for (const ch of ["&", "*", "=", "~", "`", "@"]) {
      const re = compiled(ch.repeat(50) + "x");
      const t0 = performance.now();
      expect(re.test(ch.repeat(100))).toBe(false);
      expect(performance.now() - t0).toBeLessThan(50);
    }
    for (const ch of ["[", "]"]) {
      const re = compiled(`"${ch.repeat(50)}x"`);
      const t0 = performance.now();
      expect(re.test(ch.repeat(100))).toBe(false);
      expect(performance.now() - t0).toBeLessThan(50);
    }
    const citeRe = compiled("a".repeat(30) + "x");
    const t0 = performance.now();
    expect(citeRe.test("[@a]".repeat(60))).toBe(false);
    expect(citeRe.test("a[@a]".repeat(60))).toBe(false);
    expect(performance.now() - t0).toBeLessThan(50);
  });
});

describe("findPlain", () => {
  const src = "开头。\n\n&& Claude (claude-opus-5-5)\n\n介绍分页@@机制@@的段落。\n\n&&\n\n原创段落，&&AI 写的&&[@claude]句子。\n";
  const p = stripMarkers(parse(src));

  it("finds words split by markers and maps the hit back to the source", () => {
    const [hit] = findPlain(p, "分页机制");
    expect(src.slice(hit.from, hit.to)).toBe("分页@@机制");
    expect(p.text.slice(hit.plainFrom, hit.plainTo)).toBe("分页机制");
  });

  it("does not find text that only exists in markers", () => {
    expect(findPlain(p, "claude-opus")).toEqual([]);
    expect(findPlain(p, "[@claude]")).toEqual([]);
  });

  it("cuts an excerpt from the line, without markers", () => {
    const [hit] = findPlain(p, "AI 写的");
    expect(excerpt(p.text, hit.plainFrom, hit.plainTo)).toEqual({ before: "原创段落，", hit: "AI 写的", after: "句子。" });
    const short = excerpt(p.text, hit.plainFrom, hit.plainTo, 3, 1);
    expect(short).toEqual({ before: "…段落，", hit: "AI 写的", after: "句…" });
  });
});

describe("dropMarkerRuns", () => {
  it("drops markers from a fragment and keeps code operators", () => {
    expect(dropMarkerRuns("分页@@机制@@，&&AI 写的&&[@claude]")).toBe("分页机制，AI 写的");
    expect(dropMarkerRuns("if (a && b)")).toBe("if (a && b)");
  });
});

describe("findWithRegex", () => {
  it("matches identically to findLoose and safely reuses a global RegExp across calls", () => {
    const re = looseRegex("分页机制");
    const a = "第一处分页**机制**，第二处分&&页@@机制。";
    const b = "另一篇：[[分页]]机制";
    expect(findWithRegex(a, re)).toEqual(findLoose(a, "分页机制"));
    expect(findWithRegex(b, re)).toEqual(findLoose(b, "分页机制"));
    expect(findWithRegex(a, re, 1)).toEqual(findLoose(a, "分页机制", 1));
    expect(findWithRegex(a, re, 0)).toEqual([]);
  });

  it("supports non-global RegExp for single-hit lookups", () => {
    const re = looseRegex("vault", "i");
    expect(findWithRegex("first **va**ult and second vault", re, 1)).toEqual([{ from: 8, to: 15 }]);
  });
});

describe("plainIndex", () => {
  it("handles empty maps", () => {
    const empty = { text: "", map: [] };
    expect(plainIndex(empty, 0)).toBe(0);
    expect(plainIndex(empty, 5)).toBe(0);
  });

  it("maps exact matches, marker gaps, and end offsets", () => {
    // Source: "人&&AI&&人" -> stripped: "人AI人", map: [0, 3, 4, 7]
    const s = stripMarkers(parse("人&&AI&&人"));
    expect(s.map).toEqual([0, 3, 4, 7]);
    expect(plainIndex(s, 0)).toBe(0);
    expect(plainIndex(s, 1)).toBe(1); // inside opening &&
    expect(plainIndex(s, 2)).toBe(1); // inside opening &&
    expect(plainIndex(s, 3)).toBe(1); // exact match 'A'
    expect(plainIndex(s, 4)).toBe(2); // exact match 'I'
    expect(plainIndex(s, 5)).toBe(3); // inside closing &&
    expect(plainIndex(s, 7)).toBe(3); // exact match trailing '人'
    expect(plainIndex(s, 8)).toBe(4); // end offset past last char
    expect(plainIndex(s, 99)).toBe(4);
  });
});
