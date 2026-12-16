// Hands: a typeface for each kind of author (the human hand in kaiti, the AI
// in a sans, quotes in a book serif). Pure, like colors.ts: the settings, the
// variables the plugin sets, the language of a note and the font faces to load
// are worked out here; styles.css does the rest.

import { isSafeFamilyId } from "./colors";
import { slug } from "./resolve";

const UNSAFE_CSS_RE = /[;{}<>\\]|\/\*|\*\/|url\s*\(|@import/i;

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

function hasBalancedQuotes(s: string): boolean {
  let q: '"' | "'" | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === q) q = null;
    } else if (ch === '"' || ch === "'") {
      q = ch;
    }
  }
  return q === null;
}

/** Return a trimmed CSS declaration value, or "" if it contains unsafe tokens or control characters. */
export function sanitizeCssValue(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const v = raw.trim();
  if (!v || hasControlChar(v) || UNSAFE_CSS_RE.test(v) || !hasBalancedQuotes(v)) return "";
  return v;
}

export const ROLES = ["human", "ai", "quote"] as const;
export type Role = (typeof ROLES)[number];

export const SCRIPTS = ["latin", "greekCyrillic", "han", "kana", "hangul", "cjkPunct"] as const;
export type ScriptId = (typeof SCRIPTS)[number];

/** One kind of author's type. An empty field sets nothing, so a theme's default or the built-in one shows. */
export interface HandsRole {
  /** A font-family stack. */
  stack: string;
  /** Fonts for single scripts, put together into one family that goes first in the stack. */
  perScript?: Partial<Record<ScriptId, string>>;
  weight?: string;
  /** font-size-adjust */
  sizeAdjust?: string;
  letterSpacing?: string;
  /** font-feature-settings, e.g. `"palt"` for Japanese. */
  features?: string;
  /** font-variation-settings */
  variations?: string;
}

export type HandsGroup = Record<Role, HandsRole>;

/** A font file in the vault, loaded under `family`; the weight and style the file gives, so that a family's files load as its faces. */
export interface VaultFont {
  family: string;
  path: string;
  weight?: string;
  style?: string;
}

export interface HandsSettings {
  enabled: boolean;
  /** Human-written body text in the human font too, not only the islands in AI text. */
  bodyText: boolean;
  /** Share of the family colour in review mode, 0–60 (percent). */
  tint: number;
  /** The frontmatter field that gives a note's language. */
  langKey: string;
  /** "default" and any BCP 47 tag. */
  groups: Record<string, HandsGroup>;
  /** AI font per family id. */
  familyFont: Record<string, string>;
  /** AI font per model ID or `@key`. */
  modelFont: Record<string, string>;
  vaultFonts: VaultFont[];
}

export const MAX_TINT = 60;

export const emptyGroup = (): HandsGroup => ({ human: { stack: "" }, ai: { stack: "" }, quote: { stack: "" } });

export const DEFAULT_HANDS: HandsSettings = {
  enabled: false,
  bodyText: false,
  tint: 22,
  langKey: "lang",
  groups: { default: emptyGroup() },
  familyFont: {},
  modelFont: {},
  vaultFonts: [],
};

