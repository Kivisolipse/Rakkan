// The font faces Hands loads: vault font files, and the families put together
// from per-script fonts. FontFace objects belong to one document, so each
// window (the main one, popouts, the PDF export's) gets its own.

import { normalizePath, TFile, type App } from "obsidian";
import { faceSpecs, type FaceSpec, type HandsSettings } from "../cm6/hands";

/** `document.fonts` is a set of faces; the DOM typings without DOM.Iterable leave that out. */
const faceSet = (doc: Document) => doc.fonts as unknown as Set<FontFace>;

export class HandsFonts {
  private loaded = new Map<Document, { key: string; faces: FontFace[] }>();

  constructor(private app: App) {}

  /** A vault font's address, or null when the file is not there. */
  private url = (path: string): string | null => {
    const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
    return file instanceof TFile ? this.app.vault.getResourcePath(file) : null;
  };

  specs(h: HandsSettings | null): FaceSpec[] {
    return h ? faceSpecs(h, this.url) : [];
  }

  /** Make `doc` hold exactly the faces the settings ask for; resolves once they have loaded or failed. */
  async sync(h: HandsSettings | null, doc: Document = document): Promise<void> {
    const specs = this.specs(h);
    const key = JSON.stringify(specs);
    const had = this.loaded.get(doc);
    if (had?.key === key) return;
    this.drop(doc);
    if (!specs.length) return;
    const FontFaceOf = (doc.defaultView as (Window & typeof globalThis) | null)?.FontFace;
    if (!FontFaceOf) return;
    const faces: FontFace[] = [];
    for (const s of specs) {
      try {
        const descriptors: FontFaceDescriptors = {};
        if (s.unicodeRange) descriptors.unicodeRange = s.unicodeRange;
        if (s.weight) descriptors.weight = s.weight;
        const face = new FontFaceOf(s.family, s.source, descriptors);
        faceSet(doc).add(face);
        faces.push(face);
      } catch (e) {
        console.debug("Rakkan: a font face could not be created", s, e);
      }
    }
    this.loaded.set(doc, { key, faces });
    // A local name that is not installed fails to load; the stack then falls through to the next font.
    await Promise.all(faces.map((f) => f.load().catch(() => null)));
  }

  /** The documents that hold faces, forgetting those of closed windows. */
  documents(): Document[] {
    for (const doc of [...this.loaded.keys()]) if (!doc.defaultView || doc.defaultView.closed) this.loaded.delete(doc);
    return [...this.loaded.keys()];
  }

  /** Remove the faces from one document. */
  drop(doc: Document) {
    const had = this.loaded.get(doc);
    if (!had) return;
    for (const f of had.faces) faceSet(doc).delete(f);
    this.loaded.delete(doc);
  }

  /** Remove every face from every document. */
  clear() {
    for (const doc of [...this.loaded.keys()]) this.drop(doc);
  }
}
