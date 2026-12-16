import fs from "node:fs";
import path from "node:path";

export interface DenyRule {
  raw: string;
  segments: string[];
}

export interface DenyCheckerOptions {
  baseDirs?: string[];
  caseInsensitive?: boolean;
}

const PATH_KEYS = new Set([
  "path",
  "paths",
  "source",
  "destination",
  "src",
  "dest",
  "from",
  "to",
  "file",
  "files",
  "dir",
  "directory",
  "target",
  "filepath",
  "file_path",
  "sourcepath",
  "source_path",
  "destinationpath",
  "destination_path",
  "root",
  "basepath",
  "base_path",
  "cwd",
]);

const LISTING_TOOLS = new Set([
  "list_directory",
  "list_directory_with_sizes",
  "directory_tree",
  "search_files",
]);

/** Normalize separators and dot segments into clean path segments. */
export function normalizePathSegments(p: string): string[] {
  const posix = p.replace(/\\/g, "/");
  const normalized = path.posix.normalize(posix);
  return normalized.split("/").filter((seg) => seg.length > 0 && seg !== ".");
}

/** Parse `--deny-dir` values into normalized segment rules. */
export function normalizeDenyRules(rawRules: string[]): DenyRule[] {
  const rules: DenyRule[] = [];
  for (const raw of rawRules) {
    const segments = normalizePathSegments(raw).filter((seg) => seg !== "..");
    if (segments.length > 0) {
      rules.push({ raw, segments });
    }
  }
  return rules;
}