/** Saved settings over the defaults, whatever shape an older or hand-edited data.json left them in. */
export function loadHands(saved: unknown): HandsSettings {
  const s = (saved && typeof saved === "object" ? saved : {}) as Partial<HandsSettings>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const role = (v: unknown): HandsRole => {
    const r = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
    const out: HandsRole = { stack: sanitizeCssValue(r.stack) };
    for (const k of ["weight", "sizeAdjust", "letterSpacing", "features", "variations"] as const) {
      const clean = sanitizeCssValue(r[k]);
      if (clean) out[k] = clean;
    }
    if (r.perScript && typeof r.perScript === "object") {
      const ps: Partial<Record<ScriptId, string>> = {};
      for (const id of SCRIPTS) {
        const v = sanitizeCssValue((r.perScript as Record<string, unknown>)[id]);
        if (v) ps[id] = v;
      }
      if (Object.keys(ps).length) out.perScript = ps;
    }
    return out;
  };
  const groups: Record<string, HandsGroup> = {};
  for (const [tag, g] of Object.entries(s.groups && typeof s.groups === "object" ? s.groups : {})) {
    const key = tag === "default" ? tag : normalizeLang(tag);
    if (!key) continue;
    const gg = (g && typeof g === "object" ? g : {}) as Record<string, unknown>;
    groups[key] = { human: role(gg.human), ai: role(gg.ai), quote: role(gg.quote) };
  }
  groups.default ??= emptyGroup();
  const record = (v: unknown, keyOk?: (k: string) => boolean) => {
    const out: Record<string, string> = {};
    for (const [k, raw] of Object.entries(v && typeof v === "object" ? v : {})) {
      if (keyOk && !keyOk(k)) continue;
      const clean = sanitizeCssValue(raw);
      if (clean) out[k] = clean;
    }
    return out;
  };
  const tint = typeof s.tint === "number" && isFinite(s.tint) ? Math.min(MAX_TINT, Math.max(0, s.tint)) : DEFAULT_HANDS.tint;
  return {
    enabled: s.enabled === true,
    bodyText: s.bodyText === true,
    tint,
    langKey: str(s.langKey).trim() || DEFAULT_HANDS.langKey,
    groups,
    familyFont: record(s.familyFont, isSafeFamilyId),
    modelFont: record(s.modelFont),
    vaultFonts: Array.isArray(s.vaultFonts)
      ? s.vaultFonts.flatMap((f): VaultFont[] => {
          if (!f || typeof f !== "object") return [];
          const family = sanitizeCssValue((f as Partial<VaultFont>).family);
          const path = str((f as Partial<VaultFont>).path);
          if (!family || !path.trim()) return [];
          const weight = sanitizeCssValue((f as Partial<VaultFont>).weight);
          const style = (f as Partial<VaultFont>).style === "italic" ? "italic" : undefined;
          return [{ family, path, ...(weight ? { weight } : {}), ...(style ? { style } : {}) }];
        })
      : [],
  };
}

// ── Presets ───────────────────────────────────────────────────────────

export const PRESETS = ["zh-Hans", "zh-Hant", "ja", "ko", "en", "mixed"] as const;
export type PresetId = (typeof PRESETS)[number];

const KAI = `"LXGW WenKai Screen", "LXGW WenKai", "霞鹜文楷", "LXGW WenKai GB", "LXGW WenKai Lite", KaiTi, "Kaiti SC", STKaiti, serif`;
const HEI = `system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif`;
const SONG = `"Source Han Serif SC", "Noto Serif SC", "Noto Serif CJK SC", "Songti SC", STSong, SimSun, serif`;

/** The three stacks of each preset: kaiti, sans and serif, and their counterparts in each script. */
export const PRESET_STACKS: Record<PresetId, Record<Role, string>> = {
  "zh-Hans": { human: KAI, ai: HEI, quote: SONG },
  "zh-Hant": {
    human: `"LXGW WenKai TC", "LXGW WenKai Lite", "TW-Kai", BiauKai, "標楷體", DFKai-SB, "Kaiti TC", serif`,
    ai: `system-ui, -apple-system, "Segoe UI", "PingFang TC", "Microsoft JhengHei UI", "Microsoft JhengHei", "Noto Sans CJK TC", sans-serif`,
    quote: `"Source Han Serif TC", "Noto Serif TC", "Noto Serif CJK TC", "Songti TC", PMingLiU, MingLiU, serif`,
  },
  ja: {
    human: `"Klee One", Klee, "UD Digi Kyokasho N-R", "UD デジタル 教科書体 N-R", "LXGW WenKai Screen", "LXGW WenKai", "LXGW WenKai GB", "LXGW WenKai Lite", serif`,
    ai: `"Hiragino Sans", "Yu Gothic UI", "Noto Sans JP", "Noto Sans CJK JP", sans-serif`,
    quote: `"Hiragino Mincho ProN", "Yu Mincho", "Noto Serif JP", "Noto Serif CJK JP", serif`,
  },
  ko: {
    human: `GungSeo, "궁서체", Gungsuh, "궁서", "Nanum Brush Script", serif`,
    ai: `"Apple SD Gothic Neo", "Malgun Gothic", "맑은 고딕", "Noto Sans KR", "Noto Sans CJK KR", sans-serif`,
    quote: `AppleMyungjo, Batang, "바탕", "Noto Serif KR", "Noto Serif CJK KR", serif`,
  },
  en: {
    human: `Literata, Georgia, serif`,
    ai: `Inter, system-ui, "Segoe UI", sans-serif`,
    quote: `"Iowan Old Style", Palatino, "Palatino Linotype", serif`,
  },
  mixed: {
    human: `Literata, ${KAI}`,
    ai: `Inter, ${HEI}`,
    quote: `"Iowan Old Style", Palatino, "Palatino Linotype", ${SONG}`,
  },
};

