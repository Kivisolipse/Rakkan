import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  aiFontRef,
  DEFAULT_HANDS,
  emptyGroup,
  faceSpecs,
  fontVar,
  frontmatterLang,
  frontmatterValue,
  handsBodyVars,
  handsCss,
  handsLangVars,
  loadHands,
  localNames,
  matchGroup,
  normalizeLang,
  parseFontLines,
  PRESET_STACKS,
  presetFor,
  presetGroup,
  scriptFamily,
  stackFamilies,
  ungateHands,
  type HandsSettings,
} from "../src/cm6/hands";
import { resolve, type StyleSettings } from "../src/cm6/resolve";

const on = (over: Partial<HandsSettings> = {}): HandsSettings => ({ ...loadHands({}), enabled: true, ...over });

describe("hands settings", () => {
  it("is off by default and sets nothing while off", () => {
    expect(DEFAULT_HANDS.enabled).toBe(false);
    expect(handsBodyVars(loadHands({ groups: { default: presetGroup("ja") } }))).toEqual({});
    expect(handsLangVars(DEFAULT_HANDS, "ja")).toBeNull();
    expect(aiFontRef(DEFAULT_HANDS, "gpt-5", "g", "gpt")).toBeUndefined();
    expect(faceSpecs(loadHands({ vaultFonts: [{ family: "A", path: "a.ttf" }] }), () => "app://a")).toEqual([]);
    expect(handsCss(DEFAULT_HANDS)).toBe("");
  });

  it("reads whatever an older or hand-edited data.json holds", () => {
    expect(loadHands(null)).toEqual(DEFAULT_HANDS);
    expect(loadHands("x")).toEqual(DEFAULT_HANDS);
    const h = loadHands({
      enabled: true,
      tint: 400,
      langKey: "  ",
      groups: { zh_hant_tw: { human: { stack: "KaiTi", weight: 3, perScript: { han: "KaiTi", bogus: "x" } } }, "!!": {} },
      familyFont: { claude: "Georgia", gpt: 5, gemini: "  " },
      vaultFonts: [{ family: "A", path: "f/a.ttf" }, { family: "", path: "b.ttf" }, null],
    });
    expect(h.tint).toBe(60);
    expect(h.langKey).toBe("lang");
    expect(Object.keys(h.groups).sort()).toEqual(["default", "zh-Hant-TW"]);
    expect(h.groups["zh-Hant-TW"].human).toEqual({ stack: "KaiTi", perScript: { han: "KaiTi" } });
    expect(h.groups["zh-Hant-TW"].ai).toEqual({ stack: "" });
    expect(h.familyFont).toEqual({ claude: "Georgia" });
    expect(h.vaultFonts).toEqual([{ family: "A", path: "f/a.ttf" }]);
    expect(loadHands({ tint: -5 }).tint).toBe(0);
  });

  it("gives every load its own objects, never the defaults", () => {
    const a = loadHands({});
    a.groups.default.human.stack = "X";
    expect(DEFAULT_HANDS.groups.default.human.stack).toBe("");
  });
});

