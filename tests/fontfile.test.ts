import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { fontInfo, isFont } from "../src/obsidian/fontfile";

interface NameRecord {
  platform: number;
  encoding: number;
  language: number;
  id: number;
  text: string;
}

const win = (id: number, text: string, language = 0x409): NameRecord => ({ platform: 3, encoding: 1, language, id, text });

function nameTable(records: NameRecord[]): Buffer {
  const strings = records.map((r) => (r.platform === 1 ? Buffer.from(r.text, "latin1") : Buffer.from(r.text, "utf16le").swap16()));
  const head = Buffer.alloc(6 + records.length * 12);
  head.writeUInt16BE(records.length, 2);
  head.writeUInt16BE(head.length, 4);
  let offset = 0;
  records.forEach((r, i) => {
    const at = 6 + i * 12;
    for (const [k, v] of [r.platform, r.encoding, r.language, r.id, strings[i].length, offset].entries()) head.writeUInt16BE(v, at + k * 2);
    offset += strings[i].length;
  });
  return Buffer.concat([head, ...strings]);
}

/** An OS/2 table: the weight class, and fsSelection with or without the italic bit. */
function os2(weight: number, italic: boolean): Buffer {
  const t = Buffer.alloc(96);
  t.writeUInt16BE(weight, 4);
  t.writeUInt16BE(italic ? 0x01 : 0x40, 62);
  return t;
}

/** An fvar table with one axis. */
function fvar(axis: string, min: number, max: number): Buffer {
  const t = Buffer.alloc(16 + 20);
  t.writeUInt16BE(16, 4);
  t.writeUInt16BE(1, 8);
  t.writeUInt16BE(20, 10);
  t.write(axis, 16, "latin1");
  t.writeInt32BE(min * 65536, 20);
  t.writeInt32BE(400 * 65536, 24);
  t.writeInt32BE(max * 65536, 28);
  return t;
}

/** A font file of the given tables, starting at `start` in the file (a collection puts its header before). */
function sfnt(tables: Record<string, Buffer>, version = 0x00010000, start = 0): Buffer {
  const entries = Object.entries(tables);
  const dir = Buffer.alloc(12 + entries.length * 16);
  dir.writeUInt32BE(version, 0);
  dir.writeUInt16BE(entries.length, 4);
  let offset = start + dir.length;
  entries.forEach(([tag, data], i) => {
    dir.write(tag, 12 + i * 16, "latin1");
    dir.writeUInt32BE(offset, 20 + i * 16);
    dir.writeUInt32BE(data.length, 24 + i * 16);
    offset += data.length;
  });
  return Buffer.concat([dir, ...entries.map(([, data]) => data)]);
}

const named = (records: NameRecord[], version?: number, start?: number) => sfnt({ name: nameTable(records) }, version, start);

function woff(records: NameRecord[], compress: boolean): Buffer {
  const name = nameTable(records);
  // WOFF keeps a table uncompressed when compressing would not make it smaller.
  const data = compress ? deflateSync(name) : name;
  if (compress && data.length >= name.length) throw new Error("the table did not compress");
  const head = Buffer.alloc(44 + 20);
  head.write("wOFF", 0, "latin1");
  head.writeUInt32BE(0x00010000, 4);
  head.writeUInt16BE(1, 12);
  head.write("name", 44, "latin1");
  head.writeUInt32BE(head.length, 48);
  head.writeUInt32BE(data.length, 52);
  head.writeUInt32BE(name.length, 56);
  return Buffer.concat([head, data]);
}

const buffer = (b: Buffer) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const familyOf = async (b: Buffer) => (await fontInfo(buffer(b)))?.family ?? null;

