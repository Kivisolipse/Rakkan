import { describe, expect, it } from "vitest";
import { notifyUrls, noteName, vaultPath } from "../mcp/notify";
import { parse, parseBook, parseThreads, replyTo, resolveSuggestions, signRevision, threadEntries, type ReplyOptions } from "../src/core";

const MODEL = "claude-opus-5-5";
const BOOK = parseBook(["- @Claude: Claude (claude-opus-5-5) · AI", "- @GPT: GPT (gpt-5) · AI"].join("\n"));
const O: ReplyOptions = { name: "Claude", model: MODEL, text: "改好了", book: BOOK };
const idOf = (note: string, k = 0) => parseThreads(note, BOOK)[k].id;

describe("rakkan_threads: the threads an agent sees", () => {
  const note = [
    "# 网络",
    "",
    "## 握手",
    "",
    "TCP 三次握手是为了{==防止丢包==}{>>@Claude 这里对吗<<}。下一句。",
    "第二行也在段落里。{>>自己记一笔<<}",
    "",
    "别的段落。{>>@GPT 看看<<}{>>GPT: 看过了<<}",
    "",
    "结束了。{>>@Claude 好<<}{>>✓<<}",
    "",
    "{++新的++}{>>was: 旧<<}",
  ].join("\n");

  it("gives id, path, line, headings, anchor, paragraph, messages, to and status", () => {
    const [t] = threadEntries("notes/a.md", note, { book: BOOK, to: "Claude" });
    expect(t).toEqual({
      id: idOf(note),
      path: "notes/a.md",
      line: 5,
      heading: ["网络", "握手"],
      anchor: { text: "防止丢包", owner: "human" },
      paragraph: "TCP 三次握手是为了防止丢包。下一句。\n第二行也在段落里。",
      messages: [{ speaker: "human", text: "@Claude 这里对吗" }],
      to: ["Claude"],
      status: "waiting",
    });
  });

  it("filters by who is called and by status; waiting is the default", () => {
    expect(threadEntries("a.md", note, { book: BOOK, to: "Claude" }).map((t) => t.status)).toEqual(["waiting"]);
    expect(threadEntries("a.md", note, { book: BOOK, to: "Claude", status: "done" }).map((t) => t.line)).toEqual([10]);
    expect(threadEntries("a.md", note, { book: BOOK, to: "GPT", status: "replied" })[0].messages[1]).toEqual({ speaker: "GPT", text: "看过了" });
    expect(threadEntries("a.md", note, { book: BOOK, status: "all" }).map((t) => t.status)).toEqual(["waiting", "replied", "done"]);
  });

  it("never lists a note to oneself or a thread of records only", () => {
    const all = threadEntries("a.md", note, { book: BOOK, status: "all" });
    expect(all.some((t) => t.messages.some((m) => m.text === "自己记一笔" || m.text === "旧"))).toBe(false);
  });
});

