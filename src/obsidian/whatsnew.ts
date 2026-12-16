// The window shown once after an update that brings something worth seeing,
// and on a first install. It sets the look the update brings beside the
// current one, on the same lines of text, and changes nothing unless asked.

import { getLanguage, Modal, type App } from "obsidian";
import type { Attr } from "../core";
import { styleVars } from "../cm6/colors";
import { resolve, type StyleSettings } from "../cm6/resolve";
import { language, textIn } from "../i18n";
import { appNoteLang, notePreset } from "../cm6/hands";
import { builtinFamily, downloadLabel, OPEN_FONTS, useFont } from "./openfonts";
import { familyList, Ink, isGeneric } from "./ink";
import type { RakkanSettings } from "./settings";

/** The notice of this version. A later notice takes a new id and is shown once again. */
export const NOTICE_ID = "hands";

/** Where each device keeps the id of the last notice it showed. */
export const NOTICE_KEY = "rakkan-notice";

type Lang = "zh" | "en";
type Role = "human" | "ai" | "quote";

/** Public-domain text: Su Shi's Red Cliff; Chaucer quoted before Eliot, as in the demo vault. */
const SAMPLES: Record<Lang, { paras: [Role, string][][] }> = {
  zh: {
    paras: [
      [
        ["human", "于是饮酒乐甚，扣舷而歌之。歌曰："],
        ["quote", "「桂棹兮兰桨，击空明兮溯流光。渺渺兮予怀，望美人兮天一方。」"],
        ["human", "客有吹洞箫者，倚歌而和之。"],
        ["ai", "其声呜呜然，如怨如慕，如泣如诉；"],
        ["human", "余音袅袅，不绝如缕。"],
      ],
    ],
  },
  en: {
    paras: [
      [["quote", "Whan that Aprille with his shoures soote\nThe droghte of March hath perced to the roote"]],
      [
        ["human", "April is the cruellest month, breeding\nLilacs out of the dead land, mixing\n"],
        ["ai", "Memory and desire"],
        ["human", ", stirring\nDull roots with spring rain."],
      ],
    ],
  },
};

const ATTRS: Record<Exclude<Role, "human">, Attr> = {
  ai: { kind: "ai", key: "claude", explicit: true },
  quote: { kind: "quote", explicit: true },
};

const NO_DOC = { blocks: [], definitions: {} };

/** Whether the settings already give the look of this notice: Hands on body text, AI text and quotes underlined. */
export function hasHandsLook(s: RakkanSettings): boolean {
  return s.hands.enabled && s.hands.bodyText && s.aiStyle === "underline" && s.quoteStyle === "underline" && !s.forceStyle;
}

/** The Hands look: Hands on body text, AI text and quotes underlined, no style forced on every author. */
export function setHandsLook(s: RakkanSettings) {
  s.hands = { ...s.hands, enabled: true, bodyText: true };
  s.aiStyle = "underline";
  s.quoteStyle = "underline";
  s.forceStyle = "";
}

function setColourLook(s: RakkanSettings) {
  s.hands = { ...s.hands, enabled: false };
  s.aiStyle = "color";
  s.quoteStyle = "color";
  s.forceStyle = "";
}

export interface NoticeOptions {
  /** A first install: the window welcomes instead of announcing. */
  fresh: boolean;
  /** Upgraded from a pre-Hands version: existing styles were kept intact. */
  upgraded?: boolean;
  settings: RakkanSettings;
  authors: StyleSettings["authors"];
  /** A text font chosen in Appearance, which keeps body text in its own font. */
  textFontSet: boolean;
  /** Ask for font files on the device and load them; returns the families added. */
  importFonts(doc: Document): Promise<string[]>;
  /** Save the settings and redraw the notes. */
  save(): Promise<void>;
  /** Save only Hands/font metadata without altering active style mode. */
  saveHands?: () => Promise<void>;
  /** Load the Hands fonts and variables while the window is open, though Hands is off. */
  preview(on: boolean): void;
}

export class NoticeModal extends Modal {
  private lang: Lang = language();
  /** The app's note language, used as baseline when matching the active preview switcher. */
  private noteLang = appNoteLang(getLanguage());
  /** Counts renders, so that a font check of an earlier one is dropped. */
  private run = 0;

