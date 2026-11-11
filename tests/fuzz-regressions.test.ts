// What the fuzz tests (tests/fuzz.test.ts) found, each as a plain test with
// the smallest input. "Fixed" ones must keep passing. "Open" ones wait for a
// decision (see the fuzz report): it.fails marks behaviour expected to change,
// plain tests pin today's behaviour so that a change is noticed.

import { describe, expect, it } from "vitest";
import { parse, quoteText, signRevision } from "../src/core";
import { KNOWN_QUOTES } from "./arbitraries";
import { owners } from "./helpers";

const B = "\\";

/** A quote between two paragraphs of the person's own: three owners, in order, or something went wrong. */
const isolated = (q: string, key: string) => {
  const o = owners(`我写的前文\n\n${q}\n\n我写的后文`);
  return o.length === 3 && o[0] === "H:我写的前文" && o[1].startsWith(`Q@${key}:`) && o[2] === "H:我写的后文";
};

describe("fixed: parse stays fast on long lines", () => {
  // Each scan restarted for every candidate and ran to the end of the line.
  const cases: Array<[string, string]> = [
    ["code spans between closing quote marks with cites (cubic: 26 s at 20 000 characters)", "`a` 」[@k] "],
    ["inline math openers without a closer", "$a "],
    ["link destinations without a closer", "]("],
    ["closing quote marks with cites and no opening mark", "」[@k]"],
    ["many quotes with markers inside", "「&&」[@k]"],
    ["CriticMarkup messages without a closer", "{>>a "],
    ["CriticMarkup suggestions without a closer", "{~~a~>b "],
    ["CriticMarkup highlights undone by a code span", "{==`a==}` "],
  ];
  for (const [name, unit] of cases) {
    it(name, () => {
      const line = unit.repeat(Math.ceil(100_000 / unit.length));
      const t0 = performance.now();
      parse(line);
      expect(performance.now() - t0).toBeLessThan(1000);
    });
  }
});

describe("fixed: signRevision", () => {
  it("keeps an insertion in link text the model's when the result is signed again", () => {
    // The whole link becomes the model's (a link is never split); signing again used to hand it all back to the person.
    const o = "[t](https://x.y/&&)\n";
    const once = signRevision(o, "[甲t](https://x.y/&&)\n", "m").text;
    expect(owners(once)).toEqual(["A@m:[甲t](https://x.y/&&)"]);
    expect(signRevision(o, once, "m").text).toBe(once);
  });

  it("keeps the model ID of AI-block text that the revision moves out of the block", () => {
    const s = signRevision("&& (claude-x)\n的\n&& AI\n", "甲的\n&& AI\n", "m");
    expect(owners(s.text)).toEqual(["A@m:甲", "A@claude-x:的", "H:&& AI"]);
  });

  it("reports a line whose quote the revision dropped, instead of handing the quote to the person", () => {
    // A plain revision has no [@k]: the line had no quote left to refuse, and the quoted words silently became the person's.
    for (const [o, r] of [
      ['"x"[@k]\n', '甲"x"\n'],
      ["a「x」[@k]\n", "a甲「x」\n"],
      ['"&&"[@k]\n', '甲"&&"\n'],
      ["前\n\n> 引文\n> [@k]\n", "前甲\n\n> 引文\n"],
    ]) {
      const s = signRevision(o, r, "m");
      // Like every reported line it keeps the original (Q5b).
      expect(s.unmarked, JSON.stringify(o)).not.toEqual([]);
    }
  });

  it("treats a bare URL that runs into a link as one atom, so signing again changes nothing", () => {
    // `https://x.y/@@[` (the URL stops at 甲) and `[甲t](…)` share the `[`; the change spread over one and then
    // the other, in an order that gave a different result each time.
    const o = "https://x.y/@@[t](https://x.y/&&)\n";
    const once = signRevision(o, "https://x.y/@@[甲t](https://x.y/&&)\n", "m").text;
    expect(signRevision(o, once, "m").text).toBe(once);
  });

  it("signs a link the revision made out of two authors' words the same way each time", () => {
    // `&&!&&[t](u)` reads `![t](u)`, an image. The whole image went to the model, and signing that
    // again gave it all to the person. Since Q8 it is split as the original's markers split it.
    const o = "&&!&&[t](u)\n";
    const once = signRevision(o, "![t](u)\n", "m");
    expect(once.text).toBe(o);
    expect(signRevision(o, once.text, "m").text).toBe(once.text);
  });

  it("does not count its own escape backslash as a change when the result is signed again", () => {
    // `[@k&&[t](u)` is one link, and its literal && gets a backslash. Signing again saw the backslash as
    // the model's insertion and gave it the whole link.
    const o = "[@k&&[t](u)x\n";
    const once = signRevision(o, "[@k&&[t](u)x甲\n", "m").text;
    expect(owners(once)).toEqual([`H:[@k${B}&&[t](u)x`, "A@m:甲"]);
    expect(signRevision(o, once, "m").text).toBe(once);
  });

  it("closes the markers before a block reference, which only works at the end of the line", () => {
    // The atom ` ^id` starts with a space; when the insertion ended in that space the whole reference went
    // inside the markers, stopped being a reference, and signing again moved it back out.
    const o = "的 ^blockid\n";
    const once = signRevision(o, "的 甲 ^blockid\n", "m").text;
    expect(once).toBe("的 &&甲&&[@m] ^blockid\n");
    expect(signRevision(o, once, "m").text).toBe(once);
  });

  it("keeps the marks of AI text that ends in &, with the space inside the markers", () => {
    const s = signRevision("&&x & &&\n", "甲 x & \n", "m");
    expect(s.unmarked).toEqual([]);
    expect(owners(s.text)).toEqual(["A@m:甲 ", "A:x & "]);
  });
});

