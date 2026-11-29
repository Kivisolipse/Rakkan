// The Hands settings: the switch, the font groups and their three stacks, a
// preview that shows which font each kind of author ends up in, font files in
// the vault, AI fonts per family or model, and the settings as CSS.

import { debounce, FuzzySuggestModal, Modal, Notice, setIcon, Setting, TFile, type App, type FuzzyMatch } from "obsidian";
import {
  allGroupKeys,
  emptyGroup,
  handsCss,
  handsLangVars,
  MAX_TINT,
  normalizeLang,
  parseFontLines,
  PRESET_STACKS,
  PRESETS,
  presetFor,
  presetGroup,
  ROLES,
  SCRIPTS,
  type HandsGroup,
  type HandsRole,
  type HandsSettings,
  type PresetId,
  type Role,
  type ScriptId,
} from "../cm6/hands";
import { t } from "../i18n";
import { row, showValue, type Group, type Row } from "./settingrow";

export interface HandsHost {
  app: App;
  hands(): HandsSettings;
  /** Every model family id, built in or added. */
  familyIds(): string[];
  /** Save and redraw the notes: needed when AI text changes font by family or model. */
  save(): Promise<void>;
  /** Save and apply the fonts, variables and languages, without redrawing the notes. */
  saveLight(): Promise<void>;
  /** Rebuild the settings rows. */
  refresh(): void;
  /** Load the font faces into another window's document (the settings window). */
  prepare(doc: Document): Promise<void>;
}

const FONT_EXTENSIONS = ["ttf", "otf", "woff", "woff2"];
const WENKAI_URL = "https://github.com/lxgw/LxgwWenKai-Screen";
const LANG_KEYS = allGroupKeys("lang");

/** Preview lines: public-domain text in each script. */
const SAMPLES = [
  { lang: "zh-Hans", label: "中文", text: "春眠不觉晓，处处闻啼鸟。" },
  { lang: "ja", label: "日本語", text: "吾輩は猫である。" },
  { lang: "en", label: "English", text: "Call me Ishmael." },
  { lang: "ko", label: "한국어", text: "나 보기가 역겨워" },
];

/** The class that gives a preview cell a role's font, by the same rules as in notes. */
const ROLE_CLASS: Record<Role, string> = { human: "rk-island", ai: "rk-ai", quote: "rk-quote" };

const roleLabel = (r: Role) => (r === "human" ? t("人写") : r === "ai" ? "AI" : t("引文"));

const presetLabels = (): Record<PresetId, string> => ({
  "zh-Hans": t("简体中文：楷体、黑体、宋体"),
  "zh-Hant": t("繁体中文：楷体、黑体、明体"),
  ja: t("日文：教科书体、黑体、明朝体"),
  ko: t("韩文：宫书体、哥特体、明朝体"),
  en: t("英文：衬线、无衬线、书籍衬线"),
  mixed: t("中英混排"),
});

const scriptLabels = (): Record<ScriptId, string> => ({
  latin: t("拉丁字母"),
  greekCyrillic: t("希腊字母与西里尔字母"),
  han: t("汉字"),
  kana: t("假名"),
  hangul: t("谚文"),
  cjkPunct: t("中日韩标点"),
});

const SCRIPT_PLACEHOLDER: Record<ScriptId, string> = {
  latin: "Georgia",
  greekCyrillic: "Georgia",
  han: "KaiTi",
  kana: '"Yu Gothic"',
  hangul: '"Malgun Gothic"',
  cjkPunct: "KaiTi",
};