describe("hands variables", () => {
  it("writes only what is filled in, with the tint", () => {
    const v = handsBodyVars(on({ tint: 30, groups: { default: { human: { stack: "KaiTi", weight: "500" }, ai: { stack: "" }, quote: { stack: "", letterSpacing: "0.02em" } } } }));
    expect(v).toEqual({
      "--rk-hands-tint": "30%",
      "--rk-user-font-human": "KaiTi",
      "--rk-user-weight-human": "500",
      "--rk-user-tracking-quote": "0.02em",
    });
  });

  it("gives a role's per-script family a variable of its own, and leaves an empty stack unset", () => {
    const g = emptyGroup();
    g.ai = { stack: "", perScript: { latin: "Inter" } };
    g.human = { stack: "KaiTi", perScript: { han: "KaiTi" } };
    const v = handsBodyVars(on({ groups: { default: g } }));
    expect(v["--rk-user-script-ai"]).toBe(`"${scriptFamily("ai", "default")}",`);
    expect(v["--rk-user-font-ai"]).toBeUndefined();
    expect(v["--rk-user-script-human"]).toBe(`"${scriptFamily("human", "default")}",`);
    expect(v["--rk-user-font-human"]).toBe("KaiTi");
    // A var() in a body variable would be resolved on the body, out of reach of the note's language.
    for (const value of Object.values(v)) expect(value).not.toContain("var(");
  });

  it("sets family, model and key fonts, and points AI text at the closest one", () => {
    const h = on({ familyFont: { claude: "Georgia" }, modelFont: { "claude-opus-4-1": "Palatino", "@k": "Inter" } });
    const v = handsBodyVars(h);
    expect(v[fontVar("fam", "claude")]).toBe("Georgia");
    expect(v[fontVar("model", "claude-opus-4-1")]).toBe("Palatino");
    expect(v[fontVar("key", "k")]).toBe("Inter");
    expect(aiFontRef(h, "claude-opus-4-1", "k", "claude")).toBe(`var(${fontVar("model", "claude-opus-4-1")}),`);
    expect(aiFontRef(h, "claude-sonnet-4", "k", "claude")).toBe(`var(${fontVar("key", "k")}),`);
    expect(aiFontRef(h, "claude-sonnet-4", "x", "claude")).toBe(`var(${fontVar("fam", "claude")}),`);
    expect(aiFontRef(h, "gpt-5", "x", "gpt")).toBeUndefined();
  });

  it("drops generic families from a family's or a model's font, which goes before the AI stack", () => {
    const v = handsBodyVars(on({ familyFont: { claude: "Georgia, serif", gpt: "serif" }, modelFont: { "gpt-5": '"serif", system-ui' } }));
    expect(v[fontVar("fam", "claude")]).toBe("Georgia");
    // Nothing but generic families: kept as written.
    expect(v[fontVar("fam", "gpt")]).toBe("serif");
    // A quoted name is a font's name, not a generic family.
    expect(v[fontVar("model", "gpt-5")]).toBe('"serif"');
  });

  it("gives a note's container its language, and its group's variables when there is one", () => {
    const h = on({ groups: { default: emptyGroup(), ja: presetGroup("ja") } });
    const ja = handsLangVars(h, "ja-JP");
    expect(ja?.lang).toBe("ja-JP");
    expect(ja?.group).toBe("ja");
    expect(ja?.vars["--rk-lang-font-ai"]).toBe(PRESET_STACKS.ja.ai);
    expect(handsLangVars(h, "ko")).toEqual({ lang: "ko", group: null, vars: {} });
    expect(handsLangVars(h, null)).toBeNull();
  });

  it("puts the font variable on resolved AI text only while Hands is on", () => {
    const base: StyleSettings = { familyColors: true, aiStyle: "color", quoteStyle: "color", forceStyle: "", familyStyle: {}, modelStyle: {}, authors: {}, extraPrefixes: [] };
    const attr = { kind: "ai", explicit: true, key: "claude-opus-4-1" } as const;
    const doc = { blocks: [], definitions: {} };
    const hands = { enabled: true, familyFont: { claude: "Georgia" }, modelFont: {} };
    expect(resolve(attr, doc, { ...base, hands })?.style).toContain(`--rk-f: var(${fontVar("fam", "claude")}),;`);
    expect(resolve(attr, doc, { ...base, hands: { ...hands, enabled: false } })?.style ?? "").not.toContain("--rk-f");
  });
});

