// Manage model family colours, per-family styles, and custom family prefixes
// in a dedicated searchable modal so the main settings tab stays scannable.

import { Modal, setIcon, setTooltip, type App } from "obsidian";
import { BUILTIN_FAMILIES } from "../core";
import { DEFAULT_COLORS, type ColorPair } from "../cm6/colors";
import { parseExtraPrefixRules, STYLES, type RuleError, type StyleName } from "../cm6/resolve";
import { t } from "../i18n";
import type { RakkanSettings } from "./settings";

export interface ModelFamiliesHost {
  settings(): RakkanSettings;
  save(): Promise<void>;
  onDone(): void;
}

export interface FamilyEntry {
  id: string;
  label: string;
  ownStyle: boolean;
}

export function allFamilies(s: RakkanSettings): FamilyEntry[] {
  return [
    ...BUILTIN_FAMILIES.map((f) => ({ id: f.id, label: f.label, ownStyle: true })),
    ...s.extraPrefixes.map((e) => ({ id: e.family, label: e.label ?? e.family, ownStyle: true })),
    { id: "generic", label: t("其他 AI"), ownStyle: false },
    { id: "quote", label: t("引用"), ownStyle: false },
  ].filter((f, i, all) => all.findIndex((g) => g.id === f.id) === i);
}

export function customizedFamilyCount(s: RakkanSettings): number {
  const ids = new Set(allFamilies(s).map((f) => f.id));
  let count = 0;
  for (const id of ids) {
    if (s.colors[id] || s.familyStyle[id]) count++;
  }
  return count;
}

export function formatRuleError(err: RuleError): string {
  switch (err.kind) {
    case "missing-eq":
      return t("第 {line} 行：缺少「=」分隔符", { line: err.line });
    case "missing-key":
      return t("第 {line} 行：等号左侧不能为空", { line: err.line });
    case "bad-style":
      return t("第 {line} 行：未知样式「{token}」（可用：color / colour、gradient、rainbow、underline、none）", {
        line: err.line,
        token: err.token ?? "",
      });
    case "missing-label":
      return t("第 {line} 行：家族名不能为空", { line: err.line });
    case "duplicate-prefix":
      return t("第 {line} 行：前缀「{token}」重复", { line: err.line, token: err.token ?? "" });
  }
}

export function renderRuleErrors(container: HTMLElement, errors: RuleError[]) {
  container.empty();
  container.toggle(errors.length > 0);
  for (const err of errors) {
    container.createDiv({ cls: "rk-setting-error", text: formatRuleError(err) });
  }
}

const styleLabels = (): Record<StyleName, string> => ({
  color: t("彩色字"),
  gradient: t("渐变字"),
  rainbow: t("彩虹字"),
  underline: t("下划线"),
  none: t("关闭"),
});

export function effectiveFamilyStyle(s: RakkanSettings, f: FamilyEntry): StyleName {
  if (s.forceStyle) return s.forceStyle;
  if (f.ownStyle && s.familyStyle[f.id]) return s.familyStyle[f.id];
  return f.id === "quote" ? s.quoteStyle : s.aiStyle;
}

export class ModelFamiliesModal extends Modal {
  private query = "";
  private listEl!: HTMLElement;
  private saveTimer: number | undefined;

  constructor(
    app: App,
    private host: ModelFamiliesHost,
  ) {
    super(app);
  }

