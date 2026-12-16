import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  classifyMutatingTool,
  createDenyChecker,
  extractPaths,
  filterDeniedListing,
  hasContiguousSegments,
  isMarkdownPath,
  isMarkdownTarget,
  isWithinBase,
  normalizeDenyRules,
  normalizePathSegments,
  resolveCandidateRoots,
  resolveRealPath,
} from "../mcp/policy";

describe("mcp/policy path normalization and matching", () => {
  it("normalizes separators and dot segments", () => {
    expect(normalizePathSegments("private\\diary\\canary.md")).toEqual(["private", "diary", "canary.md"]);
    expect(normalizePathSegments("./foo/../private/./diary/canary.md")).toEqual(["private", "diary", "canary.md"]);
    expect(normalizePathSegments("/vault/private//diary/")).toEqual(["vault", "private", "diary"]);
  });

  it("matches single and multi-segment deny rules contiguously", () => {
    const rules = normalizeDenyRules(["private/diary/", "secrets"]);
    expect(rules.map((r) => r.segments)).toEqual([["private", "diary"], ["secrets"]]);

    expect(hasContiguousSegments(["vault", "private", "diary", "note.md"], ["private", "diary"], true)).toBe(true);
    expect(hasContiguousSegments(["private", "other", "diary", "note.md"], ["private", "diary"], true)).toBe(false);
    expect(hasContiguousSegments(["private-notes", "diary"], ["private", "diary"], true)).toBe(false);
  });

  it("supports case-insensitive and case-sensitive matching", () => {
    expect(hasContiguousSegments(["Private", "Diary", "note.md"], ["private", "diary"], true)).toBe(true);
    expect(hasContiguousSegments(["Private", "Diary", "note.md"], ["private", "diary"], false)).toBe(false);
  });
});

describe("mcp/policy createDenyChecker with symlinks and roots", () => {
  let tmpDir: string;
  let vaultDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rakkan-policy-"));
    vaultDir = path.join(tmpDir, "vault");
    fs.mkdirSync(path.join(vaultDir, "private", "diary"), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, "public"), { recursive: true });
    fs.writeFileSync(path.join(vaultDir, "private", "canary.md"), "secret");
    fs.writeFileSync(path.join(vaultDir, "private", "diary", "entry.md"), "diary secret");
    fs.writeFileSync(path.join(vaultDir, "public", "note.md"), "hello");
    fs.symlinkSync(path.join(vaultDir, "private", "canary.md"), path.join(vaultDir, "link-to-private.md"));
    fs.symlinkSync(path.join(vaultDir, "private"), path.join(vaultDir, "link-dir"));
    fs.symlinkSync(path.join(vaultDir, "private", "does-not-exist.md"), path.join(vaultDir, "dangling-link.md"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("blocks direct paths, traversal, backslashes, and case variations", () => {
    const check = createDenyChecker(["private"], { baseDirs: [vaultDir] });
    expect(check("private/canary.md")).toBeTruthy();
    expect(check("Private/canary.md")).toBeTruthy();
    expect(check("public/../private/canary.md")).toBeTruthy();
    expect(check("private\\canary.md")).toBeTruthy();
    expect(check("public/note.md")).toBeNull();
    expect(check("private-notes/note.md")).toBeNull();
  });

  it("blocks multi-segment deny rules without blocking sibling subdirectories", () => {
    const check = createDenyChecker(["private/diary"], { baseDirs: [vaultDir] });
    expect(check("private/diary/entry.md")).toBeTruthy();
    expect(check("PRIVATE/DIARY/entry.md")).toBeTruthy();
    expect(check("public/../private/diary/entry.md")).toBeTruthy();
    expect(check("private/canary.md")).toBeNull();
  });

  it("blocks symlinks pointing into denied files and directories", () => {
    const check = createDenyChecker(["private"], { baseDirs: [vaultDir] });
    expect(check("link-to-private.md")).toBeTruthy();
    expect(check(path.join(vaultDir, "link-to-private.md"))).toBeTruthy();
    expect(check("link-dir/new-file.md")).toBeTruthy();
    expect(check("link-dir/sub/deep.md")).toBeTruthy();
    expect(check("dangling-link.md")).toBeTruthy();
  });

  it("does not false-positive when a parent of the vault root matches a deny rule", () => {
    const parentNamedPrivate = path.join(tmpDir, "private", "my-vault");
    fs.mkdirSync(path.join(parentNamedPrivate, "notes"), { recursive: true });
    fs.writeFileSync(path.join(parentNamedPrivate, "notes", "ok.md"), "ok");

    const check = createDenyChecker(["private"], { baseDirs: [parentNamedPrivate] });
    expect(check("notes/ok.md")).toBeNull();
    expect(check(path.join(parentNamedPrivate, "notes", "ok.md"))).toBeNull();
    expect(check("private/secret.md")).toBeTruthy();
  });

  it("discovers directory roots from child server commandArgs", () => {
    const roots = resolveCandidateRoots(["mock-fs-mcp.mjs", "--flag", vaultDir], tmpDir);
    expect(roots).toContain(fs.realpathSync(vaultDir));
  });

  it("blocks symlink + .. traversal bypasses for existing and non-existent tails", () => {
    const subDir = path.join(vaultDir, "private", "diary", "sub");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(vaultDir, "private", "diary", "canary.md"), "diary canary");
    fs.symlinkSync(subDir, path.join(vaultDir, "link-sub"));

    const check = createDenyChecker(["private/diary"], { baseDirs: [vaultDir] });
    expect(check(`${vaultDir}/link-sub/../canary.md`)).toBeTruthy();
    expect(check("link-sub/../canary.md")).toBeTruthy();
    expect(check(`${vaultDir}/link-sub/../new-file.md`)).toBeTruthy();
    expect(check("link-sub/../new-file.md")).toBeTruthy();
  });

  it("detects extensionless symlinks pointing to Markdown notes via isMarkdownTarget", () => {
    fs.symlinkSync(path.join(vaultDir, "public", "note.md"), path.join(vaultDir, "alias"));
    fs.symlinkSync(path.join(vaultDir, "public", "note.md"), path.join(vaultDir, "alias-abs"));
    fs.writeFileSync(path.join(vaultDir, "plain.txt"), "hello");
    fs.symlinkSync(path.join(vaultDir, "plain.txt"), path.join(vaultDir, "txt-alias"));

    expect(isMarkdownTarget("alias", [vaultDir])).toBe(true);
    expect(isMarkdownTarget(path.join(vaultDir, "alias-abs"), [vaultDir])).toBe(true);
    expect(isMarkdownTarget("txt-alias", [vaultDir])).toBe(false);
  });

  it("handles ..draft.md and case-insensitive matching in isWithinBase", () => {
    expect(isWithinBase("/vault", "/vault/..draft.md", false)).toBe(true);
    expect(isWithinBase("/vault", "/vault/..draft.md", true)).toBe(true);
    expect(isWithinBase("/vault", "/vault/..", false)).toBe(false);
    expect(isWithinBase("/vault", "/vault/..", true)).toBe(false);
    expect(isWithinBase("/vault", "/vault-other/note.md", false)).toBe(false);
    expect(isWithinBase("/vault", "/vault-other/note.md", true)).toBe(false);
    expect(isWithinBase("/Vault", "/vault/note.md", true)).toBe(true);
    expect(isWithinBase("/Vault", "/vault/note.md", false)).toBe(false);
  });

  it("fails closed on symlink loops", () => {
    const loopA = path.join(vaultDir, "loop-a.md");
    const loopB = path.join(vaultDir, "loop-b.md");
    fs.symlinkSync(loopB, loopA);
    fs.symlinkSync(loopA, loopB);

    expect(() => resolveRealPath(loopA)).toThrow();
    const check = createDenyChecker(["private"], { baseDirs: [vaultDir] });
    expect(check("loop-a.md")).toBeTruthy();
  });
});