describe("hands languages", () => {
  it("normalizes language tags", () => {
    expect(normalizeLang("zh_hant_tw")).toBe("zh-Hant-TW");
    expect(normalizeLang(" EN-us ")).toBe("en-US");
    expect(normalizeLang("es-419")).toBe("es-419");
    expect(normalizeLang("中文")).toBeNull();
    expect(normalizeLang("en--US")).toBeNull();
    expect(normalizeLang(3)).toBeNull();
  });

  it("finds the group for a tag: itself, shorter tags, Chinese by region", () => {
    const groups = { default: 1, ja: 1, "zh-Hans": 1, "zh-Hant": 1, en: 1 };
    expect(matchGroup(groups, "ja-JP")).toBe("ja");
    expect(matchGroup(groups, "zh-TW")).toBe("zh-Hant");
    expect(matchGroup(groups, "zh-HK")).toBe("zh-Hant");
    expect(matchGroup(groups, "zh-CN")).toBe("zh-Hans");
    expect(matchGroup(groups, "zh-Hant-TW")).toBe("zh-Hant");
    expect(matchGroup({ default: 1, zh: 1 }, "zh-TW")).toBe("zh");
    expect(matchGroup(groups, "zh")).toBeNull();
    expect(matchGroup(groups, "fr")).toBeNull();
    expect(matchGroup(groups, "default")).toBeNull();
  });

  it("picks a preset for a new group", () => {
    expect(presetFor("ja")).toBe("ja");
    expect(presetFor("zh-Hant-HK")).toBe("zh-Hant");
    expect(presetFor("zh-TW")).toBe("zh-Hant");
    expect(presetFor("zh")).toBe("zh-Hans");
    expect(presetFor("en-GB")).toBe("en");
    expect(presetFor("fr")).toBeNull();
  });

  it("reads the language from the frontmatter text", () => {
    expect(frontmatterValue("---\ntitle: x\nlang: ja\n---\nbody", "lang")).toBe("ja");
    expect(frontmatterValue("---\r\nlang: \"zh-Hant\" # note\r\n---", "lang")).toBe("zh-Hant");
    expect(frontmatterValue("---\nlang: [ko, en]\n---", "lang")).toBe("ko");
    expect(frontmatterValue("---\nlang:\n  - en\n---", "lang")).toBe("en");
    expect(frontmatterValue("---\n  lang: ja\n---", "lang")).toBeNull();
    expect(frontmatterValue("---\ntitle: x\n---\nlang: ja", "lang")).toBeNull();
    expect(frontmatterValue("lang: ja", "lang")).toBeNull();
    expect(frontmatterValue("---\nlanguage: ja\n---", "language")).toBe("ja");
  });

  it("reads the language from the metadata cache's frontmatter", () => {
    expect(frontmatterLang({ lang: "ja_jp" }, "lang")).toBe("ja-JP");
    expect(frontmatterLang({ lang: ["ko"] }, "lang")).toBe("ko");
    expect(frontmatterLang({ lang: 1 }, "lang")).toBeNull();
    expect(frontmatterLang(null, "lang")).toBeNull();
  });
});

describe("hands font faces", () => {
  it("lists a stack's families without generics and variables", () => {
    expect(stackFamilies(`"LXGW WenKai", KaiTi, 'Kaiti SC', serif, system-ui, var(--x)`)).toEqual(["LXGW WenKai", "KaiTi", "Kaiti SC"]);
  });

  it("tries the full-name and PostScript spellings local() matches", () => {
    expect(localNames("Yu Gothic")).toEqual(["Yu Gothic", "Yu Gothic Regular", "YuGothic", "YuGothic-Regular"]);
    expect(localNames("Yu Gothic", true)).toEqual(["Yu Gothic Bold", "YuGothic-Bold", "YuGothicBold"]);
    expect(localNames("KaiTi")).toEqual(["KaiTi", "KaiTi Regular", "KaiTi-Regular"]);
  });

  it("loads vault fonts, and builds one family per role and group from the per-script fonts", () => {
    const g = emptyGroup();
    g.human.perScript = { han: "WenKai, KaiTi", latin: "Georgia" };
    const h = on({ groups: { default: g }, vaultFonts: [{ family: "WenKai", path: "fonts/w.ttf" }, { family: "Gone", path: "x.ttf" }] });
    const specs = faceSpecs(h, (p) => (p === "fonts/w.ttf" ? "app://w" : null));
    expect(specs[0]).toEqual({ family: "WenKai", source: `url("app://w")` });
    const han = specs.filter((s) => s.unicodeRange?.includes("U+4E00"));
    expect(han).toEqual([{ family: scriptFamily("human", "default"), source: `url("app://w")`, unicodeRange: expect.any(String) }]);
    const latin = specs.filter((s) => s.unicodeRange?.startsWith("U+0000"));
    expect(latin.map((s) => s.weight)).toEqual(["400", "700"]);
    expect(latin[0].source).toBe(`local("Georgia"), local("Georgia Regular"), local("Georgia-Regular")`);
    expect(specs.some((s) => s.family === "Gone")).toBe(false);
  });
});

