import { readFileSync } from "node:fs";
import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import {
  aiFontRef,
  allGroupKeys,
  cssFamily,
  DEFAULT_HANDS,
  emptyGroup,
  faceSpecs,
  familyList,
  appNoteLang,
  notePreset,
  fontVar,
  frontmatterLang,
  frontmatterOf,
  frontmatterValue,
  handsBodyVars,
  handsCss,
  handsLangVars,
  isGeneric,
  loadHands,
  localNames,
  matchGroup,
  normalizeLang,
  parseFontLines,
  PRESET_STACKS,
  presetFor,
  presetGroup,
  quoteCss,
  scriptFamily,
  splitStack,
  stackFamilies,
  ungateHands,
  type HandsGroup,
  type HandsRole,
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
      "--rk-user-lead-human": "KaiTi,",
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
    expect(v["--rk-user-lead-human"]).toBe("KaiTi,");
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

  it("provides shared CSS font stack helpers and keeps FangSong non-generic", () => {
    expect(isGeneric("serif")).toBe(true);
    expect(isGeneric("ui-sans-serif")).toBe(true);
    expect(isGeneric("UI-Rounded")).toBe(true);
    expect(isGeneric("BlinkMacSystemFont")).toBe(true);
    expect(isGeneric("FangSong")).toBe(false);
    expect(isGeneric("fangsong")).toBe(false);
    expect(isGeneric('"serif"')).toBe(false);

    expect(splitStack(' "LXGW WenKai" , , Georgia , serif ')).toEqual(['"LXGW WenKai"', "Georgia", "serif"]);
    expect(familyList(`"LXGW WenKai", 'Noto Serif', serif, `)).toEqual(["LXGW WenKai", "Noto Serif", "serif"]);

    expect(quoteCss("LXGW WenKai")).toBe('"LXGW WenKai"');
    expect(quoteCss('A "B" \\ C')).toBe('"A \\"B\\" \\\\ C"');
    expect(cssFamily("serif")).toBe("serif");
    expect(cssFamily("ui-serif")).toBe("ui-serif");
    expect(cssFamily("ui-sans-serif")).toBe("ui-sans-serif");
    expect(cssFamily("FangSong")).toBe('"FangSong"');
    expect(cssFamily('A "B"')).toBe('"A \\"B\\""');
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

  it("reads a document's frontmatter through its closing line, however long, and no further", () => {
    const doc = Text.of(["---", `notes: "${"x".repeat(5000)}"`, "lang: ja", "---", "lang: ko", "body"]);
    expect(frontmatterValue(frontmatterOf(doc.iterLines()), "lang")).toBe("ja");
    expect(frontmatterOf(doc.iterLines()).split("\n")).toHaveLength(4);
    expect(frontmatterOf(Text.of(["---", "lang: en", "..."]).iterLines())).toBe("---\nlang: en\n...");
    function* noFrontmatter() {
      yield "Text";
      throw new Error("read past the first line");
    }
    expect(frontmatterOf(noFrontmatter())).toBe("");
    expect(frontmatterOf(Text.of([""]).iterLines())).toBe("");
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

describe("note language", () => {
  it("takes the app's language for a note that names none, the simplified Chinese fonts needing none", () => {
    expect(appNoteLang("zh")).toBeNull();
    expect(appNoteLang("zh-TW")).toBe("zh-Hant");
    expect(appNoteLang("ja")).toBe("ja");
    expect(appNoteLang("ko")).toBe("ko");
    expect(appNoteLang("en")).toBe("en");
    expect(appNoteLang("de")).toBe("en");
    expect(appNoteLang("")).toBe("en");
  });

  it("gives a language without fonts of its own the English ones", () => {
    expect(notePreset(null)).toBe("zh-Hans");
    expect(notePreset("zh-HK")).toBe("zh-Hant");
    expect(notePreset("en-GB")).toBe("en");
    expect(notePreset("de")).toBe("en");
    const css = readFileSync("styles.css", "utf8");
    expect(css).toContain(":where(.rk-lang:lang(en), .rk-lang:not(:lang(zh)):not(:lang(ja)):not(:lang(ko))) {");
  });
});

describe("hands stylesheet", () => {
  it("keeps the built-in fonts of styles.css in step with the presets", () => {
    const css = readFileSync("styles.css", "utf8");
    const block = (sel: string) => css.slice(css.indexOf(sel), css.indexOf("}", css.indexOf(sel)));
    // The human lists without their generic family, which the rules add.
    const stack = (id: keyof typeof PRESET_STACKS, role: "human" | "ai" | "quote") => (role === "human" ? PRESET_STACKS[id][role].replace(/, serif$/, "") : PRESET_STACKS[id][role]);
    const body = block("body {\n  --rk-hands-human-builtin");
    for (const role of ["human", "ai", "quote"] as const) expect(body).toContain(`--rk-hands-${role}-builtin: ${stack("zh-Hans", role)};`);
    // Japanese fonts would draw Chinese in Japanese forms, with the simplified characters from another font.
    expect(body).not.toMatch(/Hiragino Mincho|Yu Mincho|Yu Gothic|Hiragino Sans/);
    for (const id of ["zh-Hant", "ja", "ko", "en"] as const) {
      const b = block(`:where(.rk-lang:lang(${id})`);
      for (const role of ["human", "ai", "quote"] as const) expect(b).toContain(`--rk-hands-${role}-builtin: ${stack(id, role)};`);
    }
  });

  it("falls back to a serif for the author's words in AI text, and to the theme's font for body text", () => {
    const css = readFileSync("styles.css", "utf8");
    const rule = (sel: string) => {
      const at = css.indexOf(`${sel} {\n  font-family:`);
      expect(at).toBeGreaterThan(-1);
      return css.slice(at, css.indexOf(";", at));
    };
    const body = "body.rk-hands.rk-hands-text :where(.markdown-source-view .cm-content, .markdown-rendered, .rk-lang)";
    // After the whole chain, so that a language's list, which takes the place of the rest, has it too.
    expect(rule(`body.rk-hands :where(.rk-island),\n${body}`)).toMatch(/var\(--rk-hands-human-builtin\)\)\)\), serif$/);
    // The later rule, of the same weight, is the one body text takes.
    const own = css.lastIndexOf(`\n${body} {\n  font-family:`);
    expect(own).toBeGreaterThan(css.indexOf(`,\n${body} {`));
    expect(css.slice(own, css.indexOf(";", own))).toMatch(/var\(--rk-hands-human-builtin\)\)\)\), var\(--font-text, serif\)$/);
  });

  it("puts a family's or a model's font before the AI stack, so a font without CJK falls through to it", () => {
    const css = readFileSync("styles.css", "utf8");
    const rule = css.slice(css.indexOf("body.rk-hands :where(.rk-ai) {"));
    expect(rule.slice(0, rule.indexOf(";"))).toContain("font-family: var(--rk-f,) var(--rk-lang-font-ai,");
  });

  it("puts a language's fonts in place of the default group's per-script family and stack", () => {
    const css = readFileSync("styles.css", "utf8");
    const def = emptyGroup();
    def.human = { stack: "", perScript: { han: "SimSun" } };
    const ja = emptyGroup();
    ja.human = { stack: "Georgia, serif" };
    ja.ai = { stack: "", perScript: { kana: "Klee One" } };
    const h = on({ groups: { default: def, ja } });
    expect(handsBodyVars(h)["--rk-user-script-human"]).toBe(`"${scriptFamily("human", "default")}",`);
    const vars = handsLangVars(h, "ja")?.vars ?? {};
    // A stack of its own: nothing of the default group comes before it.
    expect(vars["--rk-lang-font-human"]).toBe("Georgia, serif");
    expect(Object.keys(vars).some((k) => k.includes("script"))).toBe(false);
    // Per-script fonts only: what follows them is what the stylesheet falls back on without a language.
    const ai = vars["--rk-lang-font-ai"] ?? "";
    const family = `"${scriptFamily("ai", "ja")}", `;
    expect(ai.startsWith(family)).toBe(true);
    for (const role of ["human", "ai", "quote"] as const) {
      const rule = css.slice(css.indexOf(`--rk-lang-font-${role}, `));
      const decl = rule.slice(0, rule.indexOf(";"));
      expect(decl).toMatch(new RegExp(`^--rk-lang-font-${role}, var\\(--rk-user-script-${role},\\) `));
      if (role === "ai") expect(decl).toBe(`--rk-lang-font-ai, var(--rk-user-script-ai,) ${ai.slice(family.length)})`);
    }
  });

  it("follows a stack that ends in no generic family with the built-in fonts of the note's language", () => {
    const css = readFileSync("styles.css", "utf8");
    const def = emptyGroup();
    def.human = { stack: `"Comic Neue"` };
    def.quote = { stack: "Georgia, serif" };
    const ja = emptyGroup();
    ja.human = { stack: "Klee One" };
    ja.ai = { stack: "Inter", perScript: { kana: "Klee One" } };
    const h = on({ groups: { default: def, ja } });
    const body = handsBodyVars(h);
    expect(body["--rk-user-lead-human"]).toBe(`"Comic Neue",`);
    expect(body["--rk-user-font-human"]).toBeUndefined();
    expect(body["--rk-user-font-quote"]).toBe("Georgia, serif");
    expect(body["--rk-user-lead-quote"]).toBeUndefined();
    expect(allGroupKeys("user")).toContain("--rk-user-lead-human");
    const vars = handsLangVars(h, "ja")?.vars ?? {};
    expect(vars["--rk-lang-font-human"]).toBe("Klee One, var(--rk-font-human-default, var(--rk-hands-human-builtin))");
    expect(vars["--rk-lang-font-ai"]).toBe(`"${scriptFamily("ai", "ja")}", Inter, var(--rk-font-ai-default, var(--rk-hands-ai-builtin))`);
    // The lead goes before the theme's and the built-in fonts, which stand where the default group sets no stack.
    for (const role of ["human", "ai", "quote"] as const) {
      const chain = `var(--rk-user-script-${role},) var(--rk-user-lead-${role},) var(--rk-user-font-${role}, var(--rk-font-${role}-default, var(--rk-hands-${role}-builtin)`;
      expect(css.split(chain).length - 1).toBe(role === "human" ? 4 : 2);
    }
  });

  it("writes stacks, family and model classes, and language groups, without per-script families", () => {
    const g = emptyGroup();
    g.human = { stack: "KaiTi", perScript: { han: "KaiTi" } };
    const css = handsCss(on({ groups: { default: g, ja: presetGroup("ja") }, familyFont: { claude: "Georgia" }, modelFont: { "gpt-5": "Inter", "@k": "Arial" } }), { langGroups: true });
    expect(css).toContain("--rk-user-lead-human: KaiTi,;");
    expect(css).not.toContain("Rakkan Human");
    expect(css).toContain(`.rk-fam-claude { --rk-f: var(${fontVar("fam", "claude")}),; }`);
    expect(css).toContain(`.rk-model-gpt-5 { --rk-f: var(${fontVar("model", "gpt-5")}),; }`);
    expect(css).toContain(`.rk-font-key-k { --rk-f: var(${fontVar("key", "k")}),; }`);
    expect(css).toContain(`.rk-lang[lang|="ja" i] {\n  --rk-lang-font-human: ${PRESET_STACKS.ja.human};`);
    expect(handsCss(on({ groups: { default: emptyGroup(), ja: presetGroup("ja") } }))).not.toContain('lang|="ja"');
  });

  it("gives a page without the plugin each AI text's font by a class, as the plugin does by style", () => {
    const hands = { familyFont: { claude: "Georgia", gpt: "Inter" }, modelFont: { "claude-opus-4-1": "Palatino", "@k": "Arial", "@g": "Verdana" } };
    const css = handsCss(on(hands));
    const rules = [...css.matchAll(/^\.([\w-]+) \{ --rk-f: (.*); \}$/gm)].map(([, cls, value]) => ({ cls, value }));
    const authors = {
      k: { key: "k", kind: "ai", name: "K", id: "claude-sonnet-4" },
      g: { key: "g", kind: "ai", name: "G", id: "gpt-5" },
    } as const;
    const base: StyleSettings = { familyColors: true, aiStyle: "color", quoteStyle: "color", forceStyle: "", familyStyle: {}, modelStyle: {}, authors, extraPrefixes: [] };
    const doc = { blocks: [], definitions: {} };
    for (const familyColors of [true, false]) {
      for (const key of ["claude-sonnet-4", "claude-opus-4-1", "k", "g", "gpt-5"]) {
        const res = resolve({ kind: "ai", explicit: true, key }, doc, { ...base, familyColors, hands: { enabled: true, ...hands } });
        const want = /--rk-f: (.*?);/.exec(res?.style ?? "")?.[1];
        expect(want, key).toBeDefined();
        // Same weight for every class: the last rule that applies wins.
        const classes = new Set(res?.cls.split(" "));
        expect(rules.filter((r) => classes.has(r.cls)).at(-1)?.value, `${key}, family colours ${familyColors}`).toBe(want);
      }
    }
  });

  it("picks each tag's group in the stylesheet as matchGroup does", () => {
    const g = (stack: string, more: Partial<HandsRole> = {}): HandsGroup => ({ human: { stack, ...more }, ai: { stack: "" }, quote: { stack: "" } });
    // Longer tags first: the stylesheet must not depend on the order the groups were added in.
    const h = on({ groups: { default: emptyGroup(), "ja-JP": g("JAJP"), "zh-Hant": g("HANT"), zh: g("ZH"), "zh-Hans": g("HANS"), ja: g("JA", { weight: "500" }), "zh-HK": g("ZHHK"), ko: emptyGroup() } });
    const css = handsCss(h, { langGroups: true });
    const rules = [...css.matchAll(/^(\.rk-lang\[[^{]+) \{\n([\s\S]*?)\n\}/gm)].map(([, sel, body]) => ({
      tags: [...sel.matchAll(/\[lang\|="([^"]+)" i\]/g)].map((m) => m[1].toLowerCase()),
      vars: Object.fromEntries([...body.matchAll(/(--[\w-]+): (.*);/g)].map((m) => [m[1], m[2]])),
    }));
    // `[lang|=x i]`: the tag itself or a longer one that begins with it, in any case.
    const matches = (tag: string, lang: string) => lang.toLowerCase() === tag || lang.toLowerCase().startsWith(tag + "-");
    const langs = ["zh", "zh-Hant", "zh-Hant-TW", "zh-TW", "zh-HK", "zh-MO", "zh-CN", "zh-SG", "zh-Hans-CN", "ja", "ja-JP", "JA-jp", "ja-Latn", "ko-KR", "fr"];
    for (const lang of langs) {
      const last = rules.filter((r) => r.tags.some((t) => matches(t, lang))).at(-1);
      const got = Object.fromEntries(Object.entries(last?.vars ?? {}).filter(([, v]) => v !== "initial"));
      expect(got, lang).toEqual(handsLangVars(h, normalizeLang(lang))?.vars ?? {});
    }
  });

  it("lifts the body class gate for a site that runs no plugin", () => {
    const css = [
      "body.rk-hands :where(.rk-ai) { a: 1; }",
      "body.rk-hands.rk-hands-text :where(.markdown-rendered) { b: 1; }",
      "body.rk-hands:where(.rk-mode-writing) :where(.rk-ai) { c: 1; }",
      ":where(.rk-lang:lang(ja)) { d: 1; }",
      ".rk-hands-preview { e: 1; }",
      '.rk-lang[lang|="ja" i] { f: 1; }',
    ].join("\n");
    const on = ungateHands(css, true);
    expect(on).toContain("body:not(.rk-no-hands) :where(.rk-ai) { a: 1; }");
    expect(on).toContain("body:not(.rk-no-hands):not(.rk-no-hands-text) :where(.markdown-rendered) { b: 1; }");
    expect(on).toContain("body:not(.rk-no-hands):where(.rk-mode-writing)");
    expect(on).toContain(":where(:lang(ja)) { d: 1; }");
    expect(on).toContain(".rk-hands-preview { e: 1; }");
    expect(on).toContain('\n[lang|="ja" i] { f: 1; }');
    const off = ungateHands(css, false);
    // Left gated on the plugin's body classes, which no site has.
    expect(off).toContain("body.rk-hands.rk-hands-text :where(.markdown-rendered) { b: 1; }");
    expect(off).toContain("body:not(.rk-no-hands) :where(.rk-ai) { a: 1; }");
    // The plugin's own stylesheet: nothing gated on .rk-hands is left.
    expect(ungateHands(readFileSync("styles.css", "utf8"), true)).not.toMatch(/body\.rk-hands(?![\w-])/);
  });

  it("keeps the weight of every gated selector on a site, above a theme's class rules", () => {
    const css = readFileSync("styles.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const selectors = [...css.matchAll(/([^{}]+)\{[^{}]*\}/g)].flatMap((m) => splitTop(m[1])).filter((s) => s.includes("body.rk-hands"));
    expect(selectors.length).toBeGreaterThan(5);
    for (const sel of selectors) for (const bodyText of [true, false]) expect(specificity(ungateHands(sel, bodyText)), sel).toEqual(specificity(sel));
    // Body text against the reading view's own font rule (`.markdown-preview-view`).
    const text = selectors.find((s) => s.includes(".rk-hands-text") && s.includes(".markdown-rendered"));
    expect(compare(specificity(ungateHands(text ?? "", true)), specificity(".markdown-preview-view"))).toBeGreaterThan(0);
  });

  it("keeps bold text, headings, code, formulas and source-mode tables out of the role fonts", () => {
    const css = readFileSync("styles.css", "utf8");
    const rule = (start: string) => css.slice(css.indexOf(start), css.indexOf("{", css.indexOf(start)));
    const bold = rule("body.rk-hands :where(strong");
    for (const s of ["strong", "h1", "h6", "th", ".cm-strong", ".cm-header"]) expect(bold).toContain(s);
    const code = rule("body.rk-hands :where(code, pre");
    for (const s of ["code", ".cm-inline-code", ".HyperMD-codeblock", ".cm-math", ".HyperMD-table-row"]) expect(code).toContain(s);
  });

  it("reads key = font lines", () => {
    expect(parseFontLines("claude = Georgia, serif\n\n bad\n=x\ngpt=Inter")).toEqual({ claude: "Georgia, serif", gpt: "Inter" });
  });

  it("rejects CSS injection and style-tag breakouts across all Hands fields while preserving valid typography", () => {
    const valid = loadHands({
      enabled: true,
      groups: {
        default: {
          human: {
            stack: PRESET_STACKS["zh-Hans"].human,
            weight: "500",
            sizeAdjust: "0.52",
            letterSpacing: "0.02em",
            features: '"palt", "kern" 1',
            variations: '"wght" 450, "opsz" 14',
          },
          ai: { stack: PRESET_STACKS.ja.ai },
          quote: { stack: PRESET_STACKS.ko.quote },
        },
      },
      familyFont: { claude: '"LXGW WenKai", Georgia, serif' },
      modelFont: { "gpt-5": "Inter, sans-serif", "@alice": '"霞鹜文楷"' },
    });
    const validCss = handsCss(valid, { langGroups: true });
    expect(validCss).toContain("霞鹜文楷");
    expect(validCss).toContain("--rk-user-weight-human: 500;");
    expect(validCss).toContain("--rk-user-size-adjust-human: 0.52;");
    expect(validCss).toContain("--rk-user-tracking-human: 0.02em;");
    expect(validCss).toContain('--rk-user-features-human: "palt", "kern" 1;');
    expect(validCss).toContain('--rk-user-variations-human: "wght" 450, "opsz" 14;');

    const loadedBad = loadHands({
      enabled: true,
      groups: {
        default: {
          human: {
            stack: 'serif; } </style><span data-rk-canary="hands"></span><style>',
            weight: "400; color: red",
            sizeAdjust: "0.5\nbody { color: red }",
            letterSpacing: "0.1em /* comment */",
            features: 'url("https://evil.example/x")',
            variations: '@import "https://evil.example/x.css"',
          },
          ai: { stack: '"unclosed' },
          quote: { stack: "Georgia\r\n}" },
        },
        'ja"] { body: red } </style>': { human: { stack: "Klee One" }, ai: { stack: "" }, quote: { stack: "" } },
      },
      familyFont: {
        claude: "Georgia; } body { color: red }",
        'evil } </style>': "Inter",
      },
      modelFont: {
        "gpt-5": "Inter } </style><script>alert(1)</script>",
      },
      vaultFonts: [
        { family: "Bad</style>Font", path: "bad.ttf" },
        { family: "Good Font", path: "good.ttf", weight: "400; }" },
      ],
    });
    expect(loadedBad.groups.default.human).toEqual({ stack: "" });
    expect(loadedBad.groups.default.ai).toEqual({ stack: "" });
    expect(loadedBad.groups.default.quote).toEqual({ stack: "" });
    expect(loadedBad.familyFont).toEqual({});
    expect(loadedBad.modelFont).toEqual({});
    expect(loadedBad.vaultFonts).toEqual([{ family: "Good Font", path: "good.ttf" }]);

    // Even when handsCss is called directly without loadHands, unsafe inputs are rejected.
    const directUnsafe: HandsSettings = {
      enabled: true,
      bodyText: false,
      tint: 20,
      langKey: "lang",
      groups: {
        default: {
          human: { stack: 'serif; } </style><span data-rk-canary="hands"></span><style>', weight: "400 }" },
          ai: { stack: "url(https://evil.example)" },
          quote: { stack: '@import "evil.css"' },
        },
        'en"] { --rk-injected: 1; } </style>': { human: { stack: "Georgia" }, ai: { stack: "" }, quote: { stack: "" } },
      },
      familyFont: { 'bad } body { color: red }': "Inter", claude: "Georgia; }" },
      modelFont: { "gpt-5": "Inter; }" },
      vaultFonts: [],
    };
    const css = handsCss(directUnsafe, { langGroups: true });
    expect(css).not.toContain("</style>");
    expect(css).not.toContain("data-rk-canary");
    expect(css).not.toContain("--rk-injected");
    expect(css).not.toContain("evil.example");
    expect(css).not.toContain("@import");
    expect(css).not.toContain("bad }");
    expect(aiFontRef(directUnsafe, "gpt-5", undefined, 'bad } body { color: red }')).toBeUndefined();
  });
});

/** A selector list split at its top-level commas. */
function splitTop(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === "(") depth++;
    else if (list[i] === ")") depth--;
    else if (list[i] === "," && !depth) {
      out.push(list.slice(from, i).trim());
      from = i + 1;
    }
  }
  out.push(list.slice(from).trim());
  return out.filter(Boolean);
}

type Spec = [number, number, number];
const compare = (a: Spec, b: Spec) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** Specificity as [ids, classes, types]: :where() counts nothing, :not() and :is() their weightiest argument. */
function specificity(sel: string): Spec {
  const out: Spec = [0, 0, 0];
  let s = sel;
  for (let m = /:(where|not|is)\(/.exec(s); m; m = /:(where|not|is)\(/.exec(s)) {
    let i = m.index + m[0].length;
    for (let depth = 1; depth; i++) depth += s[i] === "(" ? 1 : s[i] === ")" ? -1 : 0;
    if (m[1] !== "where") {
      const best = splitTop(s.slice(m.index + m[0].length, i - 1)).map(specificity).sort(compare).at(-1) ?? [0, 0, 0];
      best.forEach((n, k) => (out[k] += n));
    }
    s = `${s.slice(0, m.index)} ${s.slice(i)}`;
  }
  s = s.replace(/\([^)]*\)/g, "");
  out[1] += (s.match(/\[[^\]]*\]/g) ?? []).length;
  s = s.replace(/\[[^\]]*\]/g, "");
  out[0] += (s.match(/#[\w-]+/g) ?? []).length;
  out[1] += (s.match(/\.[\w-]+|:(?!:)[\w-]+/g) ?? []).length;
  out[2] += (s.match(/(?:^|[\s>+~])[a-z][\w-]*/gi) ?? []).length;
  return out;
}