describe("mcp/policy extractPaths", () => {
  it("extracts path, paths, source, destination, and nested path fields", () => {
    expect(extractPaths({ path: "a.md" })).toEqual(["a.md"]);
    expect(extractPaths({ paths: ["a.md", "b.md"] })).toEqual(["a.md", "b.md"]);
    expect(extractPaths({ source: "a.md", destination: "b.md" })).toEqual(["a.md", "b.md"]);
    expect(extractPaths({ files: [{ path: "nested/a.md" }], target: { dest: "nested/b.md" } })).toEqual([
      "nested/a.md",
      "nested/b.md",
    ]);
  });

  it("throws on malformed path arguments so callers fail closed", () => {
    expect(() => extractPaths({ path: 123 })).toThrow();
    expect(() => extractPaths({ paths: ["ok.md", null] })).toThrow();
    expect(() => extractPaths("not-an-object")).toThrow();
  });
});

describe("mcp/policy listing filters and tool classification", () => {
  it("filters denied entries from list_directory, directory_tree, and search_files", () => {
    const check = createDenyChecker(["private"]);

    const listRes = filterDeniedListing(
      "list_directory",
      ".",
      { content: [{ type: "text", text: "[DIR] private\n[FILE] note.md\n[FILE] other.md" }] },
      check,
    );
    expect((listRes.content as Array<{ text: string }>)[0].text).toBe("[FILE] note.md\n[FILE] other.md");

    const treeRes = filterDeniedListing(
      "directory_tree",
      ".",
      {
        content: [
          {
            type: "text",
            text: JSON.stringify([
              { name: "private", type: "directory", children: [{ name: "canary.md", type: "file" }] },
              { name: "note.md", type: "file" },
            ]),
          },
        ],
      },
      check,
    );
    const parsedTree = JSON.parse((treeRes.content as Array<{ text: string }>)[0].text) as Array<{ name: string }>;
    expect(parsedTree).toEqual([{ name: "note.md", type: "file" }]);

    const searchRes = filterDeniedListing(
      "search_files",
      ".",
      { content: [{ type: "text", text: "private/canary.md\npublic/note.md" }] },
      check,
    );
    expect((searchRes.content as Array<{ text: string }>)[0].text).toBe("public/note.md");
  });

  it("classifies mutating tools and Markdown paths", () => {
    expect(classifyMutatingTool("write_file")).toBe("write");
    expect(classifyMutatingTool("edit_file")).toBe("edit");
    expect(classifyMutatingTool("move_file")).toBe("move");
    expect(classifyMutatingTool("delete_file")).toBe("delete");
    expect(classifyMutatingTool("read_text_file")).toBeNull();

    expect(isMarkdownPath("note.md")).toBe(true);
    expect(isMarkdownPath("NOTE.MARKDOWN")).toBe(true);
    expect(isMarkdownPath("config.json")).toBe(false);
  });
});
