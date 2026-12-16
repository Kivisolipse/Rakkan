// The open fonts of the built-in lists, where to download each, and how an
// imported font takes its place: the built-in lists name it, or it goes first
// in a role's stack.

import { PRESET_STACKS, ROLES, stackFamilies, type HandsRole, type PresetId, type Role } from "../cm6/hands";

/** An open font of the built-in lists, as one file from its authors' own releases or the Google Fonts repository. */
export interface OpenFont {
  family: string;
  url: string;
  /** About how large the file is, for a phone on mobile data. */
  size: string;
}

const GOOGLE = "https://github.com/google/fonts/raw/main/ofl/";
const LXGW = (repo: string, file: string) => `https://github.com/lxgw/${repo}/releases/latest/download/${file}`;

/** The open font to get where a language's built-in list for a role has nothing installed. AI text has the system's sans everywhere. */
export const OPEN_FONTS: Partial<Record<PresetId, Partial<Record<Role, OpenFont>>>> = {
  "zh-Hans": {
    human: { family: "LXGW WenKai GB", url: LXGW("LxgwWenkaiGB", "LXGWWenKaiGB-Regular.ttf"), size: "26 MB" },
    quote: { family: "Noto Serif SC", url: `${GOOGLE}notoserifsc/NotoSerifSC%5Bwght%5D.ttf`, size: "25 MB" },
  },
  "zh-Hant": {
    human: { family: "LXGW WenKai TC", url: LXGW("LxgwWenkaiTC", "LXGWWenKaiTC-Regular.ttf"), size: "15 MB" },
    quote: { family: "Noto Serif TC", url: `${GOOGLE}notoseriftc/NotoSerifTC%5Bwght%5D.ttf`, size: "17 MB" },
  },
  ja: {
    human: { family: "Klee One", url: `${GOOGLE}kleeone/KleeOne-Regular.ttf`, size: "9 MB" },
    quote: { family: "Noto Serif JP", url: `${GOOGLE}notoserifjp/NotoSerifJP%5Bwght%5D.ttf`, size: "14 MB" },
  },
  ko: {
    human: { family: "Nanum Brush Script", url: `${GOOGLE}nanumbrushscript/NanumBrushScript-Regular.ttf`, size: "4 MB" },
    quote: { family: "Noto Serif KR", url: `${GOOGLE}notoserifkr/NotoSerifKR%5Bwght%5D.ttf`, size: "24 MB" },
  },
  en: {
    human: { family: "Literata", url: `${GOOGLE}literata/Literata%5Bopsz,wght%5D.ttf`, size: "1 MB" },
  },
};

type Text = (zh: string, vars?: Record<string, string | number>) => string;

/** "Download LXGW WenKai (26 MB)", in the language `t` speaks. */
export function downloadLabel(f: OpenFont, t: Text): string {
  const name = f.family === "LXGW WenKai GB" ? t("霞鹜文楷") : f.family === "LXGW WenKai TC" ? t("霞鹜文楷 TC") : f.family;
  // Chinese puts a space between itself and a Latin name.
  return /^[A-Za-z]/.test(name) ? t("下载 {name}（{size}）", { name, size: f.size }) : t("下载{name}（{size}）", { name, size: f.size });
}

/** Every family the built-in lists name, of any role: one of these takes its place once imported. */
export function builtinFamily(family: string): boolean {
  return Object.values(PRESET_STACKS).some((stacks) => ROLES.some((role) => stackFamilies(stacks[role]).includes(family)));
}

/** Put a family first in a role's stack, before what the stack held, which keeps it no more; an empty stack takes the family alone, the built-in fonts of the note's language following it. */
export function useFont(r: HandsRole, family: string) {
  const rest = r.stack
    .split(",")
    .map((f) => f.trim())
    .filter((f) => f && stackFamilies(f)[0] !== family);
  // Always quoted: an installed font may share a generic family's name (FangSong, fangsong).
  r.stack = [`"${family.replace(/["\\]/g, "\\$&")}"`, ...rest].join(", ");
}
