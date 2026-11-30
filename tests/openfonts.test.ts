import { describe, expect, it } from "vitest";
import { PRESET_STACKS, ROLES, stackFamilies, type PresetId } from "../src/cm6/hands";
import { textIn } from "../src/i18n";
import { builtinFamily, downloadLabel, OPEN_FONTS, useFont } from "../src/obsidian/openfonts";

describe("open fonts", () => {
  it("offers only fonts the built-in list of that language and role names, so an import takes effect at once", () => {
    for (const [lang, roles] of Object.entries(OPEN_FONTS)) {
      for (const role of ROLES) {
        const font = roles[role];
        if (font) expect(stackFamilies(PRESET_STACKS[lang as PresetId][role]), `${lang} ${role}`).toContain(font.family);
      }
    }
  });

  it("links to the authors' releases or the Google Fonts repository, over HTTPS", () => {
    for (const roles of Object.values(OPEN_FONTS)) {
      for (const font of Object.values(roles)) expect(font.url).toMatch(/^https:\/\/github\.com\/(lxgw|google\/fonts)\//);
    }
  });

  it("names the download in the language of the window", () => {
    const zh = textIn("zh"), en = textIn("en");
    const kai = OPEN_FONTS["zh-Hans"]!.human!, song = OPEN_FONTS["zh-Hans"]!.quote!;
    expect(downloadLabel(kai, zh)).toBe("下载霞鹜文楷（26 MB）");
    expect(downloadLabel(kai, en)).toBe("Download LXGW WenKai (26 MB)");
    expect(downloadLabel(song, zh)).toBe("下载 Noto Serif SC（25 MB）");
    expect(downloadLabel(song, en)).toBe("Download Noto Serif SC (25 MB)");
  });

  it("tells a family of the built-in lists from any other", () => {
    expect(builtinFamily("LXGW WenKai GB")).toBe(true);
    expect(builtinFamily("Literata")).toBe(true);
    expect(builtinFamily("Comic Neue")).toBe(false);
  });

  it("puts a chosen family first, quoted, alone in an empty stack", () => {
    const r = { stack: "" };
    useFont(r, "Comic Neue");
    expect(r.stack).toBe(`"Comic Neue"`);
    useFont(r, `Odd "Name"`);
    expect(r.stack).toBe(`"Odd \\"Name\\"", "Comic Neue"`);
    // A family already in the stack moves to the front.
    const k = { stack: `"LXGW WenKai GB", "LXGW WenKai Lite", KaiTi, serif` };
    useFont(k, "LXGW WenKai Lite");
    expect(k.stack).toBe(`"LXGW WenKai Lite", "LXGW WenKai GB", KaiTi, serif`);
    useFont(k, "KaiTi");
    expect(k.stack).toBe(`"KaiTi", "LXGW WenKai Lite", "LXGW WenKai GB", serif`);
  });
});
