import { describe, expect, it } from "vitest";
import { composeMessage, messageBody, parse, parseBook, parseThreads, replyInThread, replyModes, suggestionAt, threadAt, threadEntries, type MessageInsert, type ReplyMode } from "../src/core";

const BOOK = parseBook("- @Claude: Claude (claude-opus-5-5) · AI");
const apply = (text: string, m: MessageInsert | string | null) => {
  if (!m || typeof m === "string") throw new Error(`no insert: ${m}`);
  return text.slice(0, m.from) + m.insert + text.slice(m.to);
};
const compose = (text: string, from: number, to: number, key: string | null, words: string) => apply(text, composeMessage(parse(text), from, to, key, words));

describe("留言给…: where a new message goes", () => {
  it("highlights a selection and calls the agent", () => {
    const s = "TCP 三次握手是为了防止丢包。";
    const from = s.indexOf("防止");
    expect(compose(s, from, from + 4, "Claude", "这里对吗")).toBe("TCP 三次握手是为了{==防止丢包==}{>>@Claude 这里对吗<<}。");
    const t = parseThreads(compose(s, from, from + 4, "Claude", "这里对吗"), BOOK)[0];
    expect([t.anchor.text, t.status]).toEqual(["防止丢包", "waiting"]);
  });

  it("goes after the sentence the cursor is in, closing quotes included", () => {
    const s = "他说：「先这样。」然后走了。";
    expect(compose(s, 2, 2, "Claude", "为什么")).toBe("他说：「先这样。」{>>@Claude 为什么<<}然后走了。");
    expect(compose(s, s.indexOf("然后"), s.indexOf("然后"), null, "备注")).toBe("他说：「先这样。」然后走了。{>>备注<<}");
  });

  it("reads an ASCII full stop as a sentence end only before a space, a closing mark or the line's end", () => {
    const s = "Pi is 3.14 here. Next one";
    expect(compose(s, 0, 0, "Claude", "check")).toBe("Pi is 3.14 here.{>>@Claude check<<} Next one");
    expect(compose("No end at all  ", 0, 0, "Claude", "x")).toBe("No end at all{>>@Claude x<<}  ");
  });

  it("never stops inside code, a link or a message, and passes a span's closing markers", () => {
    const s = "看 `a. b` 和 [x](https://a.example/p.q) 吧。后文";
    expect(compose(s, 0, 0, "Claude", "?")).toBe("看 `a. b` 和 [x](https://a.example/p.q) 吧。{>>@Claude ?<<}后文");
    const ai = "人写的，&&模型写的。&&[@claude-opus-5-5]后文。";
    expect(compose(ai, 0, 0, "Claude", "?")).toBe("人写的，&&模型写的。&&[@claude-opus-5-5]{>>@Claude ?<<}后文。");
  });

  it("joins a thread already after the sentence as its last message", () => {
    const s = "句子。{>>@Claude 一<<}{>>Claude: 二<<}后文";
    const out = compose(s, 0, 0, null, "三");
    expect(out).toBe("句子。{>>@Claude 一<<}{>>Claude: 二<<}{>>三<<}后文");
    expect(parseThreads(out, BOOK)[0].status).toBe("waiting");
  });

  it("refuses an empty message, <<}, a selection over lines and one cutting through code or a message", () => {
    const s = "跑 `npm test` 吧。{>>旧<<}\n第二行";
    const r = parse(s);
    expect(composeMessage(r, 0, 0, "Claude", "  ")).toBe("empty");
    expect(composeMessage(r, 0, 0, "Claude", "a<<}b")).toBe("closer");
    expect(composeMessage(r, 0, s.indexOf("第二") + 1, "Claude", "x")).toBe("multiline");
    expect(composeMessage(r, s.indexOf("npm"), s.indexOf("test"), "Claude", "x")).toBe("inside");
    expect(composeMessage(r, s.indexOf("吧"), s.indexOf("旧") + 1, "Claude", "x")).toBe("inside");
    expect(composeMessage(parse("```\ncode\n```"), 5, 5, "Claude", "x")).toBe("inside");
  });

  it("keeps a message on one line and doesn't call twice", () => {
    expect(messageBody("Claude", "一\n二")).toBe("@Claude 一 二");
    expect(messageBody("Claude", "@Claude 看看")).toBe("@Claude 看看");
    expect(messageBody(null, "备注")).toBe("备注");
  });
});

