import { describe, expect, it } from "vitest";
import { rangePayload } from "../src/cm6/editor";
import { exportPandoc, exportPlain, exportPublish, parse } from "../src/core";

const NOTE = "为了{~~防止丢包~>&&同步序号&&[@claude-opus-5-5]~~}，{==重点==}{>>@Claude 看看<<}{>>Claude: 好<<}{++&&新句&&[@claude-opus-5-5]++}。{>>was: 旧<<}";

describe("exports leave threads out and read open suggestions as the original", () => {
  it("移除标记 (and PDF, which renders it)", () => {
    expect(exportPlain(NOTE)).toBe("为了防止丢包，重点。");
  });

  it("Pandoc and Publish", () => {
    for (const out of [exportPandoc(NOTE), exportPublish(NOTE, { describe: () => null })]) {
      expect(out).not.toMatch(/\{>>|<<\}|\{==|\{~~|\{\+\+|同步序号|新句/);
      expect(out).toContain("防止丢包");
    }
  });

  it("copy without markers", () => {
    const r = parse(NOTE);
    const p = rangePayload(r, 0, NOTE.length);
    expect(p.plain).toBe("为了防止丢包，重点。");
    expect(p.owners).toBe("H".repeat(p.plain.length));
    const ai = "&&模型的话&&[@claude-opus-5-5]{>>注<<}";
    expect(rangePayload(parse(ai), 0, ai.length)).toEqual({ plain: "模型的话", owners: "AAAA" });
  });
});