describe("font files", () => {
  it("tells a font file by its first bytes", () => {
    expect(isFont(buffer(named([win(1, "A")])))).toBe(true);
    expect(isFont(buffer(named([win(1, "A")], 0x4f54544f)))).toBe(true); // OTTO
    expect(isFont(buffer(woff([win(1, "A")], false)))).toBe(true);
    expect(isFont(buffer(Buffer.from("wOF2\0\0\0\0\0\0\0\0")))).toBe(true);
    expect(isFont(buffer(Buffer.from("PK\x03\x04 a zip file")))).toBe(false);
    expect(isFont(buffer(Buffer.from("short")))).toBe(false);
  });

  it("reads the typographic family before the family, and English before other languages", async () => {
    expect(await familyOf(named([win(1, "霞鹜文楷 GB", 0x804), win(1, "LXGW WenKai GB Light"), win(16, "LXGW WenKai GB")]))).toBe("LXGW WenKai GB");
    expect(await familyOf(named([win(1, "霞鹜文楷 GB", 0x804), win(1, "LXGW WenKai GB")]))).toBe("LXGW WenKai GB");
    expect(await familyOf(named([win(1, "霞鹜文楷 GB", 0x804)]))).toBe("霞鹜文楷 GB");
  });

  it("reads a Mac Roman name when the file has no other", async () => {
    expect(await familyOf(named([{ platform: 1, encoding: 0, language: 0, id: 1, text: "Palatino" }]))).toBe("Palatino");
  });

  it("reads the first font of a collection", async () => {
    const head = Buffer.alloc(16);
    head.write("ttcf", 0, "latin1");
    head.writeUInt32BE(0x00010000, 4);
    head.writeUInt32BE(1, 8);
    head.writeUInt32BE(16, 12);
    expect(await familyOf(Buffer.concat([head, named([win(1, "Songti SC")], 0x00010000, 16)]))).toBe("Songti SC");
  });

  it("reads WOFF, compressed or not, and gives up on WOFF2", async () => {
    const notice = win(0, "Copyright 2017 The Literata Project Authors. ".repeat(8));
    expect(await familyOf(woff([notice, win(1, "Literata")], true))).toBe("Literata");
    expect(await familyOf(woff([win(1, "Literata")], false))).toBe("Literata");
    expect(await fontInfo(buffer(Buffer.from("wOF2\0\0\0\0\0\0\0\0")))).toBeNull();
  });

  it("reads the weight and italics, and a variable font's range of weights", async () => {
    const name = nameTable([win(1, "Literata")]);
    expect(await fontInfo(buffer(sfnt({ name, "OS/2": os2(400, false) })))).toEqual({ family: "Literata", weight: "400" });
    expect(await fontInfo(buffer(sfnt({ name, "OS/2": os2(700, true) })))).toEqual({ family: "Literata", weight: "700", style: "italic" });
    expect(await fontInfo(buffer(sfnt({ name, "OS/2": os2(400, true), fvar: fvar("wght", 200, 900) })))).toEqual({ family: "Literata", weight: "200 900", style: "italic" });
    expect(await fontInfo(buffer(sfnt({ name, "OS/2": os2(400, false), fvar: fvar("opsz", 7, 72) })))).toEqual({ family: "Literata", weight: "400" });
  });

  it("rejects font family names containing HTML, CSS delimiters, or control characters", async () => {
    expect(await familyOf(named([win(1, 'Evil; } </style><script>alert(1)</script><style>')]))).toBeNull();
    expect(await familyOf(named([win(1, "Evil{color:red}")]))).toBeNull();
    expect(await familyOf(named([win(1, "Evil\x00Font")]))).toBeNull();
    expect(await familyOf(named([win(1, "Evil\nFont")]))).toBeNull();
    // Falls back to a clean record when the typographic family is crafted.
    expect(await familyOf(named([win(16, "Bad</style>"), win(1, "Clean Serif")]))).toBe("Clean Serif");
  });

  it("rejects WOFF tables exceeding the decompression cap or spoofing origLength", async () => {
    const buildWoffRaw = (rawTable: Buffer, origLength: number, compOverride?: Buffer) => {
      const compressed = compOverride ?? deflateSync(rawTable);
      const head = Buffer.alloc(44 + 20);
      head.write("wOFF", 0, "latin1");
      head.writeUInt32BE(0x00010000, 4);
      head.writeUInt16BE(1, 12);
      head.write("name", 44, "latin1");
      head.writeUInt32BE(head.length, 48);
      head.writeUInt32BE(compressed.length, 52);
      head.writeUInt32BE(origLength, 56);
      return { buf: Buffer.concat([head, compressed]), compressedBytes: compressed.length };
    };

    // Small compressed control WOFF still parses.
    const smallName = Buffer.concat([nameTable([win(1, "InflatedCheck")]), Buffer.alloc(256)]);
    const control = buildWoffRaw(smallName, smallName.length);
    expect(await fontInfo(buffer(control.buf))).toEqual({ family: "InflatedCheck" });

    // 10 MiB zero-padded WOFF name table (~10 KB compressed).
    const targetUncompressed = 10 * 1024 * 1024;
    const baseName = nameTable([win(1, "InflatedCheck")]);
    const bigName = Buffer.concat([baseName, Buffer.alloc(targetUncompressed - baseName.length)]);

    // Declared origLength above the 1 MiB cap.
    const bombDeclared = buildWoffRaw(bigName, bigName.length);
    expect(await fontInfo(buffer(bombDeclared.buf))).toBeNull();

    // Spoofed small origLength whose deflate stream still expands to 10 MiB.
    const bombSpoofed = buildWoffRaw(bigName, bombDeclared.compressedBytes + 1);
    expect(await fontInfo(buffer(bombSpoofed.buf))).toBeNull();

    // Inflated byte count smaller than declared origLength.
    const inflatedMismatch = buildWoffRaw(smallName, smallName.length + 16);
    expect(await fontInfo(buffer(inflatedMismatch.buf))).toBeNull();

    // Invalid compLength > origLength.
    const invalidLengths = buildWoffRaw(smallName, 4);
    expect(await fontInfo(buffer(invalidLengths.buf))).toBeNull();

    // Corrupted deflate payload.
    const corruptDeflate = buildWoffRaw(smallName, smallName.length, Buffer.from([0x78, 0x9c, 0xff, 0xff]));
    expect(await fontInfo(buffer(corruptDeflate.buf))).toBeNull();
  });

  it("returns null cleanly on truncated or out-of-bounds font headers and tables", async () => {
    // Empty and short buffers.
    expect(await fontInfo(new ArrayBuffer(0))).toBeNull();
    expect(await fontInfo(buffer(Buffer.from("wOFF\0\0\0\0\0\0\0\0")))).toBeNull();

    // Truncated WOFF directory (declares 5 tables but has no directory bytes).
    const truncWoffDir = Buffer.alloc(44);
    truncWoffDir.write("wOFF", 0, "latin1");
    truncWoffDir.writeUInt16BE(5, 12);
    expect(await fontInfo(buffer(truncWoffDir))).toBeNull();

    // WOFF table entry pointing past end of file.
    const oobWoffTable = Buffer.alloc(44 + 20);
    oobWoffTable.write("wOFF", 0, "latin1");
    oobWoffTable.writeUInt16BE(1, 12);
    oobWoffTable.write("name", 44, "latin1");
    oobWoffTable.writeUInt32BE(1000, 48);
    oobWoffTable.writeUInt32BE(32, 52);
    oobWoffTable.writeUInt32BE(32, 56);
    expect(await fontInfo(buffer(oobWoffTable))).toBeNull();

    // Truncated TTC header and empty TTC collection.
    const emptyTtc = Buffer.alloc(16);
    emptyTtc.write("ttcf", 0, "latin1");
    expect(await fontInfo(buffer(emptyTtc))).toBeNull();

    // SFNT table pointing out of bounds.
    const oobSfnt = Buffer.alloc(12 + 16);
    oobSfnt.writeUInt32BE(0x00010000, 0);
    oobSfnt.writeUInt16BE(1, 4);
    oobSfnt.write("name", 12, "latin1");
    oobSfnt.writeUInt32BE(500, 20);
    oobSfnt.writeUInt32BE(32, 24);
    expect(await fontInfo(buffer(oobSfnt))).toBeNull();

    // Truncated name table and out-of-bounds name string offset.
    expect(await fontInfo(buffer(sfnt({ name: Buffer.alloc(4) })))).toBeNull();
    const badName = nameTable([win(1, "Broken")]);
    badName.writeUInt16BE(999, 6 + 10); // string offset past end of table
    expect(await fontInfo(buffer(sfnt({ name: badName })))).toBeNull();

    // Truncated fvar axis record should not throw; still returns family.
    const truncFvar = Buffer.alloc(20);
    truncFvar.writeUInt16BE(16, 4);
    truncFvar.writeUInt16BE(2, 8);
    truncFvar.writeUInt16BE(20, 10);
    expect(await fontInfo(buffer(sfnt({ name: nameTable([win(1, "Safe")]), fvar: truncFvar })))).toEqual({ family: "Safe" });
  });
});
