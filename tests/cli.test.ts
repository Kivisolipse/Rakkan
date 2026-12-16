import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadVault } from "../cli/rakkan";

const CLI_BUNDLE = resolve(import.meta.dirname, "../skills/rakkan/scripts/rakkan.mjs");
const EXTRA = [{ prefix: "house-", family: "house" }];

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rakkan-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeVault(
  base: string,
  options: {
    name?: string;
    settings?: unknown;
    files?: Record<string, string>;
  } = {},
): string {
  const vault = join(base, options.name ?? "vault");
  mkdirSync(join(vault, ".obsidian/plugins/rakkan"), { recursive: true });
  if (options.settings !== undefined) {
    writeFileSync(join(vault, ".obsidian/plugins/rakkan/data.json"), JSON.stringify(options.settings));
  }
  for (const [rel, content] of Object.entries(options.files ?? {})) {
    const target = join(vault, rel);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  }
  return vault;
}

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_BUNDLE, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadVault bookPath confinement", () => {
  it("loads the default AUTHORS.md and valid nested in-vault bookPath", () => {
    const base = makeTempDir();
    const defaultVault = makeVault(base, {
      name: "default-vault",
      files: { "AUTHORS.md": "- @ada: Ada · human\n" },
    });
    expect(Object.keys(loadVault(defaultVault).authors)).toEqual(["ada"]);

    const nestedVault = makeVault(base, {
      name: "nested-vault",
      settings: { bookPath: "meta/AUTHORS.md", extraPrefixes: EXTRA },
      files: { "meta/AUTHORS.md": "- @grace: Grace · human\n" },
    });
    const loaded = loadVault(nestedVault);
    expect(Object.keys(loaded.authors)).toEqual(["grace"]);
    expect(loaded.extra).toEqual(EXTRA);
  });

  it("allows vaults accessed via a symlink and in-vault symlinks to in-vault files", () => {
    const base = makeTempDir();
    const realVault = makeVault(base, {
      name: "real-vault",
      settings: { bookPath: "book-link.md" },
      files: { "meta/real-authors.md": "- @linus: Linus · human\n" },
    });
    symlinkSync(join(realVault, "meta/real-authors.md"), join(realVault, "book-link.md"));

    const vaultLink = join(base, "vault-link");
    symlinkSync(realVault, vaultLink);

    expect(Object.keys(loadVault(vaultLink).authors)).toEqual(["linus"]);
  });

  it("rejects relative path traversal and sibling-prefix escapes while preserving extraPrefixes", () => {
    const base = makeTempDir();
    writeFileSync(join(base, "outside-canary.md"), "- @canary-author: Canary · AI\n");
    mkdirSync(join(base, "vault-sibling"), { recursive: true });
    writeFileSync(join(base, "vault-sibling/canary.md"), "- @sibling-author: Sibling · AI\n");

    const traversalVault = makeVault(base, {
      name: "vault",
      settings: { bookPath: "../outside-canary.md", extraPrefixes: EXTRA },
    });
    expect(loadVault(traversalVault)).toEqual({ authors: {}, extra: EXTRA });

    const nestedTraversalVault = makeVault(base, {
      name: "vault-nested",
      settings: { bookPath: "sub/../../outside-canary.md", extraPrefixes: EXTRA },
    });
    expect(loadVault(nestedTraversalVault)).toEqual({ authors: {}, extra: EXTRA });

    const siblingVault = makeVault(base, {
      name: "vault-2",
      settings: { bookPath: "../vault-sibling/canary.md", extraPrefixes: EXTRA },
    });
    expect(loadVault(siblingVault)).toEqual({ authors: {}, extra: EXTRA });
  });

  it("rejects absolute bookPath values", () => {
    const base = makeTempDir();
    const outsideBook = join(base, "outside-canary.md");
    writeFileSync(outsideBook, "- @canary-author: Canary · AI\n");

    const vault = makeVault(base, {
      settings: { bookPath: outsideBook, extraPrefixes: EXTRA },
    });
    expect(loadVault(vault)).toEqual({ authors: {}, extra: EXTRA });
  });

  it("rejects symlink escapes pointing outside the vault", () => {
    const base = makeTempDir();
    const outsideBook = join(base, "outside-canary.md");
    writeFileSync(outsideBook, "- @canary-author: Canary · AI\n");

    const fileLinkVault = makeVault(base, {
      name: "file-link-vault",
      settings: { bookPath: "escape.md", extraPrefixes: EXTRA },
    });
    symlinkSync(outsideBook, join(fileLinkVault, "escape.md"));
    expect(loadVault(fileLinkVault)).toEqual({ authors: {}, extra: EXTRA });

    const dirLinkVault = makeVault(base, {
      name: "dir-link-vault",
      settings: { bookPath: "escape-dir/outside-canary.md", extraPrefixes: EXTRA },
    });
    symlinkSync(base, join(dirLinkVault, "escape-dir"));
    expect(loadVault(dirLinkVault)).toEqual({ authors: {}, extra: EXTRA });
  });

  it("falls back to AUTHORS.md when bookPath is not a non-empty string", () => {
    const base = makeTempDir();
    for (const [idx, badValue] of [null, 123, true, "", "   ", ["../outside.md"], { path: "x" }].entries()) {
      const vault = makeVault(base, {
        name: `bad-${idx}`,
        settings: { bookPath: badValue, extraPrefixes: EXTRA },
        files: { "AUTHORS.md": "- @fallback: Fallback · human\n" },
      });
      const loaded = loadVault(vault);
      expect(Object.keys(loaded.authors)).toEqual(["fallback"]);
      expect(loaded.extra).toEqual(EXTRA);
    }
  });

  it("rejects non-regular files such as directories and vault root", () => {
    const base = makeTempDir();
    const dirVault = makeVault(base, {
      name: "dir-vault",
      settings: { bookPath: "subdir", extraPrefixes: EXTRA },
    });
    mkdirSync(join(dirVault, "subdir"), { recursive: true });
    expect(loadVault(dirVault)).toEqual({ authors: {}, extra: EXTRA });

    const rootVault = makeVault(base, {
      name: "root-vault",
      settings: { bookPath: ".", extraPrefixes: EXTRA },
    });
    expect(loadVault(rootVault)).toEqual({ authors: {}, extra: EXTRA });
  });
});

