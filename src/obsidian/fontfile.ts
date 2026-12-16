// What a font file says about itself: whether it is one, and its family name,
// read from the name table without loading the font.

const tag = (view: DataView, at: number) => String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));

/** Whether the bytes begin as a font file does: TrueType, OpenType, a collection, WOFF or WOFF2. */
export function isFont(data: ArrayBuffer): boolean {
  if (data.byteLength < 12) return false;
  const view = new DataView(data);
  return view.getUint32(0) === 0x00010000 || ["OTTO", "true", "ttcf", "wOFF", "wOF2"].includes(tag(view, 0));
}

async function inflate(bytes: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Response(stream).arrayBuffer();
}

/** One table of a font file, or null when it has none or is WOFF2, whose tables come compressed together. */
async function table(data: ArrayBuffer, name: string): Promise<DataView | null> {
  const view = new DataView(data);
  const kind = tag(view, 0);
  if (kind === "wOFF") {
    for (let i = 0, n = view.getUint16(12); i < n; i++) {
      const at = 44 + i * 20;
      if (tag(view, at) !== name) continue;
      const offset = view.getUint32(at + 4), length = view.getUint32(at + 8), plain = view.getUint32(at + 12);
      const bytes = new Uint8Array(data, offset, length);
      return new DataView(length < plain ? await inflate(bytes) : bytes.slice().buffer);
    }
    return null;
  }
  if (kind === "wOF2") return null;
  // A collection holds its fonts in turn; the first one speaks for it.
  const start = kind === "ttcf" ? view.getUint32(12) : 0;
  for (let i = 0, n = view.getUint16(start + 4); i < n; i++) {
    const at = start + 12 + i * 16;
    if (tag(view, at) === name) return new DataView(data, view.getUint32(at + 8), view.getUint32(at + 12));
  }
  return null;
}

const UNSAFE_FONT_FAMILY_RE = /[;{}<>\\"'`]|\/\*|\*\/|url\s*\(|@import/i;

function isSafeFontFamily(name: string): boolean {
  if (!name || UNSAFE_FONT_FAMILY_RE.test(name)) return false;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  return true;
}

/** The family of a name table: the typographic family where there is one, else the family, in English where it has it. */
function familyOf(names: DataView): string | null {
  const count = names.getUint16(2);
  const strings = names.getUint16(4);
  let best: { rank: number; name: string } | null = null;
  for (let i = 0; i < count; i++) {
    const at = 6 + i * 12;
    const platform = names.getUint16(at), encoding = names.getUint16(at + 2), language = names.getUint16(at + 4), id = names.getUint16(at + 6);
    if (id !== 16 && id !== 1) continue;
    const unicode = platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
    const roman = platform === 1 && encoding === 0;
    if (!unicode && !roman) continue;
    const length = names.getUint16(at + 8), offset = strings + names.getUint16(at + 10);
    let name = "";
    if (unicode) for (let k = 0; k + 1 < length; k += 2) name += String.fromCharCode(names.getUint16(offset + k));
    else for (let k = 0; k < length; k++) name += String.fromCharCode(names.getUint8(offset + k));
    name = name.trim();
    if (!isSafeFontFamily(name)) continue;
    // Typographic family first; then English, then any Unicode name, then Mac Roman.
    const rank = (id === 16 ? 0 : 4) + (platform === 3 && language === 0x409 ? 0 : unicode ? 1 : 2);
    if (!best || rank < best.rank) best = { rank, name };
  }
  return best?.name ?? null;
}

export interface FontInfo {
  family: string;
  /** A weight, or the range a variable font covers: "400", "200 900". */
  weight?: string;
  style?: "italic";
}

/**
 * What a font file says about itself: its family, its weight, and whether it
 * is italic, so that the files of one family load as its faces. Null when it
 * holds no readable name (WOFF2).
 */
export async function fontInfo(data: ArrayBuffer): Promise<FontInfo | null> {
  const names = await table(data, "name");
  const family = names && familyOf(names);
  if (!family) return null;
  const info: FontInfo = { family };
  const os2 = await table(data, "OS/2");
  if (os2 && os2.byteLength >= 64) {
    const weight = os2.getUint16(4);
    if (weight >= 1 && weight <= 1000) info.weight = String(weight);
    // fsSelection: italic, or oblique.
    if (os2.getUint16(62) & 0x201) info.style = "italic";
  }
  const fvar = await table(data, "fvar");
  if (fvar && fvar.byteLength >= 16) {
    const axes = fvar.getUint16(4), count = fvar.getUint16(8), size = fvar.getUint16(10);
    for (let i = 0; i < count; i++) {
      const at = axes + i * size;
      if (tag(fvar, at) !== "wght") continue;
      const min = Math.round(fvar.getInt32(at + 4) / 65536), max = Math.round(fvar.getInt32(at + 12) / 65536);
      if (min >= 1 && max <= 1000 && min < max) info.weight = `${min} ${max}`;
    }
  }
  return info;
}