const GENERIC = new Set(["serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "-apple-system", "blinkmacsystemfont", "math", "emoji", "ui-serif", "ui-sans-serif", "ui-monospace", "ui-rounded"]);
const isGeneric = (name: string) => GENERIC.has(name.toLowerCase());

/** A family name as CSS writes it. */
const cssFamily = (name: string) => (isGeneric(name) ? name : `"${name.replace(/["\\]/g, "\\$&")}"`);

/** The families of a computed font-family, generic ones included. */
function familyList(css: string): string[] {
  return css
    .split(",")
    .map((s) => s.trim().replace(/^(["'])(.*)\1$/, "$2").trim())
    .filter(Boolean);
}

/** Draws text and sums up the pixels, to tell fonts apart without knowing their names. */
class Ink {
  private ctx: CanvasRenderingContext2D | null;
  private cache = new Map<string, string>();

  constructor(doc: Document) {
    const canvas = doc.createElement("canvas");
    canvas.width = 640;
    canvas.height = 56;
    this.ctx = canvas.getContext("2d", { willReadFrequently: true });
  }

  print(font: string, text: string): string {
    const key = `${font}\n${text}`;
    const had = this.cache.get(key);
    if (had !== undefined) return had;
    const ctx = this.ctx;
    if (!ctx) return "";
    ctx.clearRect(0, 0, 640, 56);
    ctx.font = font;
    ctx.fillStyle = "#000";
    ctx.textBaseline = "middle";
    ctx.fillText(text, 2, 28);
    const data = ctx.getImageData(0, 0, 640, 56).data;
    let h = 0;
    for (let i = 3; i < data.length; i += 4) h = (Math.imul(h, 31) + data[i]) | 0;
    const out = `${h}:${ctx.measureText(text).width.toFixed(2)}`;
    this.cache.set(key, out);
    return out;
  }

  /** The family that draws `text`, and the ones before it that are not installed (or lack the characters). */
  used(families: string[], sample: string): { used: string; missing: string[] } {
    // Spaces would tell apart fonts that lack every other character.
    const text = sample.replace(/\s+/g, "");
    const missing: string[] = [];
    for (const f of families) {
      if (isGeneric(f)) return { used: f, missing };
      const shows = (fallback: string) => this.print(`32px ${cssFamily(f)}, ${fallback}`, text) !== this.print(`32px ${fallback}`, text);
      if (shows("monospace") || shows("serif")) return { used: f, missing };
      missing.push(f);
    }
    return { used: "", missing };
  }
}

/** Give an element a note language's attribute and its group's variables, as notes get them. */
function applyLang(el: HTMLElement, h: HandsSettings, lang: string) {
  const l = handsLangVars(h, lang);
  el.setAttr("lang", lang);
  el.addClass("rk-lang");
  el.setCssProps({ ...Object.fromEntries(LANG_KEYS.map((k) => [k, ""])), ...(l?.vars ?? {}) });
}

export class HandsPanel {
  /** The group the font rows edit. */
  private tag = "default";
  private updatePreview: (() => void) | null = null;
  private saveSoon = debounce(() => void this.host.saveLight().then(() => this.updatePreview?.()), 300, true);
  private redrawSoon = debounce(() => void this.host.save().then(() => this.updatePreview?.()), 800, true);

  constructor(private host: HandsHost) {}

  private current(): string {
    if (!(this.tag in this.host.hands().groups)) this.tag = "default";
    return this.tag;
  }

  private currentGroup(): HandsGroup {
    return this.host.hands().groups[this.current()];
  }

  /** The stacks a group falls back on when its own are empty. */
  private builtin(tag: string): Record<Role, string> {
    return PRESET_STACKS[(tag !== "default" && presetFor(tag)) || "zh-Hans"];
  }

  group(): Group {
    const h = this.host.hands();
    const on = () => this.host.hands().enabled;
    const shown = (r: Row): Row => ({ ...r, visible: on });
    return {
      type: "group",
      heading: t("字迹"),
      items: [
        row(t("按作者种类换字体"), t("人写的文字用楷体，AI 用黑体，引文用宋体；日文、韩文、英文各有对应的字体。只改变显示，不改动笔记。"), (r) =>
          r.addToggle((tg) =>
            tg.setValue(h.enabled).onChange(async (v) => {
              h.enabled = v;
              await this.host.save();
              this.host.refresh();
            }),
          ),
        ),
        shown(
          row(t("正文也用人写的字体"), t("关闭时，仅 AI 文字中的原创部分使用人写的字体。外观设置中指定了正文字体时，正文保持该字体。"), (r) =>
            r.addToggle((tg) =>
              tg.setValue(h.bodyText).onChange(async (v) => {
                h.bodyText = v;
                await this.host.saveLight();
              }),
            ),
          ),
        ),
        shown(
          row(t("家族色比例"), t("审阅模式下，AI 文字和引文混入家族颜色的比例（百分比）。写作模式不着色。"), (r) =>
            r.addSlider((sl) =>
              showValue(sl)
                .setLimits(0, MAX_TINT, 1)
                .setValue(h.tint)
                .onChange(async (v) => {
                  h.tint = v;
                  await this.host.saveLight();
                }),
            ),
          ),
        ),
        shown(
          row(t("语言字段"), t("笔记 frontmatter 中表示语言的字段，值为 BCP 47 语言标签，如 zh-Hans、ja、en。用于选择字体组。"), (r) =>
            r.addText((tx) =>
              tx
                .setPlaceholder("lang")
                .setValue(h.langKey)
                .onChange((v) => {
                  h.langKey = v.trim() || "lang";
                  this.redrawSoon();
                }),
            ),
          ),
        ),
        shown(this.groupRow()),
        shown(this.presetRow()),
        ...ROLES.map((role) => shown(this.roleRow(role))),
        shown({ name: t("预览"), render: (r) => this.preview(r) }),
        shown(
          row(t("按家族或模型指定 AI 字体"), t("每行一项：家族、模型 ID 或 @key = 字体栈。模型优先于家族；字体中没有的字符使用 AI 字体栈。"), (r) =>
            r.addTextArea((ta) => {
              ta.setPlaceholder("claude = Georgia, serif\nclaude-opus-5-5 = Palatino, serif\n@gpt = Inter, sans-serif")
                .setValue([...Object.entries(h.familyFont), ...Object.entries(h.modelFont)].map(([k, v]) => `${k} = ${v}`).join("\n"))
                .onChange((v) => {
                  const families = new Set(this.host.familyIds());
                  h.familyFont = {};
                  h.modelFont = {};
                  for (const [key, stack] of Object.entries(parseFontLines(v))) (families.has(key) ? h.familyFont : h.modelFont)[key] = stack;
                  this.redrawSoon();
                });
              ta.inputEl.rows = 3;
            }),
          ),
        ),
        shown(
          row(
            t("库里的字体文件"),
            t("加载库中的字体文件（.ttf、.otf、.woff、.woff2），在字体栈中按名称使用。中文字体文件较大，建议使用 woff2 或子集，并会占用同步空间。iPhone 和 iPad 只能用这种方式使用系统以外的字体。"),
            (r) => r.addButton((b) => b.setButtonText(t("添加…")).onClick(() => this.addVaultFont())),
          ),
        ),
        ...h.vaultFonts.map((f, i) => shown(this.vaultFontRow(f.family, f.path, i))),
        shown(
          row(t("复制为 CSS 片段"), t("将字迹设置写成 CSS 变量，可用于主题片段或 publish.css。不含库里的字体文件和按文字系统指定的字体。"), (r) =>
            r.addButton((b) =>
              b.setButtonText(t("复制")).onClick(async () => {
                // The settings may be in a window of their own, and only the focused window may write the clipboard.
                await r.settingEl.win.navigator.clipboard.writeText(handsCss(this.host.hands(), { langGroups: true }));
                new Notice(t("已复制"));
              }),
            ),
          ),
        ),
      ],
    };
  }

  private groupRow(): Row {
    return row(t("字体组"), t("「默认」用于所有笔记。为某一语言建组后，该语言的笔记改用这一组，未填的项沿用「默认」。"), (r) => {
      const h = this.host.hands();
      r.addDropdown((d) => {
        d.addOption("default", t("默认"));
        for (const tag of Object.keys(h.groups)) if (tag !== "default") d.addOption(tag, tag);
        d.setValue(this.current()).onChange((v) => {
          this.tag = v;
          this.host.refresh();
        });
      });
      let typed = "";
      r.addText((tx) => {
        tx.setPlaceholder("ja").onChange((v) => (typed = v));
        tx.inputEl.addClass("rk-hands-tag");
      });
      r.addButton((b) =>
        b.setButtonText(t("添加")).onClick(async () => {
          const tag = normalizeLang(typed);
          if (!tag) {
            new Notice(t("不是有效的语言标签，例如 zh-Hant、ja、en-GB"));
            return;
          }
          if (!(tag in h.groups)) {
            const preset = presetFor(tag);
            h.groups[tag] = preset ? presetGroup(preset) : emptyGroup();
            await this.host.saveLight();
          }
          this.tag = tag;
          this.host.refresh();
        }),
      );
      if (this.current() !== "default") {
        r.addExtraButton((b) =>
          b
            .setIcon("trash-2")
            .setTooltip(t("删除这一组"))
            .onClick(async () => {
              delete h.groups[this.current()];
              this.tag = "default";
              await this.host.saveLight();
              this.host.refresh();
            }),
        );
      }
    });
  }

  /** The preset a group's stacks match: "" when all are empty, "custom" when they match none. */
  private presetOf(g: HandsGroup): string {
    if (ROLES.every((role) => !g[role].stack.trim())) return "";
    return PRESETS.find((id) => ROLES.every((role) => g[role].stack.trim() === PRESET_STACKS[id][role])) ?? "custom";
  }

  private presetRow(): Row {
    return row(t("预设"), t("将三种字体换成预设的字体栈，之后仍可逐项修改。「内置」即三项留空，按笔记的语言使用内置字体。"), (r) =>
      r.addDropdown((d) => {
        const g = this.currentGroup();
        d.addOption("", t("内置"));
        for (const id of PRESETS) d.addOption(id, presetLabels()[id]);
        d.addOption("custom", t("自定义"));
        d.setValue(this.presetOf(g)).onChange(async (v) => {
          if (v === "custom") return;
          const stacks = v ? PRESET_STACKS[v as PresetId] : null;
          for (const role of ROLES) g[role].stack = stacks?.[role] ?? "";
          await this.host.saveLight();
          this.host.refresh();
        });
      }),
    );
  }

  private roleRow(role: Role): Row {
    const desc = {
      human: t("人写的文字：AI 文字中的原创部分，以及打开上方选项后的正文。字体栈以逗号分隔，按顺序回退；留空使用内置字体。"),
      ai: t("AI 写的文字。"),
      quote: t("引用他人的文字。"),
    }[role];
    return row(roleLabel(role), desc, (r) => {
      const tag = this.current();
      const g = this.currentGroup();
      r.addText((tx) => {
        tx.setPlaceholder(this.builtin(tag)[role])
          .setValue(g[role].stack)
          .onChange((v) => {
            g[role].stack = v.trim();
            this.saveSoon();
          });
        tx.inputEl.addClass("rk-hands-stack");
      });
      // Asked of the window the settings are in: it needs a visible page and a click in it.
      const win = r.settingEl.win as LocalFontsWindow;
      if (typeof win.queryLocalFonts === "function") {
        r.addExtraButton((b) =>
          b
            .setIcon("type")
            .setTooltip(t("从系统字体中选"))
            .onClick(() => void this.pickSystemFont(win, g[role], tag, role)),
        );
      }
      r.addExtraButton((b) => {
        b.setIcon("sliders-horizontal")
          .setTooltip(t("字重、字距、OpenType 特性与按文字系统指定的字体"))
          .onClick(() => {
            const title = `${roleLabel(role)} · ${tag === "default" ? t("默认") : tag}`;
            new RoleModal(this.host.app, title, g[role], () => this.saveSoon(), () => this.host.refresh()).open();
          });
        // Mark the button when something in it is set.
        const r0 = g[role];
        b.extraSettingsEl.toggleClass("rk-hands-has-more", !!(r0.weight || r0.sizeAdjust || r0.letterSpacing || r0.features || r0.variations || r0.perScript));
      });
    });
  }

  private async pickSystemFont(win: LocalFontsWindow, r: HandsRole, tag: string, role: Role) {
    let families: string[];
    try {
      const fonts = await win.queryLocalFonts!();
      families = [...new Set(fonts.map((f) => f.family))].sort((a, b) => a.localeCompare(b));
    } catch {
      new Notice(t("无法读取系统字体"));
      return;
    }
    new FontPickModal(this.host.app, families, async (family) => {
      // Always quoted: an installed font may share a generic family's name (FangSong, fangsong).
      const rest = r.stack.trim() || this.builtin(tag)[role];
      r.stack = `"${family.replace(/["\\]/g, "\\$&")}", ${rest}`;
      await this.host.saveLight();
      this.host.refresh();
    }).open();
  }

  private preview(r: Setting) {
    // Obsidian renders a row again into the same element: drop the previous grid.
    r.settingEl.querySelectorAll(".rk-hands-preview, .rk-hands-warn").forEach((el) => el.remove());
    r.settingEl.addClass("rk-hands-preview-setting");
    const doc = r.settingEl.doc;
    const grid = r.settingEl.createDiv({ cls: "rk-hands-preview" });
    grid.createDiv();
    for (const role of ROLES) grid.createDiv({ cls: "rk-hands-preview-head", text: roleLabel(role) });
    const lines = SAMPLES.map((s) => {
      const line = grid.createDiv({ cls: "rk-hands-preview-row" });
      line.createDiv({ cls: "rk-hands-preview-label", text: s.label });
      const cells = {} as Record<Role, { sample: HTMLElement; used: HTMLElement }>;
      for (const role of ROLES) {
        const cell = line.createDiv({ cls: "rk-hands-cell" });
        cells[role] = { sample: cell.createDiv({ cls: `rk-hands-sample ${ROLE_CLASS[role]}`, text: s.text }), used: cell.createDiv({ cls: "rk-hands-used" }) };
      }
      return { s, line, cells };
    });
    const warn = r.settingEl.createDiv({ cls: "rk-hands-warn" });
    let run = 0;
    const measure = () => {
      const ink = new Ink(doc);
      const view = doc.defaultView ?? window;
      const same: string[] = [];
      for (const { s, cells } of lines) {
        const fontOf = (role: Role) => {
          const cs = view.getComputedStyle(cells[role].sample);
          return { family: cs.fontFamily, print: ink.print(`${cs.fontWeight} 32px ${cs.fontFamily}`, s.text) };
        };
        const fonts = { human: fontOf("human"), ai: fontOf("ai"), quote: fontOf("quote") };
        for (const role of ROLES) {
          const { used, missing } = ink.used(familyList(fonts[role].family), s.text);
          const el = cells[role].used;
          el.empty();
          el.setText(used.startsWith("Rakkan ") ? t("按文字系统指定的字体") : used);
          const first = missing[0];
          if (first && !first.startsWith("Rakkan ")) el.createSpan({ cls: "rk-hands-missing", text: " · " + t("{name} 未安装", { name: first }) });
          if (s.lang === "zh-Hans" && role === "human" && first?.startsWith("LXGW") && !used.startsWith("LXGW")) {
            el.createEl("br");
            el.createEl("a", { text: t("下载霞鹜文楷"), href: WENKAI_URL });
          }
        }
        if (fonts.human.print === fonts.ai.print) same.push(t("{lang}：人写与 AI 显示为同一字体", { lang: s.label }));
        if (fonts.human.print === fonts.quote.print) same.push(t("{lang}：人写与引文显示为同一字体", { lang: s.label }));
      }
      warn.empty();
      warn.toggle(same.length > 0);
      if (!same.length) return;
      for (const [i, text] of same.entries()) {
        const line = warn.createDiv();
        const icon = line.createSpan({ cls: "rk-hands-warn-icon" });
        if (i === 0) setIcon(icon, "alert-triangle");
        line.createSpan({ text });
      }
      warn.createDiv({ cls: "rk-hands-warn-advice", text: t("可换用其他字体，或为 AI 文字改用下划线样式、调高家族色比例。") });
    };
    this.updatePreview = () => {
      const my = ++run;
      const h = this.host.hands();
      for (const { s, line } of lines) applyLang(line, h, s.lang);
      void this.host
        .prepare(doc)
        .then(() => doc.fonts.ready)
        .then(() => {
          if (my === run && grid.isConnected) measure();
        });
    };
    this.updatePreview();
  }

  private vaultFontRow(family: string, path: string, index: number): Row {
    return {
      name: family,
      render: (r) => {
        const h = this.host.hands();
        r.setDesc(path);
        r.settingEl.addClass("rk-hands-vault-font");
        r.addText((tx) => {
          tx.setValue(family).onChange((v) => {
            const f = h.vaultFonts[index];
            if (f && v.trim()) f.family = v.trim();
            this.saveSoon();
          });
          tx.inputEl.addEventListener("change", () => this.host.refresh());
        });
        r.addExtraButton((b) =>
          b
            .setIcon("trash-2")
            .setTooltip(t("移除"))
            .onClick(async () => {
              h.vaultFonts.splice(index, 1);
              await this.host.saveLight();
              this.host.refresh();
            }),
        );
      },
    };
  }

  private addVaultFont() {
    const files = this.host.app.vault.getFiles().filter((f) => FONT_EXTENSIONS.includes(f.extension.toLowerCase()));
    if (!files.length) {
      new Notice(t("库中没有字体文件（.ttf、.otf、.woff、.woff2）"));
      return;
    }
    new VaultFontModal(this.host.app, files, async (file) => {
      const h = this.host.hands();
      if (!h.vaultFonts.some((f) => f.path === file.path)) h.vaultFonts.push({ family: file.basename, path: file.path });
      await this.host.saveLight();
      this.host.refresh();
    }).open();
  }
}

type LocalFontsWindow = Window & { queryLocalFonts?: () => Promise<Array<{ family: string }>> };

/** The finer settings of one role: weight, spacing, OpenType, and fonts per script. */
class RoleModal extends Modal {
  constructor(
    app: App,
    private title: string,
    private role: HandsRole,
    private changed: () => void,
    private closed: () => void,
  ) {
    super(app);
  }

  override onOpen() {
    this.titleEl.setText(this.title);
    this.modalEl.addClass("rk-hands-modal");
    const r = this.role;
    const field = (name: string, desc: string, placeholder: string, get: () => string, set: (v: string) => void) =>
      new Setting(this.contentEl)
        .setName(name)
        .setDesc(desc)
        .addText((tx) =>
          tx
            .setPlaceholder(placeholder)
            .setValue(get())
            .onChange((v) => {
              set(v.trim());
              this.changed();
            }),
        );
    const prop = (key: "weight" | "sizeAdjust" | "letterSpacing" | "features" | "variations") => [
      () => r[key] ?? "",
      (v: string) => {
        if (v) r[key] = v;
        else delete r[key];
      },
    ] as const;
    field(t("字重"), "font-weight", "400", ...prop("weight"));
    field(t("字号对齐"), t("font-size-adjust，用于让不同字体看起来一样大，如 0.5、ic-height 0.9。"), "0.5", ...prop("sizeAdjust"));
    field(t("字距"), "letter-spacing", "0.02em", ...prop("letterSpacing"));
    field(t("OpenType 特性"), t("font-feature-settings，如日文标点挤压用 \"palt\"。"), '"palt"', ...prop("features"));
    field(t("可变字体轴"), "font-variation-settings", '"wght" 450', ...prop("variations"));
    new Setting(this.contentEl).setName(t("按文字系统指定字体")).setHeading();
    this.contentEl.createDiv({ cls: "setting-item-description rk-hands-modal-note", text: t("这些字体合成一个字体，放在字体栈最前面，只用于对应的字符。可以填库里字体文件的名称。") });
    for (const id of SCRIPTS) {
      field(scriptLabels()[id], "", SCRIPT_PLACEHOLDER[id], () => r.perScript?.[id] ?? "", (v) => {
        const ps = { ...(r.perScript ?? {}) };
        if (v) ps[id] = v;
        else delete ps[id];
        if (Object.keys(ps).length) r.perScript = ps;
        else delete r.perScript;
      });
    }
  }

  override onClose() {
    this.contentEl.empty();
    this.closed();
  }
}

/** Pick one of the installed fonts, each shown in itself. */
class FontPickModal extends FuzzySuggestModal<string> {
  constructor(
    app: App,
    private families: string[],
    private chosen: (family: string) => Promise<void>,
  ) {
    super(app);
    this.setPlaceholder(t("搜索系统字体"));
  }

  getItems(): string[] {
    return this.families;
  }

  getItemText(item: string): string {
    return item;
  }

  override renderSuggestion(match: FuzzyMatch<string>, el: HTMLElement) {
    super.renderSuggestion(match, el);
    el.addClass("rk-hands-pick-item");
    el.setCssProps({ "--rk-pick-font": cssFamily(match.item) });
  }

  onChooseItem(item: string) {
    void this.chosen(item);
  }
}

/** Pick a font file in the vault. */
class VaultFontModal extends FuzzySuggestModal<TFile> {
  constructor(
    app: App,
    private files: TFile[],
    private chosen: (file: TFile) => Promise<void>,
  ) {
    super(app);
    this.setPlaceholder(t("选择字体文件"));
  }

  getItems(): TFile[] {
    return this.files;
  }

  getItemText(item: TFile): string {
    return item.path;
  }

  onChooseItem(item: TFile) {
    void this.chosen(item);
  }
}