/** A group with a preset's stacks and nothing else. */
export function presetGroup(id: PresetId): HandsGroup {
  const p = PRESET_STACKS[id];
  return { human: { stack: p.human }, ai: { stack: p.ai }, quote: { stack: p.quote } };
}

/** The preset that fits a language tag, for a newly added group. */
export function presetFor(tag: string): PresetId | null {
  for (const id of PRESETS) if (id !== "mixed" && (tag === id || tag.startsWith(id + "-"))) return id;
  if (tag === "zh" || /^zh-(CN|SG|MY)$/.test(tag)) return "zh-Hans";
  if (/^zh-(TW|HK|MO)$/.test(tag)) return "zh-Hant";
  return null;
}

/**
 * The language a note that names none is taken to be in: the app's, as
 * Obsidian reports it (`en`, `zh`, `zh-TW`, `ja`). Null for simplified Chinese,
 * whose fonts such a note has without a language; English for any language
 * without fonts of its own.
 */
export function appNoteLang(app: string): string | null {
  const tag = normalizeLang(app) ?? "en";
  const preset = presetFor(tag);
  return preset === "zh-Hans" ? null : (preset ?? "en");
}

/** The built-in stacks of a note in `lang`: the English ones for a language without its own, the simplified Chinese ones for none (null). */
export function notePreset(lang: string | null): PresetId {
  return lang === null ? "zh-Hans" : (presetFor(lang) ?? "en");
}

// ── Languages ─────────────────────────────────────────────────────────

/** A BCP 47 tag in its usual case (`zh-Hant-TW`, `en-US`), or null when it is not one. */
export function normalizeLang(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const parts = raw.trim().replaceAll("_", "-").split("-");
  if (!/^[a-z]{2,8}$/i.test(parts[0] ?? "")) return null;
  if (parts.some((p) => !/^[a-z0-9]{1,8}$/i.test(p))) return null;
  return parts
    .map((p, i) => {
      if (i === 0) return p.toLowerCase();
      if (/^[a-z]{4}$/i.test(p)) return p[0].toUpperCase() + p.slice(1).toLowerCase();
      if (/^[a-z]{2}$/i.test(p) || /^\d{3}$/.test(p)) return p.toUpperCase();
      return p.toLowerCase();
    })
    .join("-");
}

/** The group for a note in `lang`: the tag itself, then shorter ones; Chinese by region falls back on its script. */
export function matchGroup(groups: Record<string, unknown>, lang: string | null): string | null {
  if (!lang) return null;
  const tries: string[] = [];
  const parts = lang.split("-");
  for (let n = parts.length; n > 0; n--) tries.push(parts.slice(0, n).join("-"));
  if (parts[0] === "zh" && !parts.some((p) => p === "Hans" || p === "Hant")) {
    const region = parts.find((p, i) => i > 0 && /^[A-Z]{2}$/.test(p));
    const script = region && /^(TW|HK|MO)$/.test(region) ? "zh-Hant" : region ? "zh-Hans" : null;
    if (script) tries.splice(tries.length - 1, 0, script);
  }
  return tries.find((t) => t !== "default" && t in groups) ?? null;
}

/**
 * The value of `key` in a note's frontmatter, from the text of the note (or its
 * start). Only plain `key: value` lines and a first list item are read, which
 * is all a language needs.
 */
export function frontmatterValue(text: string, key: string): string | null {
  if (!text.startsWith("---")) return null;
  const lines = text.split(/\r?\n/);
  if (lines[0].trim() !== "---") return null;
  const unquote = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "---" || line.trim() === "...") break;
    const colon = line.indexOf(":");
    if (colon <= 0 || /^\s/.test(line)) continue;
    if (unquote(line.slice(0, colon)) !== key) continue;
    let value = line.slice(colon + 1).trim();
    if (value.startsWith("[")) value = value.slice(1, value.indexOf("]") < 0 ? undefined : value.indexOf("]")).split(",")[0];
    else if (!value) {
      const item = /^\s*-\s+(.*)$/.exec(lines[i + 1] ?? "");
      value = item ? item[1] : "";
    }
    return unquote(value.replace(/\s+#.*$/, "")) || null;
  }
  return null;
}

