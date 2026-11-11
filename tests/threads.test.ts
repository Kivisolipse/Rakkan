import { describe, expect, it } from "vitest";
import {
  lint,
  parse,
  parseBook,
  parseThreads,
  resolve,
  resolveSuggestions,
  sha1Hex,
  signRevision,
  stripThreads,
  suggestRevision,
  suggestionsOf,
  threadId,
} from "../src/core";

const MODEL = "claude-opus-5-5";
const BOOK = parseBook(["- @Claude: Claude (claude-opus-5-5) · AI", "- @GPT: GPT (gpt-5) · AI"].join("\n"));
const threads = (text: string) => parseThreads(text, BOOK);
const TCP = "TCP 三次握手是为了防止丢包。";

describe("CriticMarkup in the parser", () => {
  it("skips a message as a comment: its && is no marker and counts for no one", () => {
    const r = parse("人写的。{>>&&不是标记&&<<}");
    expect(r.stats).toMatchObject({ human: 4, ai: 0 });
    expect(r.spans).toEqual([]);
  });

  it("counts no delimiter and parses the marks between them", () => {
    const r = parse("为了{~~防止丢包~>&&同步&&[@claude-opus-5-5]~~}。");
    expect(r.stats.human).toBe(2 + 4 + 1);
    expect(r.stats.ai).toBe(2);
    const r2 = parse("{==防止==}{++&&新&&++}{--旧--}");
    expect(r2.stats).toMatchObject({ human: 3, ai: 1 });
  });

  it("reports an unclosed {>> and parses the && after it as usual", () => {
    const src = "人{>>没收尾 &&AI&&";
    const r = parse(src);
    expect(r.stats.ai).toBe(2);
    const issues = lint(r).map((i) => `${i.code}:${src.slice(i.from, i.to)}`);
    expect(issues).toEqual(["comment-unclosed:{>>"]);
  });

  it("leaves CriticMarkup in code alone", () => {
    expect(parse("`{>>&&x&&<<}`").stats.ai).toBe(0);
    expect(parse("```\n{>>&&x&&<<}\n```").stats.ai).toBe(0);
  });

  it("does not read a lone ~> or an unclosed opener as a delimiter", () => {
    expect(parse("a ~> b").stats.human).toBe(4);
    expect(parse("{~~a b").stats.human).toBe(5);
  });

  it("ends a bare URL where a message starts", () => {
    const t = threads("见 https://example.com/a{>>@Claude 对吗<<}");
    expect(t).toHaveLength(1);
    expect(t[0].anchor.text).toBe("见 https://example.com/a");
  });

  it("undoes a construct that a code span runs out of", () => {
    // The code span opens inside {== and closes after ==}: the code wins, the delimiters are text.
    const r = parse("{==a `b==} c`");
    expect(r.segments.some((s) => s.role === "syntax")).toBe(false);
  });
});