describe("rakkan_reply", () => {
  it("adds the reply at the end of the thread, signed with the name", () => {
    const note = "防止丢包。{>>@Claude 对吗<<}{>>补一句<<}后文";
    const r = replyTo(note, idOf(note), { ...O, text: " 对的 " });
    expect(r.ok && r.text).toBe("防止丢包。{>>@Claude 对吗<<}{>>补一句<<}{>>Claude: 对的<<}后文");
    expect(r.ok && r.thread.status).toBe("replied");
  });

  it("suggests changes to a person's words: accepting them is the direct edit, rejecting them the original", () => {
    const note = "TCP 三次握手是为了防止丢包。{>>@Claude 对吗<<}";
    const edits = [{ oldText: "防止丢包", newText: "同步序号" }];
    const r = replyTo(note, idOf(note), { ...O, edits });
    expect(r.ok && r.edits).toEqual([{ outcome: "suggested", suggestions: 1, direct: 0, unhighlighted: 0 }]);
    if (!r.ok) return;
    const withReply = (s: string) => s.replace("{>>@Claude 对吗<<}", "{>>@Claude 对吗<<}{>>Claude: 改好了<<}");
    expect(resolveSuggestions(r.text, true, { history: false })).toBe(withReply(signRevision(note, note.replace("防止丢包", "同步序号"), MODEL).text));
    expect(resolveSuggestions(r.text, false, { history: false })).toBe(withReply(note));
  });

  it("changes AI words directly, and a person's with direct unless keep-human", () => {
    const note = "&&模型写的句子。&&[@claude-opus-5-5]{>>@Claude 改<<}";
    const r = replyTo(note, idOf(note), { ...O, edits: [{ oldText: "句子", newText: "话" }] });
    expect(r.ok && r.edits[0].outcome).toBe("direct");
    expect(r.ok && r.text.includes("{~~")).toBe(false);

    const human = "人写的句子。{>>@Claude 改<<}";
    const d = replyTo(human, idOf(human), { ...O, direct: true, edits: [{ oldText: "句子", newText: "话" }] });
    expect(d.ok && d.edits[0].outcome).toBe("direct");
    const k = replyTo(human, idOf(human), { ...O, direct: true, keepHuman: true, edits: [{ oldText: "句子", newText: "话" }] });
    expect(k.ok && k.edits[0].outcome).toBe("suggested");
  });

  it("splits a passage over lines into suggestions within each line", () => {
    const note = "第一行有错字。\n第二行也有错字。{>>@Claude 改<<}";
    const r = replyTo(note, idOf(note), { ...O, edits: [{ oldText: "第一行有错字。\n第二行也有错字。", newText: "第一行没错字。\n第二行也没错字。" }] });
    expect(r.ok && r.edits).toEqual([{ outcome: "suggested", suggestions: 2, direct: 0, unhighlighted: 0 }]);
  });

  it("refuses a line break in a person's words and a code block, says which kind each edit is, and writes nothing", () => {
    const note = "第一行。\n第二行跑 `npm test` 看[文档](https://a.example/x)。{>>@Claude 改<<}\n\n```\nnpm ci\n```";
    const r = replyTo(note, idOf(note), {
      ...O,
      edits: [
        { oldText: "第一行。\n第二行", newText: "第一行。第二行" },
        { oldText: "npm test", newText: "npm run test" },
        { oldText: "npm ci", newText: "npm install" },
        { oldText: "没有的话", newText: "x" },
      ],
    });
    expect(r.ok).toBe(false);
    expect(r.edits.map((e) => (e.outcome === "failed" ? e.kind : e.outcome))).toEqual(["multiline", "suggested", "code", "not-found"]);
  });

  it("puts inline code and a link into a suggestion whole", () => {
    const note = "跑 `npm test` 看[文档](https://a.example/x)。{>>@Claude 改<<}";
    const r = replyTo(note, idOf(note), {
      ...O,
      edits: [
        { oldText: "npm test", newText: "npm run test" },
        { oldText: "https://a.example/x", newText: "https://a.example/y" },
      ],
    });
    expect(r.ok && r.text).toBe(
      "跑 {~~`npm test`~>&&`npm run test`&&[@claude-opus-5-5]~~} 看{~~[文档](https://a.example/x)~>&&[文档](https://a.example/y)&&[@claude-opus-5-5]~~}。{>>@Claude 改<<}{>>Claude: 改好了<<}",
    );
    const auto = "见 <https://e.example/f>。{>>@Claude 改<<}";
    const r2 = replyTo(auto, idOf(auto), { ...O, edits: [{ oldText: "/f", newText: "/g" }] });
    expect(r2.ok && r2.text.startsWith("见 {~~<https://e.example/f>~>")).toBe(true);
  });

  it("makes a line break in AI words directly", () => {
    const note = "&&模型的第一行。&&[@claude-opus-5-5]\n&&模型的第二行。&&[@claude-opus-5-5]{>>@Claude 合并<<}";
    const r = replyTo(note, idOf(note), { ...O, edits: [{ oldText: "第一行。\n模型的第二行", newText: "第一行，第二行" }] });
    expect(r.ok && r.edits[0].outcome).toBe("direct");
  });

  it("keeps the thread when an edit takes its highlight: the anchor reads as the old words", () => {
    const note = "句子{==防止丢包==}{>>@Claude 看看<<}。";
    const id = idOf(note);
    const r = replyTo(note, id, { ...O, edits: [{ oldText: "防止丢包", newText: "同步序号" }] });
    expect(r.ok && r.edits[0]).toMatchObject({ outcome: "suggested", unhighlighted: 1 });
    expect(r.ok && r.thread.id).toBe(id);
    expect(r.ok && r.thread.anchor.text).toBe("句子防止丢包");
  });

  it("rejects an unknown thread, an ambiguous passage and text that can't be one message", () => {
    const note = "重复。重复。{>>@Claude 看<<}";
    const id = idOf(note);
    expect(replyTo(note, "00000000", O)).toMatchObject({ ok: false });
    expect(replyTo(note, id, { ...O, edits: [{ oldText: "重复", newText: "x" }] }).edits[0]).toMatchObject({ kind: "ambiguous" });
    expect(replyTo(note, id, { ...O, text: "a<<}b" }).ok).toBe(false);
    expect(replyTo(note, id, { ...O, text: "两\n行" }).ok).toBe(false);
    expect(replyTo(note, id, { ...O, name: "was" }).ok).toBe(false);
  });

  it("writes a reply that parses clean", () => {
    const note = "防止丢包。{>>@Claude 对吗<<}";
    const r = replyTo(note, idOf(note), O);
    expect(r.ok && parse(r.text).diagnostics).toEqual([]);
  });
});

describe("--notify", () => {
  it("fills {title}, {body} and {url} URL-encoded; the body is the note's name by default", () => {
    const [u] = notifyUrls({ templates: ["https://push.example/send?t={title}&b={body}&u={url}"] }, "Claude", "/v/Vault/笔记 a.md", "回复");
    expect(u).toBe(`https://push.example/send?t=${encodeURIComponent("Claude replied to a comment")}&b=${encodeURIComponent("笔记 a")}&u=`);
  });

  it("adds the start of the reply with full, and an obsidian link with the vault's name", () => {
    const long = "字".repeat(150);
    const roots = ["D:\\Sync\\Notes"];
    const [u] = notifyUrls({ templates: ["{body}|{url}"], body: "full", vaultName: "My Vault", roots }, "Claude", "d:\\Sync\\Notes\\dir\\a.md", long);
    const [body, url] = u.split("|").map(decodeURIComponent);
    expect(body).toBe(`a: ${"字".repeat(99)}…`);
    expect(url).toBe("obsidian://open?vault=My%20Vault&file=dir%2Fa");
  });

  it("takes the note's path from the allowed directory that holds it, never from folder names", () => {
    expect(noteName("x/y/z.md")).toBe("z");
    const roots = ["/home/me/Vault", "/home/me/Vault/sub", "/srv/other"];
    expect(vaultPath("/home/me/Vault/a/b.md", roots)).toBe("a/b");
    expect(vaultPath("/home/me/Vault/sub/c.md", roots)).toBe("c");
    expect(vaultPath("/srv/other/Vault/d.md", roots)).toBe("Vault/d");
    expect(vaultPath("/home/me/Vaults/e.md", roots)).toBe("home/me/Vaults/e");
    expect(vaultPath("a/b.md", roots)).toBe("a/b");
  });
});