/**
 * The frontmatter at the start of a document given line by line, through its
 * closing line, however long it is; "" when the document has none. Reads no
 * further than that.
 */
export function frontmatterOf(lines: Iterable<string>): string {
  const out: string[] = [];
  for (const line of lines) {
    if (!out.length && line.trim() !== "---") return "";
    out.push(line);
    if (out.length > 1 && (line.trim() === "---" || line.trim() === "...")) break;
  }
  return out.join("\n");
}

/** The language a frontmatter object (from the metadata cache) gives. */
export function frontmatterLang(fm: unknown, key: string): string | null {
  if (!fm || typeof fm !== "object") return null;
  const v = (fm as Record<string, unknown>)[key];
  return normalizeLang(Array.isArray(v) ? v[0] : v);
}

// ── Variables ─────────────────────────────────────────────────────────

/** Each field of a role and the word for it in the variable names. */
const PROPS = [
  ["stack", "font"],
  ["weight", "weight"],
  ["sizeAdjust", "size-adjust"],
  ["letterSpacing", "tracking"],
  ["features", "features"],
  ["variations", "variations"],
] as const;

const ROLE_LABEL: Record<Role, string> = { human: "Human", ai: "AI", quote: "Quote" };

/** The family a role's per-script fonts are put together under. */
export const scriptFamily = (role: Role, group: string) => `Rakkan ${ROLE_LABEL[role]} · ${group}`;

const hasScripts = (r: HandsRole) => Object.values(r.perScript ?? {}).some((v) => !!v?.trim());

/** What follows a language's per-script family when the language has no stack: the default group's stack, a theme's, the built-in one. */
const langFallback = (role: Role) => `var(--rk-user-lead-${role},) var(--rk-user-font-${role}, ${builtinFallback(role)})`;

/** What follows a stack that ends in no generic family: a theme's stack, else the built-in one of the note's language. */
const builtinFallback = (role: Role) => `var(--rk-font-${role}-default, var(--rk-hands-${role}-builtin))`;

/** Whether a stack ends in a generic family; one that does not goes before the built-in fonts of the note's language. */
const closed = (stack: string) => isGeneric(splitStack(stack).pop() ?? "");

/**
 * The variables one group sets: `--rk-user-…` for the default group, `--rk-lang-…`
 * for a language.
 *
 * The default group's are set on the body, so they hold plain font lists, never
 * var(), which would be resolved there, out of reach of a note's language; its
 * per-script family has a variable of its own, with a trailing comma, that
 * styles.css puts before the stack. A stack that ends in no generic family is
 * set as `--rk-user-lead-…`, with a trailing comma too, which styles.css puts
 * before the note language's built-in fonts. A language's are set on the note's
 * container, where var() is resolved in the note's language: its font variable
 * holds the whole list, per-script family first, so that the default group's
 * per-script family never comes before a language's own fonts; a stack of its
 * own that ends in no generic family is followed by the language's built-in fonts.
 */
function groupVars(group: HandsGroup, tag: string, scope: "user" | "lang"): Record<string, string> {
  const out: Record<string, string> = {};
  const safeTag = tag === "default" ? tag : (normalizeLang(tag) ?? "default");
  for (const role of ROLES) {
    const r = group[role];
    const family = hasScripts(r) ? `"${scriptFamily(role, safeTag)}",` : "";
    if (family && scope === "user") out[`--rk-user-script-${role}`] = family;
    for (const [field, word] of PROPS) {
      const value = sanitizeCssValue(r[field]);
      if (field === "stack" && scope === "lang") {
        const list = !value ? langFallback(role) : closed(value) ? value : `${value}, ${builtinFallback(role)}`;
        if (value || family) out[`--rk-lang-font-${role}`] = family ? `${family} ${list}` : list;
      } else if (field === "stack" && value && !closed(value)) out[`--rk-user-lead-${role}`] = `${value},`;
      else if (value) out[`--rk-${scope}-${word}-${role}`] = value;
    }
  }
  return out;
}

/** Every variable a group can set, to clear the ones no longer set. */
export function allGroupKeys(scope: "user" | "lang"): string[] {
  return ROLES.flatMap((role) => [...(scope === "user" ? [`--rk-user-script-${role}`, `--rk-user-lead-${role}`] : []), ...PROPS.map(([, word]) => `--rk-${scope}-${word}-${role}`)]);
}