describe("bundled rakkan CLI lint", () => {
  it("refuses to read an outside bookPath via traversal and reports unknown-key", () => {
    const base = makeTempDir();
    writeFileSync(join(base, "outside-canary.md"), "- @canary-author: Canary · AI\n");
    const vault = makeVault(base, {
      settings: { bookPath: "../outside-canary.md" },
      files: { "note.md": "&&hello&&[@canary-author]\n" },
    });

    const result = runCli(["lint", join(vault, "note.md")]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("unknown-key");
  });

  it("still reads a valid in-vault bookPath and explicit --book outside the vault", () => {
    const base = makeTempDir();
    const externalBook = join(base, "external-book.md");
    writeFileSync(externalBook, "- @ext-author: External · AI\n");

    const vault = makeVault(base, {
      settings: { bookPath: "meta/AUTHORS.md" },
      files: {
        "meta/AUTHORS.md": "- @in-vault: In Vault · AI\n",
        "in-vault.md": "&&hello&&[@in-vault]\n",
        "external.md": "&&hello&&[@ext-author]\n",
      },
    });

    const inVaultRun = runCli(["lint", join(vault, "in-vault.md")]);
    expect(inVaultRun.status).toBe(0);
    expect(inVaultRun.stdout).toContain("No problems in 1 note.");

    const explicitBookRun = runCli(["lint", join(vault, "external.md"), "--book", externalBook]);
    expect(explicitBookRun.status).toBe(0);
    expect(explicitBookRun.stdout).toContain("No problems in 1 note.");
  });
});