  constructor(
    app: App,
    private o: NoticeOptions,
  ) {
    super(app);
  }

  /** Active preview BCP 47 language synchronized with the `中/EN` switcher. */
  private activeNoteLang(): string {
    if (this.lang === "zh") return this.noteLang?.startsWith("zh") ? this.noteLang : "zh-Hans";
    return this.noteLang?.startsWith("en") ? this.noteLang : "en";
  }

  override onOpen() {
    this.modalEl.addClass("rk-news");
    this.o.preview(true);
    this.render();
  }

  override onClose() {
    this.contentEl.empty();
    this.o.preview(false);
  }

  private render() {
    const t = textIn(this.lang);
    const { contentEl, o } = this;
    const s = o.settings;
    const on = hasHandsLook(s);
    contentEl.empty();
    this.setTitle(o.fresh ? t("欢迎使用 Rakkan") : t("新功能：字迹"));
    contentEl.createEl("p", {
      cls: "rk-news-lead",
      text: o.fresh
        ? t("Rakkan 默认使用字迹：人写、AI 与引文各用一种字体，AI 与引文加下划线。")
        : t("人写、AI 与引文各用一种字体，AI 与引文加下划线。只改变显示，不改动文件。"),
    });
    if (!o.fresh && !on) {
      contentEl.createEl("p", {
        cls: "rk-news-sub",
        text: t("您原有的库样式未被改动。"),
      });
    }

    const hands: StyleSettings = { ...s, authors: o.authors, aiStyle: "underline", quoteStyle: "underline", forceStyle: "", hands: { ...s.hands, enabled: true } };
    const panels = contentEl.createDiv({ cls: "rk-news-panels" });
    if (on) this.panel(panels, t("彩色字"), "rk-news-colour", { ...s, authors: o.authors, aiStyle: "color", quoteStyle: "color", forceStyle: "" });
    else this.panel(panels, t("现在"), "rk-lang", { ...s, authors: o.authors });
    const box = this.panel(panels, on ? t("字迹＋下划线（当前）") : t("字迹＋下划线"), `rk-lang rk-news-hands${o.textFontSet ? "" : " rk-news-body"}`, hands);
    box.createSpan({ cls: "rk-news-probe", attr: { hidden: "" } });
    void this.checkFonts(box, contentEl.createDiv({ cls: "rk-news-warn" }), t);

    contentEl.createEl("p", { cls: "rk-news-foot", text: t("可在设置中随时更改。") });

    const bar = contentEl.createDiv({ cls: "modal-button-container rk-news-bar" });
    const langs = bar.createDiv({ cls: "rk-news-lang" });
    for (const [lang, label] of [["zh", "中"], ["en", "EN"]] as const) {
      if (lang === "en") langs.createSpan({ text: "/" });
      const b = langs.createEl("button", { cls: "rk-news-lang-opt", text: label, attr: { type: "button", "aria-pressed": String(lang === this.lang), lang } });
      b.addEventListener("click", () => {
        if (this.lang === lang) return;
        this.lang = lang;
        this.render();
      });
    }
    if (on) bar.createEl("button", { text: t("改用彩色字") }).addEventListener("click", () => void this.choose(setColourLook));
    else bar.createEl("button", { text: t("保持现状") }).addEventListener("click", () => this.close());
    const cta = bar.createEl("button", { cls: "mod-cta", text: t("使用字迹") });
    cta.addEventListener("click", () => {
      if (on) {
        if (o.fresh) void this.choose(setHandsLook);
        else this.close();
      } else {
        void this.choose(setHandsLook);
      }
    });
    // Enter takes the main button, once Obsidian has focused the window's first button; no focus ring, as nobody tabbed there.
    window.setTimeout(() => cta.focus({ focusVisible: false } as FocusOptions), 0);

    // Rainbow text takes its colours from the position in the column it sits in.
    window.requestAnimationFrame(() => {
      contentEl.querySelectorAll<HTMLElement>(".rk-news-sample").forEach((el) => {
        const r = el.getBoundingClientRect();
        el.setCssProps({ "--rk-x": `${r.left}px`, "--rk-w": `${r.width}px` });
      });
    });
  }