  private scheduleSave() {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = undefined;
      void this.host.save();
    }, 400);
  }

  private flushSave(): Promise<void> {
    if (this.saveTimer !== undefined) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    return this.host.save();
  }

  override onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    this.modalEl.addClass("rk-families-modal");
    this.setTitle(t("模型家族"));

    contentEl.createEl("p", {
      cls: "setting-item-description rk-families-intro",
      text: t("为各模型家族设置浅色与深色主题颜色及单独样式。仅当该家族生效样式为「渐变字」时显示渐变终止色。"),
    });

    const search = contentEl.createEl("input", {
      type: "search",
      cls: "rk-families-search",
      attr: { placeholder: t("搜索模型家族"), "aria-label": t("搜索模型家族") },
    });
    search.addEventListener("input", () => {
      this.query = search.value;
      this.renderList();
    });

    this.listEl = contentEl.createDiv({ cls: "rk-families-list" });
    this.renderList();

    this.renderCustomPrefixes(contentEl);
  }

  private renderList() {
    const s = this.host.settings();
    const q = this.query.trim().toLowerCase();
    this.listEl.empty();
    const shown = allFamilies(s).filter((f) => !q || f.label.toLowerCase().includes(q) || f.id.toLowerCase().includes(q));
    if (!shown.length) {
      this.listEl.createDiv({ cls: "rk-authors-empty", text: t("没有匹配的模型家族") });
      return;
    }
    for (const f of shown) this.renderRow(f);
  }

  private renderRow(f: FamilyEntry) {
    const s = this.host.settings();
    const row = this.listEl.createDiv({ cls: "rk-families-row" });
    const head = row.createDiv({ cls: "rk-families-head" });
    head.createSpan({ cls: "rk-families-name", text: f.label });
    if (f.id !== f.label.toLowerCase()) head.createEl("small", { cls: "rk-families-id", text: f.id });

    const controls = row.createDiv({ cls: "rk-families-controls" });
    const d = DEFAULT_COLORS[f.id] ?? DEFAULT_COLORS.generic;
    const cur = (): Required<ColorPair> => {
      const own = s.colors[f.id];
      return own ? { light2: own.light, dark2: own.dark, ...own } : { ...d };
    };
    const isGradient = effectiveFamilyStyle(s, f) === "gradient";

    const addPicker = (which: keyof ColorPair, label: string) => {
      const field = controls.createEl("label", { cls: "rk-color-field" });
      field.createSpan({ cls: "rk-color-label", text: label });
      const input = field.createEl("input", {
        type: "color",
        value: cur()[which],
        attr: { "aria-label": `${f.label} · ${label}` },
      });
      setTooltip(input, label);
      input.addEventListener("input", () => {
        s.colors[f.id] = { ...cur(), [which]: input.value };
        this.scheduleSave();
      });
    };

    addPicker("light", t("浅色"));
    if (isGradient) addPicker("light2", t("浅色渐变终"));
    addPicker("dark", t("深色"));
    if (isGradient) addPicker("dark2", t("深色渐变终"));

    if (f.ownStyle) {
      const labels = styleLabels();
      const select = controls.createEl("select", { cls: "dropdown rk-families-style", attr: { "aria-label": `${f.label} · ${t("样式")}` } });
      select.createEl("option", { value: "", text: t("跟随默认") });
      for (const st of STYLES) select.createEl("option", { value: st, text: labels[st] });
      select.value = s.familyStyle[f.id] ?? "";
      select.addEventListener("change", () => {
        if (select.value) s.familyStyle[f.id] = select.value as StyleName;
        else delete s.familyStyle[f.id];
        void this.flushSave().then(() => this.renderList());
      });
    }

    const reset = controls.createEl("button", { cls: "clickable-icon", attr: { type: "button", "aria-label": t("恢复默认颜色") } });
    setIcon(reset, "rotate-ccw");
    setTooltip(reset, t("恢复默认颜色"));
    reset.addEventListener("click", () => {
      delete s.colors[f.id];
      void this.flushSave().then(() => this.renderList());
    });
  }

  private renderCustomPrefixes(parent: HTMLElement) {
    const s = this.host.settings();
    const section = parent.createDiv({ cls: "rk-families-prefixes" });
    section.createEl("h3", { text: t("自定义家族前缀") });
    section.createEl("p", {
      cls: "setting-item-description",
      text: t("每行一项：模型 ID 前缀 = 家族名，例如 ernie = ERNIE。"),
    });
    const ta = section.createEl("textarea", {
      cls: "rk-families-textarea",
      attr: { rows: "3", placeholder: "ernie = ERNIE" },
    });
    ta.value = s.extraPrefixes.map((e) => `${e.prefix} = ${e.label ?? e.family}`).join("\n");
    const errBox = section.createDiv({ cls: "rk-setting-errors" });
    errBox.hide();

    ta.addEventListener("input", () => {
      const { prefixes, errors } = parseExtraPrefixRules(ta.value);
      s.extraPrefixes = prefixes;
      renderRuleErrors(errBox, errors);
      void this.host.save();
    });
    ta.addEventListener("change", () => this.renderList());
  }

  override onClose() {
    if (this.saveTimer !== undefined) {
      void this.flushSave();
    }
    this.contentEl.empty();
    this.host.onDone();
  }
}
