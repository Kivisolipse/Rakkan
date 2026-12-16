// Which font the browser actually draws with, found by drawing: the settings
// preview and the what's-new window use it to tell a missing font.

import { cssFamily, familyList, isGeneric } from "../cm6/hands";

export { cssFamily, familyList, isGeneric };

/** Draws text and sums up the pixels, to tell fonts apart without knowing their names. */
export class Ink {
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

  /** How an element's text is drawn, weight and family as computed. */
  printOf(el: HTMLElement, text: string): string {
    const cs = (el.ownerDocument.defaultView ?? window).getComputedStyle(el);
    return this.print(`${cs.fontWeight} 32px ${cs.fontFamily}`, text);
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