/** Check whether `ruleSegs` appears as a contiguous subsequence of `pathSegs`. */
export function hasContiguousSegments(pathSegs: string[], ruleSegs: string[], caseInsensitive: boolean): boolean {
  if (ruleSegs.length === 0 || ruleSegs.length > pathSegs.length) return false;
  for (let i = 0; i <= pathSegs.length - ruleSegs.length; i++) {
    let match = true;
    for (let j = 0; j < ruleSegs.length; j++) {
      const a = caseInsensitive ? pathSegs[i + j].toLowerCase() : pathSegs[i + j];
      const b = caseInsensitive ? ruleSegs[j].toLowerCase() : ruleSegs[j];
      if (a !== b) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

/** Discover candidate root directories from `cwd` and child server command arguments. */
export function resolveCandidateRoots(commandArgs: string[], cwd: string = process.cwd()): string[] {
  const seen = new Set<string>();
  const roots: string[] = [];

  const addDir = (dir: string) => {
    try {
      const resolved = path.resolve(cwd, dir);
      const stat = fs.statSync(resolved);
      if (!stat.isDirectory()) return;
      if (!seen.has(resolved)) {
        seen.add(resolved);
        roots.push(resolved);
      }
      const real = fs.realpathSync(resolved);
      if (!seen.has(real)) {
        seen.add(real);
        roots.push(real);
      }
    } catch {
      // Ignore arguments that are not existing directories.
    }
  };

  addDir(cwd);
  for (const arg of commandArgs) {
    if (!arg || arg.startsWith("-")) continue;
    addDir(arg);
  }
  return roots;
}

function joinRaw(base: string, rel: string): string {
  const b = base.endsWith(path.sep) || base.endsWith("/") ? base : base + path.sep;
  return b + rel;
}

const SEP_RE = path.sep === "\\" ? /[\\/]+/ : /\/+/;

/**
 * Resolve symlinks for `targetPath`, even when the final file or intermediate
 * subdirectories do not exist yet, or when encountering a dangling symlink.
 * Resolves symlinks left-to-right without lexically collapsing `..` beforehand.
 */
export function resolveRealPath(targetPath: string, maxHops = 40): string {
  const raw = path.isAbsolute(targetPath) ? targetPath : joinRaw(process.cwd(), targetPath);
  try {
    return fs.realpathSync(raw);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") throw err;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
  }

  // Resolve segments left-to-right so `symlink/..` resolves `symlink` before applying `..`.
  const parsed = path.parse(raw);
  let cur = parsed.root;
  try {
    cur = fs.realpathSync(cur);
  } catch {
    // Keep parsed root if realpath fails.
  }

  const stack = raw.slice(parsed.root.length).split(SEP_RE).reverse();
  let hops = maxHops;

  while (stack.length > 0) {
    const seg = stack.pop()!;
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      cur = path.dirname(cur);
      continue;
    }

    const next = path.join(cur, seg);
    let lstat: fs.Stats | null = null;
    try {
      lstat = fs.lstatSync(next);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        cur = next;
        continue;
      }
      throw err;
    }

    if (lstat.isSymbolicLink()) {
      if (hops <= 0) {
        const loopErr = new Error(`Too many symbolic links while resolving ${targetPath}`) as NodeJS.ErrnoException;
        loopErr.code = "ELOOP";
        throw loopErr;
      }
      hops--;
      const linkTarget = fs.readlinkSync(next);
      let rest: string;
      if (path.isAbsolute(linkTarget)) {
        const linkParsed = path.parse(linkTarget);
        cur = linkParsed.root;
        try {
          cur = fs.realpathSync(cur);
        } catch {
          // Keep parsed root if realpath fails.
        }
        rest = linkTarget.slice(linkParsed.root.length);
      } else {
        rest = linkTarget;
      }
      const targetSegs = rest.split(SEP_RE);
      for (let i = targetSegs.length - 1; i >= 0; i--) {
        stack.push(targetSegs[i]);
      }
      continue;
    }

    cur = next;
  }

  return cur;
}

export function isWithinBase(base: string, target: string, caseInsensitive: boolean): boolean {
  if (caseInsensitive) {
    const normBase = path.resolve(base).replace(/\\/g, "/").toLowerCase();
    const normTarget = path.resolve(target).replace(/\\/g, "/").toLowerCase();
    return normTarget === normBase || normTarget.startsWith(normBase.endsWith("/") ? normBase : normBase + "/");
  }
  const rel = path.relative(base, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function relativeToBase(base: string, target: string, caseInsensitive: boolean): string {
  if (caseInsensitive) {
    const normBase = path.resolve(base).replace(/\\/g, "/");
    const normTarget = path.resolve(target).replace(/\\/g, "/");
    const prefix = normBase.endsWith("/") ? normBase : normBase + "/";
    if (normTarget.toLowerCase() === normBase.toLowerCase()) return "";
    if (normTarget.toLowerCase().startsWith(prefix.toLowerCase())) {
      return normTarget.slice(prefix.length);
    }
  }
  return path.relative(base, target);
}

/**
 * Create a hardened path denial checker for `--deny-dir` rules.
 * Checks normalized raw segments as well as symlink-resolved targets against
 * both absolute paths and candidate server root directories.
 */
export function createDenyChecker(denyDirs: string[], options: DenyCheckerOptions = {}): (p: string) => string | null {
  const rules = normalizeDenyRules(denyDirs);
  if (rules.length === 0) return () => null;

  const caseInsensitive = options.caseInsensitive ?? true;
  const baseDirs = (options.baseDirs ?? [process.cwd()]).map((d) => {
    try {
      return fs.realpathSync(path.resolve(d));
    } catch {
      return path.resolve(d);
    }
  });

  const matchPath = (candidate: string): DenyRule | null => {
    const segs = normalizePathSegments(candidate);
    for (const rule of rules) {
      if (hasContiguousSegments(segs, rule.segments, caseInsensitive)) {
        return rule;
      }
    }
    return null;
  };

  const formatDeny = (rule: DenyRule) => `Access denied: path is in denied directory «${rule.raw}».`;

  return (inputPath: string): string | null => {
    try {
      if (typeof inputPath !== "string") {
        return "Access denied: path argument must be a string.";
      }

      // Check normalized raw path and symlink-resolved targets.
      if (path.isAbsolute(inputPath)) {
        const normAbs = path.resolve(inputPath);
        const resolved = resolveRealPath(inputPath);
        const lexicalResolved = resolveRealPath(normAbs);
        const resolvedCandidates = lexicalResolved === resolved ? [resolved] : [resolved, lexicalResolved];
        let checkedWithinBase = false;
        for (const base of baseDirs) {
          const rawInBase = isWithinBase(base, normAbs, caseInsensitive);
          if (rawInBase) {
            checkedWithinBase = true;
            const relHit = matchPath(relativeToBase(base, normAbs, caseInsensitive));
            if (relHit) return formatDeny(relHit);
          }
          for (const target of resolvedCandidates) {
            const realInBase = isWithinBase(base, target, caseInsensitive);
            if (realInBase) {
              checkedWithinBase = true;
              const relHit = matchPath(relativeToBase(base, target, caseInsensitive));
              if (relHit) return formatDeny(relHit);
            } else if (rawInBase) {
              // Symlink inside base escaped outside base: inspect full resolved path.
              const escapedHit = matchPath(target);
              if (escapedHit) return formatDeny(escapedHit);
            }
          }
        }
        if (!checkedWithinBase) {
          const directHit = matchPath(inputPath);
          if (directHit) return formatDeny(directHit);
          for (const target of resolvedCandidates) {
            const absHit = matchPath(target);
            if (absHit) return formatDeny(absHit);
          }
        }
      } else {
        // 1. Check the normalized raw relative path directly (catches non-existent paths, dot segments, backslashes).
        const directHit = matchPath(inputPath);
        if (directHit) return formatDeny(directHit);

        // 2. Resolve symlinks against candidate roots (both uncollapsed and lexically collapsed).
        for (const base of baseDirs) {
          const rawResolved = resolveRealPath(joinRaw(base, inputPath));
          const lexicalResolved = resolveRealPath(path.resolve(base, inputPath));
          const candidates = lexicalResolved === rawResolved ? [rawResolved] : [rawResolved, lexicalResolved];
          for (const resolved of candidates) {
            if (isWithinBase(base, resolved, caseInsensitive)) {
              const rel = relativeToBase(base, resolved, caseInsensitive);
              const relHit = matchPath(rel);
              if (relHit) return formatDeny(relHit);
            } else {
              // Symlink escaped the root directory: inspect full resolved path.
              const escapedHit = matchPath(resolved);
              if (escapedHit) return formatDeny(escapedHit);
            }
          }
        }
      }

      return null;
    } catch (err) {
      // Fail closed if path resolution throws (e.g. symlink loop or permission error).
      const msg = err instanceof Error ? err.message : String(err);
      return `Access denied: failed to validate path (${msg}).`;
    }
  };
}

/**
 * Recursively extract all path-like arguments from a tool call's `arguments` object.
 * Throws if a path-like argument has a non-string primitive value so callers fail closed.
 */
export function extractPaths(args: unknown): string[] {
  if (args === undefined || args === null) return [];
  if (typeof args !== "object" || Array.isArray(args)) {
    throw new Error("Tool arguments must be an object.");
  }

  const out: string[] = [];
  const seen = new Set<unknown>();

  const collectPathValue = (key: string, val: unknown) => {
    if (val === undefined) return;
    if (typeof val === "string") {
      out.push(val);
      return;
    }
    if (Array.isArray(val)) {
      if (seen.has(val)) return;
      seen.add(val);
      for (const item of val) {
        if (typeof item === "string") {
          out.push(item);
        } else if (Array.isArray(item)) {
          collectPathValue(key, item);
        } else if (item && typeof item === "object") {
          visitObject(item as Record<string, unknown>);
        } else {
          throw new Error(`Invalid path entry in "${key}": expected string.`);
        }
      }
      return;
    }
    if (val && typeof val === "object") {
      visitObject(val as Record<string, unknown>);
      return;
    }
    throw new Error(`Invalid path argument "${key}": expected string.`);
  };

  const visitObject = (obj: Record<string, unknown>) => {
    if (seen.has(obj)) return;
    seen.add(obj);
    for (const [k, v] of Object.entries(obj)) {
      if (PATH_KEYS.has(k.toLowerCase())) {
        collectPathValue(k, v);
      } else if (Array.isArray(v)) {
        for (const item of v) {
          if (item && typeof item === "object" && !Array.isArray(item)) {
            visitObject(item as Record<string, unknown>);
          }
        }
      } else if (v && typeof v === "object") {
        visitObject(v as Record<string, unknown>);
      }
    }
  };

  visitObject(args as Record<string, unknown>);
  return out;
}

export function isListingTool(name: string): boolean {
  return LISTING_TOOLS.has(name);
}

export type MutatingToolKind = "write" | "edit" | "move" | "delete" | null;

export function classifyMutatingTool(name: string): MutatingToolKind {
  const lower = name.toLowerCase();
  if (lower === "write_file") return "write";
  if (lower === "edit_file") return "edit";
  if (lower === "move_file" || lower === "rename_file") return "move";
  if (/^(delete|remove|unlink|rm|rmdir|truncate)(_|$)/.test(lower)) return "delete";
  return null;
}

export function isMarkdownPath(p: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(p.trim());
}

/**
 * Check whether `inputPath` or any of its symlink-resolved targets (against `baseDirs`)
 * points to a Markdown note.
 */
export function isMarkdownTarget(inputPath: string, baseDirs: string[] = [process.cwd()]): boolean {
  if (isMarkdownPath(inputPath)) return true;
  if (path.isAbsolute(inputPath)) {
    if (isMarkdownPath(resolveRealPath(inputPath))) return true;
    if (isMarkdownPath(resolveRealPath(path.resolve(inputPath)))) return true;
    return false;
  }
  const roots = baseDirs.length > 0 ? baseDirs : [process.cwd()];
  for (const base of roots) {
    if (isMarkdownPath(resolveRealPath(joinRaw(base, inputPath)))) return true;
    if (isMarkdownPath(resolveRealPath(path.resolve(base, inputPath)))) return true;
  }
  return false;
}

export function isNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\bENOENT\b|no such file|not found|does not exist/i.test(msg);
}

function joinListingEntry(basePath: string, entry: string): string {
  if (!basePath || basePath === "." || path.isAbsolute(entry)) return entry;
  return path.posix.join(basePath.replace(/\\/g, "/"), entry.replace(/\\/g, "/"));
}

function filterListDirectoryText(text: string, basePath: string, checkDenied: (p: string) => string | null): string {
  const lines = text.split("\n");
  const kept = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) return true;
    // Handle `@modelcontextprotocol/server-filesystem` formats:
    // "[DIR] private", "[FILE] note.md", "[FILE] note.md    1.2 KB"
    let entry = trimmed.replace(/^\[(DIR|FILE|SYMLINK)\]\s+/i, "");
    // Strip trailing size column from list_directory_with_sizes (2+ spaces followed by size)
    entry = entry.replace(/\s{2,}\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|TB)?$/i, "").trim();
    if (!entry) return true;
    const candidate = joinListingEntry(basePath, entry);
    return !checkDenied(candidate) && !checkDenied(entry);
  });
  return kept.join("\n");
}

