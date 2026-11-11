// The push rakkan-mcp sends after a reply (--notify): GET requests to URL
// templates the user gives, so no service is built in. Kept apart from the
// server so it can be tested without a filesystem server behind it.

export interface NotifyOptions {
  /** URL templates with {title}, {body} and {url}, each filled in URL-encoded. */
  templates: string[];
  /** `full` adds the start of the reply to the body; by default the body is the file name only. */
  body?: "name" | "full";
  /** The Obsidian vault's name, for an obsidian:// link in {url}. Without it {url} is empty. */
  vaultName?: string;
  /** The wrapped server's allowed directories: the note's path in the vault is taken from the one holding it. */
  roots?: string[];
}

const FULL_CHARS = 100;

/** The note's name: its last path segment without `.md`. */
export function noteName(path: string): string {
  const last = path.split(/[\\/]+/).filter(Boolean).pop() ?? path;
  return last.replace(/\.md$/i, "");
}

const segments = (p: string) => p.split(/[\\/]+/).filter(Boolean);
/** A drive letter compares without case (`D:` and `d:`). */
const same = (a: string, b: string) => a === b || (/^[A-Za-z]:$/.test(a) && a.toLowerCase() === b.toLowerCase());

/**
 * The note's path in the vault, without `.md`: relative to the allowed directory that holds it (the
 * deepest, when several do). A relative path, or one in none of them, is taken as it is.
 */
export function vaultPath(path: string, roots: string[] = []): string {
  const parts = segments(path);
  let best = 0;
  for (const root of roots) {
    const rs = segments(root);
    if (rs.length > best && rs.length < parts.length && rs.every((x, i) => same(x, parts[i]))) best = rs.length;
  }
  return parts.slice(best).join("/").replace(/\.md$/i, "");
}

/** The URLs to GET after `who` replied in `path` with `reply`. */
export function notifyUrls(o: NotifyOptions, who: string, path: string, reply: string): string[] {
  const name = noteName(path);
  const start = Array.from(reply.trim());
  const excerpt = start.length > FULL_CHARS ? start.slice(0, FULL_CHARS - 1).join("") + "…" : start.join("");
  const vars: Record<string, string> = {
    title: `${who} replied to a comment`,
    body: o.body === "full" ? `${name}: ${excerpt}` : name,
    url: o.vaultName ? `obsidian://open?vault=${encodeURIComponent(o.vaultName)}&file=${encodeURIComponent(vaultPath(path, o.roots))}` : "",
  };
  return o.templates.map((tpl) => tpl.replace(/\{(title|body|url)\}/g, (_, k: string) => encodeURIComponent(vars[k])));
}