describe("threads", () => {
  it("reads a thread anchored to a {==…==}", () => {
    const [t] = threads("TCP 三次握手是为了{==防止丢包==}{>>@Claude 这句对吗？<<}{>>Claude: 不对。<<}{>>那四次挥手为什么多一次？<<}");
    expect(t.anchor).toMatchObject({ text: "防止丢包", marked: true, owner: "human" });
    expect(t.messages.map((m) => [m.speaker, m.text])).toEqual([
      [null, "@Claude 这句对吗？"],
      ["Claude", "不对。"],
      [null, "那四次挥手为什么多一次？"],
    ]);
    // The follow-up has no @: it goes to the agent that spoke last.
    expect(t.to).toEqual(["Claude"]);
    expect(t.status).toBe("waiting");
  });

  it("anchors a thread without {==…==} to the sentence before it", () => {
    const [t] = threads(`前一句。${TCP}{>>@Claude 对吗<<}`);
    expect(t.anchor).toMatchObject({ text: TCP, marked: false });
  });

  it("keeps closing quotes and brackets after a sentence end with the sentence before", () => {
    expect(threads("他说：“好。”她答：“行。”{>>@Claude 谁说的<<}")[0].anchor.text).toBe("她答：“行。”");
    expect(threads("前一句。」（括号里。）后一句{>>@Claude 问<<}")[0].anchor.text).toBe("后一句");
    expect(threads('He said "Hi." Then he left.{>>@Claude ok?<<}')[0].anchor.text).toBe("Then he left.");
  });

  it("finds several threads on one line, spaces allowed between messages", () => {
    const ts = threads("甲句。{>>@Claude 一<<} {>>Claude: 二<<}乙句{>>@GPT 三<<}");
    expect(ts).toHaveLength(2);
    expect(ts[0].messages).toHaveLength(2);
    expect(ts[0].anchor.text).toBe("甲句。");
    expect(ts[1].anchor.text).toBe("乙句");
    expect(ts[1].to).toEqual(["GPT"]);
  });

  it("knows a speaker from the book, by key or name, with either colon", () => {
    const [t] = threads("句。{>>@Claude 问<<}{>>注意: 这里要再查<<}{>>Claude：答<<}");
    expect(t.messages.map((m) => [m.speaker, m.agent])).toEqual([
      [null, false],
      [null, false],
      ["Claude", true],
    ]);
  });

  it("reads a thread no agent was called into as a note", () => {
    const [t] = threads("句。{>>注意: 期末要考<<}");
    expect(t.status).toBe("note");
    expect(t.to).toEqual([]);
  });

  it("derives the status from the last message", () => {
    const status = (msgs: string) => threads(`句。${msgs}`)[0].status;
    expect(status("{>>@Claude 问<<}")).toBe("waiting");
    expect(status("{>>@Claude 问<<}{>>Claude: 答<<}")).toBe("replied");
    expect(status("{>>@Claude 问<<}{>>Claude: 答<<}{>>✓<<}")).toBe("done");
    expect(status("{>>自己记一下<<}")).toBe("note");
  });

  it("skips records when it derives the status", () => {
    const [t] = threads("句。{>>@Claude 问<<}{>>Claude: 答<<}{>>was: 防止丢包<<}");
    expect(t.status).toBe("replied");
    expect(t.messages[2]).toMatchObject({ record: "was", speaker: null, text: "防止丢包" });
    // was and rejected are no author's key, even when a book names one so.
    const [u] = parseThreads("句。{>>@Claude 问<<}{>>rejected: 新字<<}", { ...BOOK, rejected: { key: "rejected", kind: "ai" } });
    expect(u.messages[1].record).toBe("rejected");
    expect(u.status).toBe("waiting");
  });

  it("tells who wrote the anchor", () => {
    expect(threads("{==&&AI 写的&&==}{>>@Claude 改<<}")[0].anchor.owner).toBe("ai");
    expect(threads("{==人和&&AI&&==}{>>@Claude 改<<}")[0].anchor.owner).toBe("mixed");
  });

  it("makes the ID from the first message and its place among threads that open the same way", () => {
    const ts = threads("甲。{>>@Claude 对吗<<}\n乙。{>>@Claude 对吗<<}\n丙。{>>@Claude 别的<<}");
    expect(ts.map((t) => t.id)).toEqual([threadId("@Claude 对吗", 0), threadId("@Claude 对吗", 1), threadId("@Claude 别的", 0)]);
    expect(threadId("@Claude 对吗", 0)).toBe(sha1Hex(new TextEncoder().encode("@Claude 对吗\n0")).slice(0, 8));
  });

  it("reads nothing nested: a suggestion inside {==…==} is the highlight's text", () => {
    const src = `为了{=={~~防止丢包~>同步~~}==}{>>@Claude 对吗<<}`;
    expect(threads(src)[0].anchor).toMatchObject({ text: "{~~防止丢包~>同步~~}", marked: true });
    expect(suggestionsOf(parse(src))).toEqual([]);
  });

  it("keeps the ID when a suggestion in the anchor is accepted", () => {
    const src = `TCP 三次握手是为了{~~防止丢包~>&&同步序列号&&[@${MODEL}]~~}。{>>@Claude 这句对吗？<<}{>>Claude: 不对<<}`;
    expect(threads(resolveSuggestions(src, true))[0].id).toBe(threads(src)[0].id);
  });
});

describe("sha1Hex", () => {
  it("matches known digests", () => {
    expect(sha1Hex(new Uint8Array())).toBe("da39a3ee5e6b4b0d3255bfef95601890afd80709");
    expect(sha1Hex(new TextEncoder().encode("abc"))).toBe("a9993e364706816aba3e25717850c26c9cd0d89d");
    expect(sha1Hex(new TextEncoder().encode("a".repeat(1000)))).toBe("291e9a6c66994949b57ba5e650361e98fc36b1ba");
  });
});