/** The variable that holds the AI font of a family, a model or a `@key`. */
export function fontVar(kind: "fam" | "model" | "key", name: string): string {
  return `--rk-font-${kind}-${kind === "fam" && isSafeFamilyId(name) ? name : slug(name)}`;
}

/** The variables on the body: the default group, the family and model fonts, the tint. Nothing while Hands is off. */
export function handsBodyVars(h: HandsSettings): Record<string, string> {
  if (!h.enabled) return {};
  const tint = typeof h.tint === "number" && Number.isFinite(h.tint) ? Math.min(MAX_TINT, Math.max(0, h.tint)) : DEFAULT_HANDS.tint;
  const out: Record<string, string> = {
    "--rk-hands-tint": `${tint}%`,
    ...groupVars(h.groups.default ?? emptyGroup(), "default", "user"),
  };
  for (const [fam, stack] of Object.entries(h.familyFont)) {
    if (!isSafeFamilyId(fam)) continue;
    const clean = sanitizeCssValue(stack);
    if (clean) out[fontVar("fam", fam)] = leadStack(clean);
  }
  for (const [key, stack] of Object.entries(h.modelFont)) {
    const clean = sanitizeCssValue(stack);
    if (!clean) continue;
    out[key.startsWith("@") ? fontVar("key", key.slice(1)) : fontVar("model", key)] = leadStack(clean);
  }
  return out;
}

/** What a note container gets for a note in `lang`: the attribute, and the group's variables when there is a group. */
export function handsLangVars(h: HandsSettings, lang: string | null): { lang: string; group: string | null; vars: Record<string, string> } | null {
  if (!h.enabled || !lang) return null;
  const group = matchGroup(h.groups, lang);
  return { lang, group, vars: group ? groupVars(h.groups[group], group, "lang") : {} };
}

type AiFonts = Pick<HandsSettings, "enabled" | "familyFont" | "modelFont">;

/** The variable of the font AI text takes: its model's, its key's, or its family's, the first that is set. */
function aiFontVar(h: AiFonts | undefined, id?: string, key?: string, family?: string): string | undefined {
  if (!h?.enabled) return undefined;
  if (id && sanitizeCssValue(h.modelFont[id])) return fontVar("model", id);
  if (key && sanitizeCssValue(h.modelFont[`@${key}`])) return fontVar("key", key);
  if (family && isSafeFamilyId(family) && sanitizeCssValue(h.familyFont[family])) return fontVar("fam", family);
  return undefined;
}

/** The `--rk-f` of AI text, when it has a font of its own; with a trailing comma, as it goes before the AI stack. */
export function aiFontRef(h: AiFonts | undefined, id?: string, key?: string, family?: string): string | undefined {
  const v = aiFontVar(h, id, key, family);
  return v && `var(${v}),`;
}

/** The class named after that font's variable, by which a page without the plugin gives the text its `--rk-f`. */
export function aiFontClass(h: AiFonts | undefined, id?: string, key?: string, family?: string): string | undefined {
  return aiFontVar(h, id, key, family)?.slice(2);
}

// ── Font faces ────────────────────────────────────────────────────────

/** The characters of each script, for `unicode-range`. */
export const SCRIPT_RANGES: Record<ScriptId, string> = {
  latin: "U+0000-024F, U+0250-02FF, U+0300-036F, U+1E00-1EFF, U+2C60-2C7F, U+A720-A7FF",
  greekCyrillic: "U+0370-03FF, U+1F00-1FFF, U+0400-052F, U+1C80-1C8F, U+2DE0-2DFF, U+A640-A69F",
  han: "U+2E80-2FDF, U+3005-3007, U+3021-3029, U+3038-303B, U+3400-4DBF, U+4E00-9FFF, U+F900-FAFF, U+20000-3134F",
  kana: "U+3040-309F, U+30A0-30FF, U+3190-319F, U+31F0-31FF, U+FF65-FF9F, U+1B000-1B16F",
  hangul: "U+1100-11FF, U+3130-318F, U+A960-A97F, U+AC00-D7AF, U+D7B0-D7FF, U+FFA0-FFDC",
  cjkPunct: "U+3000-3004, U+3008-3020, U+3030-3037, U+303C-303F, U+FE30-FE4F, U+FF01-FF64, U+FFE0-FFEF",
};

