// rakkan-mcp end to end: the bundled proxy in front of a small filesystem
// server, over stdio, as an MCP client talks to it.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import readline from "node:readline";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The wrapped server: read_text_file, write_file, search_files and list_allowed_directories over a folder.
const INNER = `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const root = process.argv[2];
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
const text = (t) => ({ content: [{ type: "text", text: t }] });
const call = (name, a) => {
  if (name === "read_text_file") return text(fs.readFileSync(a.path, "utf8"));
  if (name === "write_file") { fs.writeFileSync(a.path, a.content); return text("ok"); }
  if (name === "search_files") return text(walk(a.path).filter((p) => p.endsWith(".md")).join("\\n"));
  if (name === "list_allowed_directories") return text("Allowed directories:\\n" + root);
  return { ...text("unknown tool"), isError: true };
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  let result = {};
  if (m.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fs", version: "0" } };
  else if (m.method === "tools/list") result = { tools: ["read_text_file", "write_file", "search_files", "list_allowed_directories"].map((name) => ({ name, inputSchema: { type: "object" } })) };
  else if (m.method === "tools/call") result = call(m.params.name, m.params.arguments);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
});
`;

const NOTE = "TCP 三次握手是为了防止丢包。{>>@Claude 对吗<<}\n";

let dir: string;
let proxy: ChildProcessWithoutNullStreams;
let http: Server;
const pushes: string[] = [];
const waiting = new Map<number, (m: { result: { content: Array<{ text: string }>; isError?: boolean } }) => void>();
let seq = 0;

function rpc(method: string, params: Record<string, unknown>) {
  const id = ++seq;
  return new Promise<{ result: { content: Array<{ text: string }>; isError?: boolean; tools?: Array<{ name: string }>; instructions?: string } }>((resolve) => {
    waiting.set(id, resolve as never);
    proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
const call = async (name: string, args: Record<string, unknown>) => (await rpc("tools/call", { name, arguments: args })).result;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "rakkan-mcp-"));
  const vault = join(dir, "Vault");
  mkdirSync(join(vault, "private"), { recursive: true });
  writeFileSync(join(vault, "a.md"), NOTE);
  writeFileSync(join(vault, "private", "b.md"), "私人的。{>>@Claude 看<<}\n");
  writeFileSync(join(dir, "inner.mjs"), INNER);
  await build({ entryPoints: ["mcp/server.ts"], bundle: true, platform: "node", format: "esm", target: "node22", outfile: join(dir, "proxy.mjs"), logLevel: "silent" });
  http = createServer((req, res) => {
    pushes.push(req.url ?? "");
    res.end("ok");
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const port = (http.address() as { port: number }).port;
  proxy = spawn(
    process.execPath,
    [join(dir, "proxy.mjs"), "--deny-dir", "private", "--notify", `http://127.0.0.1:${port}/?t={title}&b={body}&u={url}`, "--vault-name", "Vault", "--", process.execPath, join(dir, "inner.mjs"), vault],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  readline.createInterface({ input: proxy.stdout }).on("line", (line) => {
    const m = JSON.parse(line);
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
  });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
}, 30_000);

afterAll(() => {
  proxy?.kill();
  http?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("rakkan-mcp threads and replies", () => {
  it("lists the tools and tells the agent about messages", async () => {
    const list = await rpc("tools/list", {});
    expect(list.result.tools!.map((t) => t.name)).toEqual(expect.arrayContaining(["rakkan_threads", "rakkan_reply"]));
  });

  it("lists the threads calling the agent, leaving out the denied folder", async () => {
    const res = await call("rakkan_threads", { name: "Claude" });
    const { threads } = JSON.parse(res.content[0].text) as { threads: Array<{ path: string; anchor: { text: string } }> };
    expect(threads.map((t) => t.anchor.text)).toEqual(["TCP 三次握手是为了防止丢包。"]);
    expect(threads[0].path.endsWith("a.md")).toBe(true);
    expect((await call("rakkan_threads", { name: "Claude", path: join(dir, "Vault", "private") })).isError).toBe(true);
  });

  it("refuses to reply in a denied note", async () => {
    const res = await call("rakkan_reply", { path: join(dir, "Vault", "private", "b.md"), id: "x", model: "claude-opus-5-5", name: "Claude", text: "好" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("private");
  });

  it("writes nothing and pushes nothing on a dry run, then replies with a suggestion and pushes the note's name", async () => {
    const path = join(dir, "Vault", "a.md");
    const { threads } = JSON.parse((await call("rakkan_threads", { name: "Claude" })).content[0].text) as { threads: Array<{ id: string }> };
    const args = { path, id: threads[0].id, model: "claude-opus-5-5", name: "Claude", text: "应该是同步序号", edits: [{ oldText: "防止丢包", newText: "同步序号" }] };
    const dry = await call("rakkan_reply", { ...args, dryRun: true });
    expect(dry.content[0].text).toContain("edit 1: suggestion");
    expect(readFileSync(path, "utf8")).toBe(NOTE);

    const res = await call("rakkan_reply", args);
    expect(res.isError).toBeFalsy();
    expect(readFileSync(path, "utf8")).toContain("{~~防止丢包~>&&同步序号&&[@claude-opus-5-5]~~}");
    expect(readFileSync(path, "utf8")).toContain("{>>Claude: 应该是同步序号<<}");
    for (let i = 0; i < 50 && !pushes.length; i++) await new Promise((r) => setTimeout(r, 20));
    expect(pushes).toHaveLength(1);
    const q = new URL(pushes[0], "http://x").searchParams;
    expect([q.get("t"), q.get("b"), q.get("u")]).toEqual(["Claude replied to a comment", "a", "obsidian://open?vault=Vault&file=a"]);
  });

  it("says which kind each failed edit is", async () => {
    const path = join(dir, "Vault", "a.md");
    writeFileSync(path, "第一行。\n第二行。{>>@Claude 改<<}\n");
    const { threads } = JSON.parse((await call("rakkan_threads", { name: "Claude" })).content[0].text) as { threads: Array<{ id: string }> };
    const res = await call("rakkan_reply", { path, id: threads[0].id, model: "claude-opus-5-5", name: "Claude", text: "好", edits: [{ oldText: "第一行。\n第二行", newText: "第一行。第二行" }] });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("edit 1: failed (multiline)");
  });
});