describe("fixed: untrusted quotes", () => {
  for (const [text, key] of KNOWN_QUOTES) {
    it(`keeps ${JSON.stringify(text)} the source's`, () => {
      expect(isolated(quoteText(text, key, { untrusted: true }), key)).toBe(true);
    });
  }

  it("escapes every ASCII punctuation mark and nothing else", () => {
    expect(quoteText("温度 %% 隐藏「x」", "heater", { untrusted: true })).toBe(`> 温度 ${B}%${B}% 隐藏「x」\n> [@heater]`);
  });

  it("starts a new line at \\r\\n, \\r and \\n, and trims nothing", () => {
    expect(quoteText(" a\r\nb\rc\n\n", "k", { untrusted: true })).toBe(">  a\n> b\n> c\n>\n>\n> [@k]");
  });

  it("refuses a key with whitespace or square brackets", () => {
    expect(() => quoteText("x", "a b", { untrusted: true })).toThrow(RangeError);
    expect(() => quoteText("x", "a]", { untrusted: true })).toThrow(RangeError);
  });

  it("keeps two quotes apart when one opens %% and the other closes it", () => {
    const q = (t: string, k: string) => quoteText(t, k, { untrusted: true });
    const o = owners(`前文\n\n${q("读数 %% 开始", "heater")}\n\n${q("结束 %% 读数", "lock")}\n\n后文`);
    expect(o.map((x) => x.split(":")[0])).toEqual(["H", "Q@heater", "Q@lock", "H"]);
  });
});

describe("Q1: quoteText's default output, for Markdown, keeps what it quotes the source's", () => {
  for (const [text, key] of KNOWN_QUOTES) {
    it(`keeps ${JSON.stringify(text)} the source's`, () => {
      expect(isolated(quoteText(text, key), key)).toBe(true);
    });
  }

  it("keeps two quotes apart when one opens %% and the other closes it", () => {
    const o = owners(`前文

${quoteText("读数 %% 开始", "heater")}

${quoteText("结束 %% 读数", "lock")}

后文`);
    expect(o.map((x) => x.split(":")[0])).toEqual(["H", "Q@heater", "Q@lock", "H"]);
  });
});

describe("fixed: CriticMarkup in quoteText's default output", () => {
  // A message in quoted text was read as one: hidden, and no one's.
  it("keeps a quoted {>>…<<} the source's", () => {
    expect(isolated(quoteText("{>><<}", "a"), "a")).toBe(true);
    expect(isolated(quoteText("a {>><<} b", "a"), "a")).toBe(true);
  });

  // The `{` was escaped, but the bare URL before it stopped at the `{` all the same, and took the backslash.
  it("keeps a quoted {>>…<<} after a bare URL the source's", () => {
    expect(isolated(quoteText("https://x.y/@@{>><<}", "a"), "a")).toBe(true);
  });

  // In raw HTML a backslash shows: an opener with no closer, which the parser reads as text anyway, is left alone.
  it("leaves an opener without a closer as it is", () => {
    expect(quoteText("> \t<!--{--的", "a")).not.toContain(`${B}{`);
  });
});

describe("open Q5: signRevision", () => {
  // An inline AI span can't start or end next to a literal & (the runs merge, SPEC §3.1). sign then can't
  // mark the line, and keeps the original there (Q5b): the model's change is not taken.
  it.fails("keeps the marks of AI text that starts with &", () => {
    const s = signRevision("&& & x&&\n", "甲  & x\n", "m");
    expect(s.unmarked).toEqual([]);
  });
});


describe("fixed: a tag the model changed", () => {
  it("is the model's as a whole, and signing the result again finds the same tag through its markers", () => {
    for (const [o, rev] of [
      ["#a\n", "#a甲\n"],
      ["#\n", "#甲\n"],
      ["标签 #学 吧", "标签 #学习 吧"],
    ]) {
      const s = signRevision(o, rev, "m").text;
      expect(s).toBe(rev.replace(/#\S*/, (t) => `&&${t}&&[@m]`));
      expect(signRevision(o, s, "m").text).toBe(s);
    }
  });
});