function filterSearchFilesText(text: string, basePath: string, checkDenied: (p: string) => string | null): string {
  const lines = text.split("\n");
  const kept = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) return true;
    const candidate = joinListingEntry(basePath, trimmed);
    return !checkDenied(trimmed) && !checkDenied(candidate);
  });
  return kept.join("\n");
}

interface TreeNode {
  name?: string;
  children?: TreeNode[];
  [key: string]: unknown;
}

function pruneTreeNodes(nodes: TreeNode[], prefix: string, checkDenied: (p: string) => string | null): TreeNode[] {
  const out: TreeNode[] = [];
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const name = typeof node.name === "string" ? node.name : "";
    const full = name ? joinListingEntry(prefix, name) : prefix;
    if (name && (checkDenied(full) || checkDenied(name))) {
      continue;
    }
    if (Array.isArray(node.children)) {
      out.push({ ...node, children: pruneTreeNodes(node.children, full, checkDenied) });
    } else {
      out.push(node);
    }
  }
  return out;
}

function filterDirectoryTreeText(text: string, basePath: string, checkDenied: (p: string) => string | null): string {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) {
      return JSON.stringify(pruneTreeNodes(parsed as TreeNode[], basePath, checkDenied), null, 2);
    }
    if (parsed && typeof parsed === "object") {
      const pruned = pruneTreeNodes([parsed as TreeNode], basePath, checkDenied);
      return JSON.stringify(pruned[0] ?? {}, null, 2);
    }
  } catch {
    // Fallback to line-based filtering if the server returns plain text instead of JSON.
  }
  return filterListDirectoryText(text, basePath, checkDenied);
}

/**
 * Filter denied entries out of `list_directory`, `list_directory_with_sizes`,
 * `directory_tree`, and `search_files` tool responses.
 */
export function filterDeniedListing(
  toolName: string,
  basePath: string,
  result: Record<string, unknown>,
  checkDenied: (p: string) => string | null,
): Record<string, unknown> {
  if (result.isError === true) return result;
  const filterText = (text: string): string => {
    if (toolName === "directory_tree") return filterDirectoryTreeText(text, basePath, checkDenied);
    if (toolName === "search_files") return filterSearchFilesText(text, basePath, checkDenied);
    return filterListDirectoryText(text, basePath, checkDenied);
  };

  const next: Record<string, unknown> = { ...result };
  if (Array.isArray(result.content)) {
    next.content = result.content.map((item) => {
      if (item && typeof item === "object" && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string") {
        return { ...(item as Record<string, unknown>), text: filterText((item as { text: string }).text) };
      }
      return item;
    });
  }
  if (result.structuredContent && typeof result.structuredContent === "object") {
    const sc = result.structuredContent as Record<string, unknown>;
    if (typeof sc.content === "string") {
      next.structuredContent = { ...sc, content: filterText(sc.content) };
    }
  }
  return next;
}
