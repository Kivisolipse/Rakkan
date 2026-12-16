// Fonts the user brings. Where a device lacks a font of the built-in lists, a
// link downloads an open one in the browser; the import copies font files from
// the device into the vault, where Hands loads them under the family name the
// file gives itself, so a font the built-in lists name takes its place there
// at once. The plugin itself fetches nothing.

import { Notice, normalizePath, type App, type TFile } from "obsidian";
import type { HandsSettings, VaultFont } from "../cm6/hands";
import { t } from "../i18n";
import { fontInfo, isFont, type FontInfo } from "./fontfile";
import { builtinFamily } from "./openfonts";

const ACCEPT = ".ttf,.otf,.woff,.woff2,font/ttf,font/otf,font/woff,font/woff2";

/** The system's file picker (on iPhone, the Files app). Call it from the click itself: a browser opens it for a user's gesture only. */
function pick(doc: Document): Promise<File[]> {
  return new Promise((resolve) => {
    const input = doc.body.createEl("input", { attr: { type: "file", accept: ACCEPT, multiple: "" } });
    input.hide();
    const done = (files: File[]) => {
      input.remove();
      resolve(files);
    };
    input.addEventListener("change", () => done(input.files ? Array.from(input.files) : []), { once: true });
    input.addEventListener("cancel", () => done([]), { once: true });
    input.click();
  });
}

/** A file of the vault with the same name and size, or a new one in the attachment folder. */
async function place(app: App, name: string, data: ArrayBuffer): Promise<string> {
  const same = app.vault.getFiles().find((f) => f.name === name && f.stat.size === data.byteLength);
  if (same) return same.path;
  const path = normalizePath(await app.fileManager.getAvailablePathForAttachment(name));
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  if (dir && !app.vault.getAbstractFileByPath(dir)) await app.vault.createFolder(dir);
  await app.vault.createBinary(path, data);
  return path;
}

/** Add a vault file to the vault fonts, or update its entry; returns its family. */
export function addVaultFont(h: HandsSettings, path: string, info: FontInfo): string {
  const font: VaultFont = { family: info.family, path, ...(info.weight ? { weight: info.weight } : {}), ...(info.style ? { style: info.style } : {}) };
  const at = h.vaultFonts.findIndex((f) => normalizePath(f.path) === path);
  if (at >= 0) h.vaultFonts[at] = font;
  else h.vaultFonts.push(font);
  return info.family;
}

/** Read a font's metadata, or fall back to `fallbackName` when its name table is unreadable (e.g. `.woff2`). */
export async function detectFontMetadata(data: ArrayBuffer | null, fallbackName: string): Promise<{ info: FontInfo; usedFallback: boolean }> {
  const parsed = data && isFont(data) ? await fontInfo(data).catch(() => null) : null;
  if (parsed) return { info: parsed, usedFallback: false };
  return { info: { family: fallbackName }, usedFallback: true };
}

/** What a vault file says about itself, or its name when it says nothing readable. */
export async function vaultFontInfo(app: App, file: TFile): Promise<FontInfo> {
  const data = await app.vault.readBinary(file).catch(() => null);
  const { info, usedFallback } = await detectFontMetadata(data, file.basename);
  if (usedFallback) {
    new Notice(t("未能从「{name}」读取字体名称，已暂用文件名「{family}」；可在下方字体列表中修改。", { name: file.name, family: info.family }), 8000);
  }
  return info;
}

/**
 * Ask for font files on the device, copy them into the vault and add them to
 * the vault fonts of `h`. Returns the families added; the caller saves.
 */
export async function importFonts(app: App, h: HandsSettings, doc: Document): Promise<string[]> {
  const files = await pick(doc);
  const added: string[] = [];
  const fallbackNames: string[] = [];
  for (const file of files) {
    try {
      const data = await file.arrayBuffer();
      if (!isFont(data)) {
        new Notice(t("不是字体文件：{name}", { name: file.name }));
        continue;
      }
      const path = await place(app, file.name, data);
      const stem = file.name.replace(/\.[^.]+$/, "");
      const { info, usedFallback } = await detectFontMetadata(data, stem);
      added.push(addVaultFont(h, path, info));
      if (usedFallback) fallbackNames.push(info.family);
    } catch (e) {
      console.error("Rakkan: a font file could not be imported", file.name, e);
      new Notice(t("无法导入：{name}", { name: file.name }));
    }
  }
  if (!added.length) return added;
  const families = [...new Set(added)];
  const names = families.join(t("、"));
  new Notice(families.every(builtinFamily) ? t("已导入：{names}", { names }) : t("已导入：{names}。可在人写、AI、引文的「选择字体」中选用。", { names }));
  if (fallbackNames.length) {
    const fb = [...new Set(fallbackNames)].join(t("、"));
    new Notice(t("部分字体（如 .woff2）无法读取内部名称，已暂用文件名「{names}」；可在下方库字体列表中修改名称。", { names: fb }), 8000);
  }
  return families;
}
