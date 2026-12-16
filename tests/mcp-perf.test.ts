import { beforeEach, describe, expect, it, vi } from "vitest";
import * as authorsModule from "../src/core/authors";
import * as parseModule from "../src/core/parse";
import { parse, parseBook, stripMarkers } from "../src/core";
import { countNonSpace, createHandlers, humanLost, locate, shares } from "../mcp/server";

vi.mock("../src/core/parse", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/parse")>();
  return { ...actual, parse: vi.fn(actual.parse) };
});

vi.mock("../src/core/authors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/authors")>();
  return { ...actual, parseAuthor: vi.fn(actual.parseAuthor) };
});

describe("mcp/server optimizations", () => {
  beforeEach(() => {
    vi.mocked(parseModule.parse).mockClear();
    vi.mocked(authorsModule.parseAuthor).mockClear();
  });

  it("parses original once and signed.text once in rakkan_sign with --keep-human and name set", async () => {
    const initial = [
      "&& Alice",
      "",
      "Old AI line in named block.",
      "",
      "&&",
      "",
      "Paragraph 1: alpha beta gamma.",
      "Paragraph 2: delta epsilon zeta.",
      "Paragraph 3: eta theta iota.",
      "Paragraph 4: kappa lambda mu.",
      "Paragraph 5: nu xi omicron.",
      "",
    ].join("\n");

    let disk = initial;
    const handlers = createHandlers({
      readNote: async () => disk,
      writeNote: async (_path, content) => {
        disk = content;
      },
      loadBook: async () => ({}),
      keepHuman: true,
    });

    vi.mocked(parseModule.parse).mockClear();
    const res = await handlers.rakkan_sign({
      path: "note.md",
      model: "claude-opus-5-5",
      name: "Alice",
      edits: [
        { oldText: "Old AI line in named block.", newText: "Updated AI line in named block." },
        { oldText: "Paragraph 1: alpha beta gamma.", newText: "Paragraph 1: alpha beta gamma plus1." },
        { oldText: "Paragraph 2: delta epsilon zeta.", newText: "Paragraph 2: delta epsilon zeta plus2." },
        { oldText: "Paragraph 3: eta theta iota.", newText: "Paragraph 3: eta theta iota plus3." },
        { oldText: "Paragraph 4: kappa lambda mu.", newText: "Paragraph 4: kappa lambda mu plus4." },
      ],
    });

    expect(res).toContain("Signed");
    // Foreign block warning for Alice's unnamed-ID block should be filtered out because name === "Alice".
    expect(res).not.toContain("foreign-block");

    const calls = vi.mocked(parseModule.parse).mock.calls.map((c) => c[0]);
    const originalCount = calls.filter((s) => s === initial).length;
    const signedCount = calls.filter((s) => s === disk).length;
    expect(originalCount).toBe(1);
    expect(signedCount).toBe(1);
    // 5 direct-matching edits should do at most 3 full-document parses (original, revised, signed.text).
    expect(calls.length).toBeLessThanOrEqual(3);
  });

  it("parses at most mutated marker-free edits + 2 when edits match marker-free text", async () => {
    const initial = [
      "Line 1 &&one&&[@gpt-5] end.",
      "Line 2 &&two&&[@gpt-5] end.",
      "Line 3 &&three&&[@gpt-5] end.",
      "Line 4 &&four&&[@gpt-5] end.",
      "Line 5 &&five&&[@gpt-5] end.",
      "",
    ].join("\n");

    let disk = initial;
    const handlers = createHandlers({
      readNote: async () => disk,
      writeNote: async (_path, content) => {
        disk = content;
      },
      loadBook: async () => ({}),
      keepHuman: true,
    });

    vi.mocked(parseModule.parse).mockClear();
    const res = await handlers.rakkan_sign({
      path: "note.md",
      model: "claude-opus-5-5",
      edits: [
        { oldText: "Line 1 one end.", newText: "Line 1 one A end." },
        { oldText: "Line 2 two end.", newText: "Line 2 two B end." },
        { oldText: "Line 3 three end.", newText: "Line 3 three C end." },
        { oldText: "Line 4 four end.", newText: "Line 4 four D end." },
        { oldText: "Line 5 five end.", newText: "Line 5 five E end." },
      ],
    });

    expect(res).toContain("Signed");
    const calls = vi.mocked(parseModule.parse).mock.calls.map((c) => c[0]);
    // original (edit 1) + 4 intermediate revised states + final revised + signed.text = 7 (= 5 + 2)
    expect(calls.filter((s) => s === initial).length).toBe(1);
    expect(calls.filter((s) => s === disk).length).toBe(1);
    expect(calls.length).toBeLessThanOrEqual(7);
  });

  it("reuses cached Stripped view in locate across normalized/raw retries", () => {
    const doc = "Hello &&world&&[@gpt-5]\r\nSecond line\r\n";
    let computed = 0;
    let cached: ReturnType<typeof stripMarkers> | undefined;
    const getStripped = () => {
      if (!cached) {
        computed++;
        cached = stripMarkers(parse(doc));
      }
      return cached;
    };

    vi.mocked(parseModule.parse).mockClear();
    expect(() => locate(doc, "missing\r\ntext", getStripped)).toThrow(/not found/);
    expect(() => locate(doc, "missing\ntext", getStripped)).toThrow(/not found/);
    expect(computed).toBe(1);
    expect(vi.mocked(parseModule.parse)).toHaveBeenCalledTimes(1);

    const hit = locate(doc, "Hello world", getStripped);
    expect(doc.slice(hit.from, hit.to)).toBe("Hello &&world");
    expect(computed).toBe(1);
    expect(vi.mocked(parseModule.parse)).toHaveBeenCalledTimes(1);
  });

  it("accepts pre-parsed ParseResult and Stripped views in humanLost without extra parses", () => {
    const orig = "Human words and &&ai words&&[@gpt-5].";
    const rev = "Human and &&ai words&&[@gpt-5].";
    const origParsed = parse(orig);
    const revParsed = parse(rev);
    const origStripped = stripMarkers(origParsed);
    const revStripped = stripMarkers(revParsed);

    vi.mocked(parseModule.parse).mockClear();
    expect(humanLost(origParsed, revParsed, origStripped, revStripped)).toBe(5);
    expect(vi.mocked(parseModule.parse)).toHaveBeenCalledTimes(0);

    const wrapped = parse("&&Human words&&[@gpt-5] and &&ai words&&[@gpt-5].");
    expect(humanLost(origParsed, wrapped, origStripped, undefined, false)).toBe(0);
    expect(humanLost(origParsed, wrapped, origStripped, undefined, true)).toBe(10);
  });

  it("does not trigger an unhandled rejection when loadBook rejects and readNote fails in rakkan_sign", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const handlers = createHandlers({
        readNote: () => Promise.reject(new Error("read failed")),
        writeNote: async () => {},
        loadBook: () => Promise.reject(new Error("book failed")),
      });

      await expect(
        handlers.rakkan_sign({
          path: "note.md",
          model: "claude-opus-5-5",
          edits: [{ oldText: "a", newText: "b" }],
        }),
      ).rejects.toThrow("read failed");

      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("issues readNote and loadBook concurrently in the same tick for rakkan_lint", async () => {
    const events: string[] = [];
    let resolveNote!: (s: string) => void;
    let resolveBook!: (b: ReturnType<typeof parseBook>) => void;

    const handlers = createHandlers({
      readNote: () => {
        events.push("readNote:start");
        return new Promise((r) => {
          resolveNote = (v) => {
            events.push("readNote:end");
            r(v);
          };
        });
      },
      writeNote: async () => {},
      loadBook: () => {
        events.push("loadBook:start");
        return new Promise((r) => {
          resolveBook = (v) => {
            events.push("loadBook:end");
            r(v);
          };
        });
      },
    });

    const pending = handlers.rakkan_lint({ path: "note.md" });
    // Both must have started synchronously in the same tick before either resolves.
    expect(events).toEqual(["readNote:start", "loadBook:start"]);

    resolveBook(parseBook("- @ada: Ada Example · human"));
    resolveNote('"hello"[@ada]');
    const out = await pending;
    expect(out).toContain("note.md: no problems.");
  });

  it("starts loadBook concurrently with readNote before writeNote in rakkan_sign", async () => {
    const events: string[] = [];
    let resolveBook!: (b: ReturnType<typeof parseBook>) => void;
    let written = "";

    const handlers = createHandlers({
      readNote: async () => {
        events.push("readNote");
        return written || "Hello world.";
      },
      writeNote: async (_path, content) => {
        events.push("writeNote");
        written = content;
      },
      loadBook: () => {
        events.push("loadBook:start");
        return new Promise((r) => {
          resolveBook = (v) => {
            events.push("loadBook:end");
            r(v);
          };
        });
      },
    });

    const pending = handlers.rakkan_sign({
      path: "note.md",
      model: "claude-opus-5-5",
      edits: [{ oldText: "Hello world.", newText: "Hello kind world." }],
    });

    // Wait a microtask so readNote & writeNote can proceed while loadBook is still in-flight.
    await Promise.resolve();
    expect(events[0]).toBe("readNote");
    expect(events[1]).toBe("loadBook:start");

    resolveBook({});
    const out = await pending;
    expect(out).toContain("Signed 1 change");
    expect(events.indexOf("loadBook:start")).toBeLessThan(events.indexOf("writeNote"));
  });

  it("caches parseAuthor lookups and counts non-whitespace characters identically in shares", () => {
    const note = [
      "Human intro.",
      "&&first 😀\u00a0segment&&[@bot] and &&second\u3000segment&&[@bot] and &&third&&[@bot].",
      "",
      "&& Claude (claude-opus-5-5)",
      "",
      "Block text 🚀 here.",
      "",
      "&&",
      "",
      "@bot: Bot Name (bot-1) · ai",
    ].join("\n");

    const parsed = parse(note);
    vi.mocked(authorsModule.parseAuthor).mockClear();
    const out = shares(parsed);

    // parseAuthor should only be called once for @bot despite 3 segments with key "bot".
    expect(vi.mocked(authorsModule.parseAuthor)).toHaveBeenCalledTimes(1);
    // "first😀segment" (13) + "secondsegment" (13) + "third" (5) = 31; "Blocktext🚀here." = 15
    expect(out).toContain("AI by author: Bot Name (bot-1) 31, Claude (claude-opus-5-5) 15");
  });

  it("countNonSpace matches Array.from().filter(/\\S/) for all BMP code points and surrogate pairs", () => {
    let allBmp = "";
    for (let cp = 0; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      allBmp += String.fromCharCode(cp);
    }
    const sample = allBmp + "😀🎉\u{1F680} \t\n\r\u00a0\u3000\ufeff";
    const expected = Array.from(sample).filter((c) => /\S/.test(c)).length;
    expect(countNonSpace(sample, 0, sample.length)).toBe(expected);
  });
});