describe("回复这串", () => {
  const s = "句子。{>>@Claude 一<<} {>>Claude: 二<<}后文";
  it("finds the thread the cursor is in and adds a message without a prefix at its end", () => {
    const r = parse(s);
    expect(threadAt(r, s.indexOf("一"))).toBeDefined();
    expect(threadAt(r, s.indexOf("后文") + 1)).toBeUndefined();
    const out = apply(s, replyInThread(r, s.indexOf("二"), "那三呢"));
    expect(out).toBe("句子。{>>@Claude 一<<} {>>Claude: 二<<}{>>那三呢<<}后文");
    const t = parseThreads(out, BOOK)[0];
    expect([t.messages.length, t.to, t.status]).toEqual([3, ["Claude"], "waiting"]);
  });

  it("has nothing to reply to outside a thread", () => {
    expect(replyInThread(parse("没有留言。"), 1, "x")).toBeNull();
  });
});

describe("replying with or without calling the agent", () => {
  const open = "句子。{>>@Claude 一<<}{>>Claude: 二<<}后文";
  const closed = "句子。{>>@Claude 一<<}{>>Claude: 二<<}{>>✓<<}{>>was: 旧<<}后文";
  const reply = (s: string, mode: ReplyMode) => apply(s, replyInThread(parse(s), s.indexOf("一"), "三", mode));
  const state = (s: string) => {
    const t = parseThreads(s, BOOK)[0];
    return { status: t.status, texts: t.messages.filter((m) => !m.record).map((m) => m.text) };
  };
  const listed = (s: string) => threadEntries("a.md", s, { book: BOOK, to: "Claude" }).length;

  it("offers reply and close in an open thread, reopen and add in a closed one", () => {
    expect(replyModes(parse(open), open.indexOf("一"))).toEqual(["reply", "close"]);
    expect(replyModes(parse(closed), closed.indexOf("一"))).toEqual(["reopen", "add"]);
    expect(replyModes(parse(open), open.indexOf("后文") + 1)).toEqual([]);
    expect(replyInThread(parse(open), open.indexOf("一"), "三", "add")).toBe("state");
    expect(replyInThread(parse(closed), closed.indexOf("一"), "三", "reply")).toBe("state");
  });

  it("回复这串 calls the agent again", () => {
    const out = reply(open, "reply");
    expect(state(out)).toEqual({ status: "waiting", texts: ["@Claude 一", "二", "三"] });
    expect(listed(out)).toBe(1);
  });

  it("回复并结束 closes the thread without calling", () => {
    const out = reply(open, "close");
    expect(out).toBe("句子。{>>@Claude 一<<}{>>Claude: 二<<}{>>三<<}{>>✓<<}后文");
    expect(state(out)).toEqual({ status: "done", texts: ["@Claude 一", "二", "三", "✓"] });
    expect(listed(out)).toBe(0);
  });

  it("重新打开并回复 goes after the ✓ and its records, and opens the thread", () => {
    const out = reply(closed, "reopen");
    expect(out).toBe("句子。{>>@Claude 一<<}{>>Claude: 二<<}{>>✓<<}{>>was: 旧<<}{>>三<<}后文");
    expect(state(out)).toEqual({ status: "waiting", texts: ["@Claude 一", "二", "✓", "三"] });
    expect(listed(out)).toBe(1);
  });

  it("补充一句 goes before the last ✓, as a message of the thread, which stays closed", () => {
    const out = reply(closed, "add");
    expect(out).toBe("句子。{>>@Claude 一<<}{>>Claude: 二<<}{>>三<<}{>>✓<<}{>>was: 旧<<}后文");
    const t = parseThreads(out, BOOK);
    expect(t).toHaveLength(1);
    expect(t[0].id).toBe(parseThreads(closed, BOOK)[0].id);
    expect(state(out)).toEqual({ status: "done", texts: ["@Claude 一", "二", "三", "✓"] });
    expect(listed(out)).toBe(0);
  });
});

describe("the suggestion at the cursor", () => {
  it("is found with its delimiters", () => {
    const s = "为了{~~防止~>&&同步&&[@claude-opus-5-5]~~}。";
    expect(suggestionAt(parse(s), 0)).toBeUndefined();
    expect(suggestionAt(parse(s), s.indexOf("防"))?.type).toBe("sub");
    expect(suggestionAt(parse(s), s.indexOf("~~}") + 3)?.type).toBe("sub");
  });
});