describe("suggestions", () => {
  const suggest = (original: string, revised: string) => {
    const s = suggestRevision(original, revised, MODEL);
    if (!s.ok) throw new Error(s.reason);
    return s;
  };

  it("wraps only the changed words", () => {
    const s = suggest(TCP, "TCP 三次握手是为了同步序列号。");
    expect(s.text).toBe(`TCP 三次握手是为了{~~防止丢包~>&&同步序列号&&[@${MODEL}]~~}。`);
    expect(s.count).toBe(1);
  });

  it("writes an insertion into a person's words as a suggestion too", () => {
    const s = suggest("我喜欢猫。", "我喜欢小猫。");
    expect(s.text).toBe(`我喜欢{++&&小&&[@${MODEL}]++}猫。`);
    expect(suggest("I like the cat.", "I like the cat a lot.").text).toBe(`I like the cat{++ &&a lot&&[@${MODEL}]++}.`);
  });

  it("writes a deletion as {--…--}", () => {
    expect(suggest("我非常喜欢猫。", "我喜欢猫。").text).toBe("我{--非常--}喜欢猫。");
  });

  it("keeps the new words and their marks whole, even where the diff would split them", () => {
    const s = suggest("the big dog barks.", "the small cat barks.");
    expect(suggestionsOf(parse(s.text))).toHaveLength(1);
    expect(s.text).toBe(`the {~~big dog~>&&small cat&&[@${MODEL}]~~} barks.`);
  });

  it("accepts to what signing the change directly writes, and rejects to the original", () => {
    const cases: Array<[string, string]> = [
      [TCP, "TCP 三次握手是为了同步序列号。"],
      ["我喜欢猫，也喜欢狗。", "我喜欢小猫，不喜欢狗。"],
      [`人写的&&AI 写的&&[@gpt-5]，又是人。`, `人改的&&AI 写的&&[@gpt-5]，又是人。`],
      ["第一段。\n\n第二段有个错字。", "第一段。\n\n第二段有个错别字。"],
    ];
    for (const [o, r] of cases) {
      const s = suggest(o, r);
      expect(resolveSuggestions(s.text, true, { history: false })).toBe(signRevision(o, r, MODEL).text);
      expect(resolveSuggestions(s.text, false, { history: false })).toBe(o);
    }
  });

  it("drops the {== ==} of a highlight the change touches and writes the suggestion in its place", () => {
    const src = "为了{==防止丢包==}{>>@Claude 对吗<<}";
    const want = `为了{~~防止丢包~>&&同步&&[@${MODEL}]~~}{>>@Claude 对吗<<}`;
    // Whether the revision kept the delimiters or dropped them itself.
    for (const rev of ["为了{==同步==}{>>@Claude 对吗<<}", "为了同步{>>@Claude 对吗<<}"]) {
      const s = suggest(src, rev);
      expect(s.text).toBe(want);
      expect(s.unhighlighted).toBe(1);
      expect(s.rejected).toBe("为了防止丢包{>>@Claude 对吗<<}");
      expect(s.accepted).toBe(`为了&&同步&&[@${MODEL}]{>>@Claude 对吗<<}`);
    }
    // The thread keeps its ID; its anchor is now the sentence, read as the original.
    const [before] = threads(src);
    const [after] = threads(want);
    expect(after.id).toBe(before.id);
    expect(after.anchor.text).toBe("为了防止丢包");
    // A highlight the change does not touch stays.
    expect(suggest("甲{==乙==}{>>@Claude 问<<}丙。", "甲{==乙==}{>>@Claude 问<<}丁。").text).toBe(`甲{==乙==}{>>@Claude 问<<}{~~丙~>&&丁&&[@${MODEL}]~~}。`);
  });

  it("splits a change over several lines into a suggestion on each", () => {
    const s = suggest("第一行有错子。\n第二行也有错子。", "第一行有错字。\n第二行也有错字。");
    expect(s.text).toBe(`第一行有错{~~子~>&&字&&[@${MODEL}]~~}。\n第二行也有错{~~子~>&&字&&[@${MODEL}]~~}。`);
  });

  it("refuses a change that adds or removes a line break in a person's words", () => {
    expect(suggestRevision("一句。", "一句。\n新的一行。", MODEL)).toMatchObject({ ok: false, reason: "multiline" });
    expect(suggestRevision("一句。\n二句。", "一句。二句。", MODEL)).toMatchObject({ ok: false, reason: "multiline" });
  });

  it("makes a change over a line break directly when it touches only AI text", () => {
    const o = `人写的。\n\n&& Claude (${MODEL})\n\n模型的一句。模型的二句。\n\n&&`;
    const r = `人写的。\n\n&& Claude (${MODEL})\n\n模型的一句。\n模型的二句。\n\n&&`;
    const s = suggest(o, r);
    expect(s.direct).toBe(1);
    expect(s.count).toBe(0);
    expect(s.text).toBe(signRevision(o, r, MODEL).text);
  });

  it("takes inline code into the suggestion whole", () => {
    expect(suggest("看 `foo()` 这里。", "看 `bar()` 这里。").text).toBe(`看 {~~\`foo()\`~>&&\`bar()\`&&[@${MODEL}]~~} 这里。`);
  });

  it("refuses a change where CriticMarkup can't be read: a comment, the frontmatter", () => {
    expect(suggestRevision("人。\n%%\n注释里一句\n%%", "人。\n%%\n注释里二句\n%%", MODEL)).toMatchObject({ ok: false, reason: "unwritable" });
    expect(suggestRevision("---\ntitle: 甲\n---\n人。", "---\ntitle: 乙\n---\n人。", MODEL)).toMatchObject({ ok: false, reason: "unwritable" });
  });

  it("refuses a change that signing can't mark (code without a declaration)", () => {
    expect(suggestRevision("```\nlet a = 1\n```", "```\nlet a = 2\n```", MODEL)).toMatchObject({ ok: false, reason: "unmarked" });
  });

  it("adds a record at the end of the thread on accept and on reject", () => {
    const src = `TCP 三次握手是为了{~~防止丢包~>&&同步序列号&&[@${MODEL}]~~}。{>>@Claude 这句对吗？<<}{>>Claude: 不对<<}`;
    expect(resolveSuggestions(src, true)).toBe(
      `TCP 三次握手是为了&&同步序列号&&[@${MODEL}]。{>>@Claude 这句对吗？<<}{>>Claude: 不对<<}{>>was: 防止丢包<<}`,
    );
    expect(resolveSuggestions(src, false)).toBe(`${TCP}{>>@Claude 这句对吗？<<}{>>Claude: 不对<<}{>>rejected: 同步序列号<<}`);
    // With the setting off, nothing is added.
    expect(resolveSuggestions(src, true, { history: false })).toBe(`TCP 三次握手是为了&&同步序列号&&[@${MODEL}]。{>>@Claude 这句对吗？<<}{>>Claude: 不对<<}`);
    expect(resolveSuggestions(src, false, { history: false })).toBe(`${TCP}{>>@Claude 这句对吗？<<}{>>Claude: 不对<<}`);
  });

  it("starts a thread of its own for a record when no thread is beside the suggestion, with no status", () => {
    const out = resolveSuggestions("我{--非常--}喜欢猫。", true);
    expect(out).toBe("我{>>was: 非常<<}喜欢猫。");
    expect(threads(out)[0].status).toBeNull();
  });

  it("says which records could not be written, and resolves the suggestion all the same", () => {
    const r = resolve(`甲{~~a<<}b~>&&c&&~~}。`, true);
    expect(r.text).toBe("甲&&c&&。");
    expect(r.unrecorded.map((u) => u.reason)).toEqual(["closer"]);
    expect(resolve(`甲{~~a~>&&c&&~~}。`, true).unrecorded).toEqual([]);
    // With records off, there is nothing to report.
    expect(resolve(`甲{~~a<<}b~>&&c&&~~}。`, true, { history: false }).unrecorded).toEqual([]);
  });

  it("adds one record per suggestion, each after its own thread", () => {
    const src = `甲{~~旧~>&&新&&~~}。{>>@Claude 一<<}乙{++&&加&&++}。{>>@Claude 二<<}`;
    expect(resolveSuggestions(src, true)).toBe("甲&&新&&。{>>@Claude 一<<}{>>was: 旧<<}乙&&加&&。{>>@Claude 二<<}{>>was: <<}");
  });
});

describe("stripThreads", () => {
  it("drops messages and records, reads open suggestions as rejected, keeps highlighted words", () => {
    const src = `TCP 三次握手是为了{==防止==}{~~丢包~>&&同步&&[@${MODEL}]~~}{>>@Claude 对吗<<}{>>was: x<<}，{++&&新&&++}完{--了--}。`;
    expect(stripThreads(src)).toBe("TCP 三次握手是为了防止丢包，完了。");
  });

  it("leaves Rakkan marks and CriticMarkup in code as they are", () => {
    const src = "&&AI&&[@gpt-5] `{>>x<<}`";
    expect(stripThreads(src)).toBe(src);
  });
});