/** A FontFace to create: `new FontFace(family, source, { unicodeRange, weight })`. */
export interface FaceSpec {
  family: string;
  source: string;
  unicodeRange?: string;
  weight?: string;
  style?: string;
}

// Not fangsong: Windows has a font named FangSong, which is what a stack usually means by it.
const GENERIC = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-[\w-]+|math|emoji|-apple-system|BlinkMacSystemFont)$/i;

/** A generic family: serif, sans-serif, system-ui and the like. */
export const isGeneric = (name: string) => GENERIC.test(name);

/** The non-empty comma-separated entries of a CSS font stack, trimmed as written. */
export function splitStack(stack: string): string[] {
  return stack
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The families of a CSS font-family list, unquoted, generic ones included. */
export function familyList(css: string): string[] {
  return splitStack(css)
    .map((s) => s.replace(/^(["'])(.*)\1$/, "$2").trim())
    .filter(Boolean);
}

/** Quote a string for CSS (`"..."`), escaping backslashes and double quotes. */
export const quoteCss = (s: string) => `"${s.replace(/["\\]/g, "\\$&")}"`;

/** A family name as CSS writes it: generic keywords bare, everything else quoted. */
export const cssFamily = (name: string) => (isGeneric(name) ? name : quoteCss(name));

/**
 * A family's or a model's font, which goes before the AI stack: without its
 * generic families, which would take every character the fonts lack. One of
 * nothing but generic families stays as written.
 */
function leadStack(stack: string): string {
  const kept = splitStack(stack).filter((s) => !isGeneric(s));
  return kept.length ? kept.join(", ") : stack.trim();
}

/** The families of a stack, unquoted, without generic families and var(). */
export function stackFamilies(stack: string): string[] {
  return familyList(stack).filter((name) => !isGeneric(name) && !name.startsWith("var("));
}

/**
 * The names `local()` might know a font by. It matches a face's full name or
 * PostScript name, never the family, so try the family as a full name and the
 * usual spellings of the other two.
 */
export function localNames(family: string, bold = false): string[] {
  const tight = family.replace(/\s+/g, "");
  const names = bold ? [`${family} Bold`, `${tight}-Bold`, `${tight}Bold`] : [family, `${family} Regular`, tight, `${tight}-Regular`];
  return [...new Set(names)];
}

/**
 * Every face Hands loads: each vault font under its own name, and per role and
 * group the per-script fonts, as one family made of faces that each cover one
 * script. A per-script font that names a vault font uses its file, any other
 * is looked up locally. `url` gives a vault font's address, or null.
 */
export function faceSpecs(h: HandsSettings, url: (path: string) => string | null): FaceSpec[] {
  if (!h.enabled) return [];
  const out: FaceSpec[] = [];
  const vault = new Map<string, string>();
  for (const f of h.vaultFonts) {
    const u = url(f.path);
    if (!u) continue;
    // Per-script fonts take a family's upright face.
    if (!f.style || !vault.has(f.family.trim())) vault.set(f.family.trim(), u);
    out.push({ family: f.family.trim(), source: `url(${quoteCss(u)})`, ...(f.weight ? { weight: f.weight } : {}), ...(f.style ? { style: f.style } : {}) });
  }
  for (const [tag, group] of Object.entries(h.groups)) {
    for (const role of ROLES) {
      const family = scriptFamily(role, tag);
      for (const id of SCRIPTS) {
        const names = stackFamilies(group[role].perScript?.[id] ?? "");
        if (!names.length) continue;
        const unicodeRange = SCRIPT_RANGES[id];
        const own = names.map((n) => vault.get(n)).filter((u): u is string => !!u);
        if (own.length) {
          out.push({ family, source: own.map((u) => `url(${quoteCss(u)})`).join(", "), unicodeRange });
          continue;
        }
        out.push({ family, source: names.flatMap((n) => localNames(n)).map((n) => `local(${quoteCss(n)})`).join(", "), unicodeRange, weight: "400" });
        out.push({ family, source: names.flatMap((n) => localNames(n, true)).map((n) => `local(${quoteCss(n)})`).join(", "), unicodeRange, weight: "700" });
      }
    }
  }
  return out;
}

// ── Stylesheet for pages without the plugin ───────────────────────────

/**
 * The Hands settings as CSS, for a page outside the app (a Publish site, a
 * saved web page) or a snippet to share: font stacks only, no font files, and
 * no per-script families, which need the plugin to load them.
 */
export function handsCss(h: HandsSettings, opts: { langGroups?: boolean } = {}): string {
  if (!h.enabled) return "";
  const body = handsBodyVars({ ...h, groups: { ...h.groups, default: plainGroup(h.groups.default ?? emptyGroup()) } });
  const out = [`body {\n${decls(body)}\n}`];
  // Classes stand in for the variables the plugin sets on each piece of AI text.
  // The family and model classes are for notes exported before the font classes.
  for (const [fam, stack] of Object.entries(h.familyFont)) {
    if (isSafeFamilyId(fam) && sanitizeCssValue(stack)) out.push(`.rk-fam-${fam} { --rk-f: var(${fontVar("fam", fam)}),; }`);
  }
  for (const [id, stack] of Object.entries(h.modelFont)) {
    if (sanitizeCssValue(stack) && !id.startsWith("@")) out.push(`.rk-model-${slug(id)} { --rk-f: var(${fontVar("model", id)}),; }`);
  }
  for (const v of Object.keys(body)) if (v.startsWith("--rk-font-")) out.push(`.${v.slice(2)} { --rk-f: var(${v}),; }`);
  if (opts.langGroups) out.push(...langRules(h));
  return out.join("\n");
}

const plainGroup = (g: HandsGroup): HandsGroup => ({ human: { ...g.human, perScript: {} }, ai: { ...g.ai, perScript: {} }, quote: { ...g.quote, perScript: {} } });

const decls = (vars: Record<string, string>) =>
  Object.entries(vars)
    .map(([k, v]) => `  ${k}: ${v};`)
    .join("\n");

/** The regions matchGroup gives a Chinese script's group when the tag names no script. */
const ZH_REGIONS: Record<string, string[]> = { "zh-Hant": ["TW", "HK", "MO"], "zh-Hans": ["CN", "SG", "MY"] };

/**
 * A rule per language group that picks the group as matchGroup does: a tag and
 * the longer tags it begins (`|=`), the longest last so that it wins, Chinese
 * regions with their script's group. Each rule sets every variable, so that a
 * shorter tag's group never shows through the fields a longer one leaves empty.
 */
function langRules(h: HandsSettings): string[] {
  const keys = allGroupKeys("lang");
  const validGroups = new Map<string, HandsGroup>();
  for (const [raw, group] of Object.entries(h.groups)) {
    if (raw === "default") continue;
    const tag = normalizeLang(raw);
    if (tag && !validGroups.has(tag)) validGroups.set(tag, group);
  }
  const tags = Array.from(validGroups.keys()).sort((a, b) => a.split("-").length - b.split("-").length);
  return tags.map((tag) => {
    const also = (ZH_REGIONS[tag] ?? []).map((r) => `zh-${r}`).filter((t) => !validGroups.has(t));
    const sel = [tag, ...also].map((t) => `.rk-lang[lang|="${t}" i]`).join(", ");
    const vars = groupVars(plainGroup(validGroups.get(tag)!), tag, "lang");
    return `${sel} {\n${decls(Object.fromEntries(keys.map((k) => [k, vars[k] ?? "initial"])))}\n}`;
  });
}

/**
 * The plugin's stylesheet for a site with no plugin to put .rk-hands on the
 * body (Obsidian Publish): the Hands rules apply to every page, the body text
 * rules only when `bodyText` is on, and a language comes from the page's own
 * `lang` instead of the .rk-lang the plugin sets. The body selectors keep the
 * weight they have in the app, with classes no page has.
 */
export function ungateHands(css: string, bodyText: boolean): string {
  return css
    .replace(/body\.rk-hands(\.rk-hands-text)?(?![\w-])/g, (all, text?: string) =>
      !text ? "body:not(.rk-no-hands)" : bodyText ? "body:not(.rk-no-hands):not(.rk-no-hands-text)" : all,
    )
    .split(".rk-lang:lang(")
    .join(":lang(")
    .split(".rk-lang[lang")
    .join("[lang");
}

/** `key = font` lines, as the family and model font settings are written. */
export function parseFontLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i <= 0) continue;
    const key = line.slice(0, i).trim();
    const value = line.slice(i + 1).trim();
    if (key && value) out[key] = value;
  }
  return out;
}
