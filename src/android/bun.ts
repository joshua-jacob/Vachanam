/** The few Bun features the app uses, made from Node's, so the very same engine runs inside the Android app. */
import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";

const bytes = (b: Buffer) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
class LocalFile {
  constructor(readonly path: string) {}
  get size() {
    try { return statSync(this.path).size; } catch { return 0; }
  }
  exists = async () => existsSync(this.path) && statSync(this.path).isFile();
  text = () => readFile(this.path, "utf8");
  json = async () => JSON.parse(await this.text());
  bytes = async () => bytes(await readFile(this.path));
  arrayBuffer = async () => (await this.bytes()).slice().buffer;
  stream = () => Readable.toWeb(createReadStream(this.path)) as unknown as ReadableStream<Uint8Array>;
  writer() {
    const w = createWriteStream(this.path);
    return {
      write: (c: string | Uint8Array) => (w.write(c) ? 0 : new Promise<number>((ok) => w.once("drain", () => ok(0)))),
      flush: () => 0,
      end: () => new Promise<void>((ok, no) => (w.once("error", no), w.end(ok))),
    };
  }
}
/** `new Response(Bun.file(x))` is understood by Bun only, so it is taught to Response here. */
const PlainResponse = globalThis.Response;
globalThis.Response = class extends PlainResponse {
  constructor(body?: any, init?: ResponseInit) {
    if (body instanceof LocalFile) {
      const headers = new Headers(init?.headers);
      headers.set("Content-Length", String(body.size));
      super(body.stream() as any, { ...init, headers });
    } else super(body, init);
  }
} as typeof Response;

async function write(to: string | LocalFile, data: unknown, o?: { mode?: number }) {
  const path = typeof to === "string" ? to : to.path;
  await mkdir(dirname(path), { recursive: true });
  if (data instanceof LocalFile) {
    await new Promise<void>((ok, no) => createReadStream(data.path).on("error", no).pipe(createWriteStream(path)).on("error", no).on("finish", ok));
    return statSync(path).size;
  }
  const d = data instanceof PlainResponse ? new Uint8Array(await data.arrayBuffer()) : data instanceof ArrayBuffer ? new Uint8Array(data) : (data as string | Uint8Array);
  await writeFile(path, d, { mode: o?.mode });
  return d.length;
}

function spawn(cmd: string[], o: any = {}) {
  const io = (v: any, i: number) => v ?? o.stdio?.[i];
  const body = io(o.stdin, 0);
  const given = body instanceof Uint8Array;
  const p = nodeSpawn(cmd[0]!, cmd.slice(1), { cwd: o.cwd, env: o.env ?? process.env, stdio: [given ? "pipe" : "ignore", io(o.stdout, 1) === "ignore" ? "ignore" : "pipe", io(o.stderr, 2) === "pipe" ? "pipe" : "ignore"] });
  if (given) p.stdin!.on("error", () => {}).end(body);
  const exited = new Promise<number>((ok) => {
    p.on("error", (e) => (console.error("spawn", cmd[0], e), ok(127)));
    p.on("close", (code, signal) => ok(code ?? (signal ? 137 : 1)));
  });
  return { stdout: p.stdout ? Readable.toWeb(p.stdout) : null, stderr: p.stderr ? Readable.toWeb(p.stderr) : null, exited, kill: () => void p.kill("SIGKILL"), unref: () => p.unref(), pid: p.pid };
}

function serve(o: { port?: number; hostname?: string; fetch: (r: Request, s: any) => Response | Promise<Response> }) {
  const ips = new WeakMap<Request, string>();
  const self = { port: o.port, requestIP: (r: Request) => ({ address: ips.get(r) }), stop: async (now?: boolean) => { if (now) http.closeAllConnections(); http.close(); } };
  const http = createServer({ requestTimeout: 0, headersTimeout: 15_000, keepAliveTimeout: 20_000 }, async (q: IncomingMessage, s: ServerResponse) => {
    const gone = new AbortController();
    s.on("close", () => gone.abort());
    try {
      const headers = new Headers();
      for (let i = 0; i < q.rawHeaders.length; i += 2) headers.append(q.rawHeaders[i]!, q.rawHeaders[i + 1]!);
      const has = q.method !== "GET" && q.method !== "HEAD";
      const r = new Request(`http://${q.headers.host ?? "local"}${q.url}`, { method: q.method, headers, signal: gone.signal, ...(has ? { body: Readable.toWeb(q) as any, duplex: "half" } : {}) } as RequestInit);
      ips.set(r, q.socket.remoteAddress ?? "");
      const a = await o.fetch(r, self);
      s.writeHead(a.status, Object.fromEntries(a.headers));
      if (!a.body) return void s.end();
      s.socket?.setNoDelay(true);
      s.flushHeaders();
      const from = a.body.getReader();
      gone.signal.addEventListener("abort", () => void from.cancel().catch(() => {}), { once: true });
      for (;;) {
        const { done, value } = await from.read();
        if (done || gone.signal.aborted) break;
        if (!s.write(value)) await new Promise<void>((ok) => (s.once("drain", ok), s.once("close", ok)));
      }
      s.end();
    } catch (e) {
      console.error("serve", e);
      if (!s.headersSent) s.writeHead(500);
      s.end();
    }
  });
  http.on("error", (e) => console.error("listen", e));
  http.listen(o.port ?? 0, o.hostname ?? "127.0.0.1");
  return self;
}

(globalThis as any).Bun = {
  file: (p: string) => new LocalFile(p),
  write, spawn, serve, gunzipSync,
  sleep: (ms: number) => new Promise((ok) => setTimeout(ok, ms)),
  CryptoHasher: class {
    private h;
    constructor(name: string) { this.h = createHash(name); }
    update(d: string | Uint8Array | ArrayBuffer) { this.h.update(d instanceof ArrayBuffer ? new Uint8Array(d) : d); return this; }
    digest(f: "hex") { return this.h.digest(f); }
  },
};