  /** One look: a heading, and the sample with each kind of author resolved as notes resolve it. */
  private panel(parent: HTMLElement, label: string, cls: string, styles: StyleSettings): HTMLElement {
    const sample = SAMPLES[this.lang];
    const panel = parent.createDiv({ cls: "rk-news-panel" });
    panel.createDiv({ cls: "rk-news-label", text: label });
    const box = panel.createDiv({ cls: `rk-news-sample ${cls}`, attr: { lang: this.activeNoteLang() } });
    for (const para of sample.paras) {
      const p = box.createEl("p");
      for (const [role, text] of para) {
        const r = role === "human" ? null : resolve(ATTRS[role], NO_DOC, styles);
        const el = p.createSpan(r ? { cls: r.cls } : {});
        if (r?.style) el.setCssProps(styleVars(r.style));
        text.split("\n").forEach((line, i) => {
          if (i) el.createEl("br");
          el.appendText(line);
        });
      }
    }
    return box;
  }

  /** Under the Hands look: the fonts missing on this device, or two kinds of author drawn in one font, and where to get the fonts. */
  private async checkFonts(box: HTMLElement, warn: HTMLElement, t: ReturnType<typeof textIn>) {
    const run = ++this.run;
    warn.hide();
    await box.doc.fonts.ready;
    const human = box.querySelector<HTMLElement>("span:not([class])");
    const ai = box.querySelector<HTMLElement>(".rk-ai");
    const quote = box.querySelector<HTMLElement>(".rk-quote");
    const probe = box.querySelector<HTMLElement>(".rk-news-probe");
    if (run !== this.run || !human || !ai || !quote || !probe) return;
    const ink = new Ink(box.doc);
    const text = human.textContent ?? "";
    // The human fonts alone, without the theme's font that body text falls back on, and a quote's, each ending in a generic serif.
    const missing = (el: HTMLElement) => {
      const used = ink.used(familyList(box.win.getComputedStyle(el).fontFamily), text).used;
      return !used || isGeneric(used);
    };
    const humanMissing = missing(probe);
    const quoteMissing = missing(quote);
    const [h, a, q] = [human, ai, quote].map((el) => ink.printOf(el, text));
    const messages: string[] = [];
    if (humanMissing) messages.push(t("本机未安装人写字体：正文保持主题字体，仍以下划线区分。"));
    else if (h === a && h === q) messages.push(t("本机缺少所需字体：人写、AI 与引文显示为同一字体，仍以下划线区分。"));
    else if (h === a) messages.push(t("本机缺少所需字体：人写与 AI 显示为同一字体，仍以下划线区分。"));
    else if (h === q) messages.push(t("本机缺少所需字体：人写与引文显示为同一字体，仍以下划线区分。"));
    if (a === q && !(h === a && !humanMissing)) messages.push(t("本机缺少所需字体：AI 与引文显示为同一字体，仍以下划线区分。"));
    if (!messages.length) return;
    for (const m of messages) warn.createDiv({ text: m });
    // Download in the browser, then bring the file in: the plugin fetches nothing itself.
    const fix = warn.createDiv({ cls: "rk-news-fix" });
    const preset = notePreset(this.activeNoteLang());
    const open = OPEN_FONTS[preset] ?? {};
    for (const f of [humanMissing ? open.human : undefined, quoteMissing ? open.quote : undefined]) {
      if (f) fix.createEl("button", { text: downloadLabel(f, t) }).addEventListener("click", () => window.open(f.url));
    }
    // A font the built-in lists do not name goes to the kind of author that lacks one.
    const role = !humanMissing && quoteMissing ? "quote" : "human";
    fix.createEl("button", { text: t("导入字体文件…") }).addEventListener("click", () => {
      void this.o.importFonts(warn.doc).then(async (added) => {
        const mine = added.find((f) => !builtinFamily(f));
        const group = this.o.settings.hands.groups.default;
        if (mine && group) {
          useFont(group[role], mine);
          await (this.o.saveHands ? this.o.saveHands() : this.o.save());
        }
        if (added.length && warn.isConnected) this.render();
      });
    });
    warn.show();
  }

  private async choose(apply: (s: RakkanSettings) => void) {
    apply(this.o.settings);
    this.close();
    await this.o.save();
  }
}