describe("hands stylesheet", () => {
  it("keeps the built-in fonts of styles.css in step with the presets", () => {
    const css = readFileSync("styles.css", "utf8");
    const block = (sel: string) => css.slice(css.indexOf(sel), css.indexOf("}", css.indexOf(sel)));
    expect(block("body {\n  --rk-hands-human-builtin")).toContain(`--rk-hands-human-builtin: ${PRESET_STACKS["zh-Hans"].human};`);
    for (const id of ["zh-Hant", "ja", "ko", "en"] as const) {
      const b = block(`:where(.rk-lang:lang(${id}))`);
      for (const role of ["human", "ai", "quote"] as const) expect(b).toContain(`--rk-hands-${role}-builtin: ${PRESET_STACKS[id][role]};`);
    }
  });

  it("puts a family's or a model's font before the AI stack, so a font without CJK falls through to it", () => {
    const css = readFileSync("styles.css", "utf8");
    const rule = css.slice(css.indexOf("body.rk-hands :where(.rk-ai) {"));
    expect(rule.slice(0, rule.indexOf(";"))).toContain("font-family: var(--rk-f,) var(--rk-lang-script-ai,");
  });

  it("writes stacks, family and model classes, and language groups, without per-script families", () => {
    const g = emptyGroup();
    g.human = { stack: "KaiTi", perScript: { han: "KaiTi" } };
    const css = handsCss(on({ groups: { default: g, ja: presetGroup("ja") }, familyFont: { claude: "Georgia" }, modelFont: { "gpt-5": "Inter", "@k": "Arial" } }), { langGroups: true });
    expect(css).toContain("--rk-user-font-human: KaiTi;");
    expect(css).not.toContain("Rakkan Human");
    expect(css).toContain(`.rk-fam-claude { --rk-f: var(${fontVar("fam", "claude")}),; }`);
    expect(css).toContain(`.rk-model-gpt-5 { --rk-f: var(${fontVar("model", "gpt-5")}),; }`);
    expect(css).not.toContain(".rk-model-k");
    expect(css).toContain(`.rk-lang:lang(ja) {\n  --rk-lang-font-human: ${PRESET_STACKS.ja.human};`);
    expect(handsCss(on({ groups: { default: emptyGroup(), ja: presetGroup("ja") } }))).not.toContain(":lang(ja)");
  });

  it("lifts the body class gate for a site that runs no plugin", () => {
    const css = [
      "body.rk-hands :where(.rk-ai) { a: 1; }",
      "body.rk-hands.rk-hands-text :where(.markdown-rendered) { b: 1; }",
      "body.rk-hands:where(.rk-mode-writing) :where(.rk-ai) { c: 1; }",
      ":where(.rk-lang:lang(ja)) { d: 1; }",
      ".rk-hands-preview { e: 1; }",
    ].join("\n");
    const on = ungateHands(css, true);
    expect(on).toContain("body :where(.rk-ai) { a: 1; }");
    expect(on).toContain("body :where(.markdown-rendered) { b: 1; }");
    expect(on).toContain("body:where(.rk-mode-writing)");
    expect(on).toContain(":where(:lang(ja)) { d: 1; }");
    expect(on).toContain(".rk-hands-preview { e: 1; }");
    const off = ungateHands(css, false);
    expect(off).toContain("body.rk-hands-text-off :where(.markdown-rendered)");
    expect(off).toContain("body :where(.rk-ai) { a: 1; }");
    // The plugin's own stylesheet: nothing gated on .rk-hands is left.
    expect(ungateHands(readFileSync("styles.css", "utf8"), true)).not.toMatch(/body\.rk-hands(?![\w-])/);
  });

  it("reads key = font lines", () => {
    expect(parseFontLines("claude = Georgia, serif\n\n bad\n=x\ngpt=Inter")).toEqual({ claude: "Georgia, serif", gpt: "Inter" });
  });
});
