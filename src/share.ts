import { randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { rename } from "node:fs/promises";
import { connect as dial } from "node:net";
import { networkInterfaces } from "node:os";
import { PlainError } from "./gemini";

/**
 * Showing one device's screen on another, over the Wi-Fi they share or a hotspot. Every device runs this same
 * code: one is set to "share", another to "mirror", and each looks for the other. Either may make the call, because
 * a Windows laptop often refuses incoming calls until somebody answers a firewall question.
 *
 * A picture travels as messages: length (4 bytes), flags (1 byte; 1 = whole picture), H.264.
 */
export const SHARE_PORT = 47812;
export type Mode = "share" | "mirror" | null;
type Hello = { app: string; id: string; name: string; kind: string; mode: Mode; camera?: boolean; port?: number };
/** What a phone used as a camera says about itself, and what it can be told. */
export type Camera = { recording: boolean; saving?: boolean; seconds: number; mics: { id: number; name: string }[]; mic: number; front: boolean; zoom: number; maxZoom: number; light: boolean; hasLight: boolean; turn: number; level: number; saved?: string; problem?: string };
export type Command = { do: "record" | "stop" | "flip" | "zoom" | "light" | "mic"; value?: number };
type Found = Hello & { host: string; at: number; old?: boolean };
/** `mine` is the secret I show them; `theirs` is the secret they show me. */
type Peer = { name: string; kind: string; mine?: string; theirs?: string; paired: number; seen: number };
type Send = { push: (m: Uint8Array, key: boolean) => void; end: () => void };

/** Cuts a stream back into messages, and hands each to everybody watching. */
export class Feed {
  private out = new Set<Send>();
  private buf = new Uint8Array(0);
  /** Everything since the last whole picture, so somebody who looks a moment late sees it at once. */
  private recent: Uint8Array[] = [];
  private size = 0;
  constructor(private needKey: () => void) {}
  get watching() {
    return this.out.size;
  }
  write(part: Uint8Array) {
    const all = new Uint8Array(this.buf.length + part.length);
    all.set(this.buf);
    all.set(part, this.buf.length);
    let p = 0;
    while (all.length - p >= 5) {
      const n = new DataView(all.buffer, all.byteOffset + p).getUint32(0);
      if (n < 1 || n > 2e7) throw new Error("Not a picture stream");
      if (all.length - p < 4 + n) break;
      const m = all.slice(p, p + 4 + n);
      p += 4 + n;
      if (n === 1) continue;
      const key = (m[4]! & 1) === 1;
      if (key) (this.recent = []), (this.size = 0);
      if (key || this.recent.length) {
        this.recent.push(m);
        this.size += m.length;
        if (this.size > 12e6) this.recent = [];
      }
      for (const s of this.out) s.push(m, key);
    }
    this.buf = all.slice(p);
  }
  /** A slow watcher misses pictures and starts again at the next whole one, rather than falling further behind. */
  watch(signal?: AbortSignal, ended?: () => void): ReadableStream<Uint8Array> {
    let queue = [...this.recent], waiting = !queue.length, over = false;
    let wake: (() => void) | null = null;
    const send: Send = {
      push: (m, key) => {
        if (waiting && !key) return;
        waiting = false;
        if (queue.length > 60) {
          queue = [];
          waiting = true;
          this.needKey();
          return;
        }
        queue.push(m);
        wake?.();
      },
      end: () => {
        over = true;
        wake?.();
      },
    };
    this.out.add(send);
    const stop = () => {
      if (!this.out.delete(send)) return;
      send.end();
      ended?.();
    };
    signal?.addEventListener("abort", stop, { once: true });
    setTimeout(() => this.needKey(), 0);
    return new ReadableStream<Uint8Array>({
      async pull(c) {
        // An empty message once a second keeps the line open, and shows when the other side has gone.
        if (!queue.length && !over) await new Promise<void>((ok) => ((wake = ok), setTimeout(ok, 1000)));
        wake = null;
        if (over) return void c.close();
        if (!queue.length) return c.enqueue(new Uint8Array([0, 0, 0, 1, 0]));
        const all = Buffer.concat(queue);
        queue = [];
        c.enqueue(new Uint8Array(all));
      },
      cancel: stop,
    });
  }
  end() {
    for (const s of [...this.out]) s.end();
    this.out.clear();
    this.buf = new Uint8Array(0);
    this.recent = [];
  }
}

const same = (a: string, b?: string) => !!b && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const clean = (s: unknown) => String(s ?? "").replace(/[\x00-\x1f]/g, "").slice(0, 60);

export function makeSharing(o: { file: string; name: string; kind: "laptop" | "android"; port?: number; fixed?: string[]; onMode?: (m: Mode, camera: boolean) => void; needKey?: () => void; control?: (c: Command) => void }) {
  const port = o.port ?? SHARE_PORT;
  let me = "";
  let peers: Record<string, Peer> = {};
  let hosts: string[] = [];
  let mode: Mode = null;
  let code = "", wrong = 0;
  let wanted = 0, looking = false, keyWanted = true;
  let problem = "";
  /** Set while this phone is being a camera rather than sharing its screen. */
  let camera: Camera | null = null, asCamera = false;
  /** The camera we are looking through. */
  let far: { id: string; state: Camera } | null = null;
  const found = new Map<string, Found>();
  /** Who is connected now, and how to end it. */
  const links = new Map<string, { name: string; stop: () => void }>();
  const newCode = () => ((code = String(randomInt(10000)).padStart(4, "0")), (wrong = 0));
  newCode();

  const askKey = () => {
    keyWanted = true;
    o.needKey?.();
  };
  /** My own screen, going out; and the other screen, coming in. */
  const mine = new Feed(askKey), theirs = new Feed(() => {});

  const save = async () => {
    await Bun.write(o.file + ".tmp", JSON.stringify({ id: me, peers, hosts: hosts.slice(0, 8) }));
    await rename(o.file + ".tmp", o.file);
  };
  const ready = (async () => {
    const j = (await Bun.file(o.file).exists()) ? await Bun.file(o.file).json().catch(() => ({})) : {};
    me = j.id ?? randomUUID();
    peers = j.peers ?? {};
    hosts = j.hosts ?? [];
    if (!j.id) await save();
  })();

  const card = (): Hello => ({ app: "vachanam", id: me, name: o.name, kind: o.kind, mode, camera: asCamera || undefined, port });
  const headers = () => ({ "X-Vachanam": encodeURIComponent(JSON.stringify(card())) });

  // ---- being called ----
  let server: ReturnType<typeof Bun.serve> | null = null;
  const callerOf = (req: Request): Hello | null => {
    try {
      const h = JSON.parse(decodeURIComponent(req.headers.get("x-vachanam") ?? ""));
      return h.app === "vachanam" && typeof h.id === "string" && h.id !== me ? h : null;
    } catch {
      return null;
    }
  };
  async function answer(req: Request, ip: string | undefined): Promise<Response> {
    const url = new URL(req.url), q = (k: string) => url.searchParams.get(k) ?? "";
    const no = (status: number) => new Response("{}", { status });
    // Apps only: a web page that tries this sends an Origin.
    if (req.headers.get("origin")) return no(403);
    const who = callerOf(req);
    if (who && ip) void meet(`${ip.replace(/^::ffff:/, "")}:${Number(who.port) || SHARE_PORT}`);
    if (url.pathname === "/hello") return Response.json(card());
    if (!who) return no(400);
    if (url.pathname === "/pair") {
      if (!same(q("code"), code)) {
        // Five wrong guesses and the number changes, so it cannot be worked through.
        if (++wrong >= 5) newCode();
        return no(403);
      }
      newCode();
      const token = randomBytes(24).toString("hex");
      peers[who.id] = { ...peers[who.id], name: clean(who.name), kind: clean(who.kind), theirs: token, paired: Date.now(), seen: Date.now() };
      // Each can call the other from now on: whoever typed the number sends a secret of their own.
      const back = q("back");
      if (/^[0-9a-f]{48}$/.test(back)) peers[who.id]!.mine = back;
      await save();
      return Response.json({ token });
    }
    const p = peers[who.id];
    if (!p || !same(q("token"), p.theirs)) return no(403);
    if (url.pathname === "/unpair") {
      await forget(who.id, false);
      return Response.json({});
    }
    if (url.pathname === "/camera" && asCamera && mode === "share") {
      if (req.method === "POST") {
        const c = (await req.json().catch(() => null)) as Command | null;
        if (c && ["record", "stop", "flip", "zoom", "light", "mic"].includes(c.do)) o.control?.({ do: c.do, value: Number(c.value) || 0 });
      }
      return Response.json(camera ?? {});
    }
    if (url.pathname === "/stream" && mode === "share") {
      if (links.has(who.id)) return no(409);
      return new Response(give(who.id, p.name, req.signal), { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/push" && mode === "mirror" && req.method === "POST" && req.body) {
      if (links.size) return no(409);
      await take(who.id, p.name, req.body);
      return Response.json({});
    }
    return no(409);
  }
  const listen = () => {
    if (server) return;
    try {
      server = Bun.serve({ hostname: "0.0.0.0", port, idleTimeout: 0, maxRequestBodySize: Number.MAX_SAFE_INTEGER, fetch: (r, s) => answer(r, s.requestIP(r)?.address).catch((e) => (console.error("share", e), new Response("{}", { status: 500 }))) });
    } catch (e) {
      console.error("Sharing cannot listen", e); // It can still call others.
    }
  };

  // ---- the picture, either way ----
  function give(id: string, name: string, gone?: AbortSignal) {
    const stop = new AbortController();
    gone?.addEventListener("abort", () => stop.abort(), { once: true });
    links.set(id, { name, stop: () => stop.abort() });
    return mine.watch(stop.signal, () => links.delete(id));
  }
  async function take(id: string, name: string, body: ReadableStream<Uint8Array>, line?: AbortController) {
    const r = body.getReader();
    let over = false;
    links.set(id, { name, stop: () => ((over = true), line?.abort(), void r.cancel().catch(() => {})) });
    try {
      for (;;) {
        // Three seconds without even an empty message: the other device has gone.
        let t: ReturnType<typeof setTimeout> | undefined;
        const next = await Promise.race([r.read(), new Promise<null>((ok) => (t = setTimeout(() => ok(null), 6000)))]);
        clearTimeout(t);
        if (over || !next || next.done) break;
        theirs.write(next.value);
      }
    } catch (e) {
      if (!over) console.log("Picture ended", String(e));
    } finally {
      line?.abort(); // Hang up, so the other side knows at once.
      void r.cancel().catch(() => {});
      links.delete(id);
      theirs.end();
    }
  }

  // ---- calling ----
  const facing = new Map<string, number>();
  /** Calls that have not been answered yet. */
  const dialing = new Map<string, AbortController>();
  const call = (f: Found, path: string, init: RequestInit = {}) => fetch(`http://${f.host}${path}`, { ...init, headers: { ...headers(), ...(init.headers as Record<string, string>) } });
  async function open(f: Found) {
    const token = peers[f.id]?.mine;
    // Both may be able to call. The one who wants to see goes first; the other steps in if nothing has come of it.
    if (mode === "share" && f.mode === "mirror" && !links.has(f.id)) {
      const since = facing.get(f.id) ?? Date.now();
      facing.set(f.id, since);
      if (peers[f.id]?.theirs && Date.now() - since < 4000) return;
    } else facing.delete(f.id);
    if (!token || links.has(f.id) || dialing.has(f.id) || !mode || !f.mode || f.mode === mode || (mode === "mirror" && links.size)) return;
    const q = `token=${encodeURIComponent(token)}`;
    const refused = async (status: number) => {
      if (status === 403 && peers[f.id]) {
        // Removed on the other side.
        delete peers[f.id]!.mine;
        await save();
      }
    };
    if (mode === "mirror") {
      const stop = new AbortController();
      dialing.set(f.id, stop);
      const r = await call(f, `/stream?${q}`, { signal: stop.signal }).catch(() => null);
      dialing.delete(f.id);
      if (links.size) stop.abort();
      else if (r?.ok && r.body && mode === "mirror" && !stop.signal.aborted) await take(f.id, f.name, r.body, stop);
      else await refused(r?.status ?? 0);
    } else {
      const body = give(f.id, f.name);
      const link = links.get(f.id);
      const r = await call(f, `/push?${q}`, { method: "POST", body, duplex: "half" } as RequestInit).catch(() => null);
      link?.stop();
      await refused(r?.status ?? 0);
    }
  }

  // ---- finding each other ----
  const knock = (at: string) =>
    new Promise<boolean>((done) => {
      const i = at.lastIndexOf(":");
      const s = dial({ host: at.slice(0, i), port: Number(at.slice(i + 1)) });
      const end = (v: boolean) => (clearTimeout(t), s.destroy(), done(v));
      const t = setTimeout(() => end(false), 500);
      s.on("connect", () => end(true));
      s.on("error", () => end(false));
    });
  const meeting = new Map<string, Promise<void>>();
  /** Ask whoever is at this address who they are. */
  function meet(host: string) {
    let m = meeting.get(host);
    if (!m) {
      m = (async () => {
        const r = await fetch(`http://${host}/hello`, { headers: headers(), signal: AbortSignal.timeout(2000) }).catch(() => null);
        const j = (await r?.json().catch(() => null)) as Hello | null;
        if (!j || j.id === me) return;
        if (j.app === "vachanam-tab") return void found.set(j.id, { ...j, name: clean(j.name), kind: "android", mode: null, host, at: Date.now(), old: true });
        if (j.app !== "vachanam" || typeof j.id !== "string") return;
        const f: Found = { app: j.app, id: j.id, name: clean(j.name), kind: clean(j.kind), mode: j.mode === "share" || j.mode === "mirror" ? j.mode : null, camera: !!j.camera, host, at: Date.now() };
        found.set(f.id, f);
        if (hosts[0] !== host) hosts = [host, ...hosts.filter((h) => h !== host)];
        const p = peers[f.id];
        if (p && (p.name !== f.name || Date.now() - p.seen > 60_000)) {
          p.name = f.name;
          p.seen = Date.now();
          await save();
        }
        // Already introduced, and one is sharing while the other mirrors: nothing more to ask.
        void open(f);
      })().finally(() => meeting.delete(host));
      meeting.set(host, m);
    }
    return m;
  }
  const around = () => {
    if (o.fixed) return o.fixed;
    const out: string[] = [];
    for (const n of Object.values(networkInterfaces()).flat())
      if (n?.family === "IPv4" && !n.internal && !n.address.startsWith("169.254.")) {
        const base = n.address.split(".").slice(0, 3).join(".");
        for (let i = 1; i < 255; i++) if (`${base}.${i}` !== n.address) out.push(`${base}.${i}:${SHARE_PORT}`);
      }
    return out;
  };
  async function look() {
    if (looking) return;
    looking = true;
    await ready;
    listen();
    let last = 0;
    while (mode || Date.now() - wanted < 8000) {
      for (const [id, f] of found) if (Date.now() - f.at > 9000 && !links.has(id)) found.delete(id);
      await Promise.all([...new Set([...[...found.values()].map((f) => f.host), ...hosts.slice(0, 4)])].map(meet));
      // The whole neighbourhood, often while alone and seldom once somebody is there.
      if (!links.size && Date.now() - last > (found.size ? 15_000 : 3000)) {
        const all = around();
        for (let i = 0; i < all.length; i += 32) {
          const some = all.slice(i, i + 32);
          const open = await Promise.all(some.map(knock));
          await Promise.all(some.filter((_, k) => open[k]).map(meet));
        }
        last = Date.now();
      }
      await Bun.sleep(1500);
    }
    void server?.stop(true);
    server = null;
    looking = false;
  }

  async function forget(id: string, tell = true) {
    const p = peers[id], f = found.get(id);
    links.get(id)?.stop();
    delete peers[id];
    await save();
    if (tell && p?.mine && f) await call(f, `/unpair?token=${encodeURIComponent(p.mine)}`, { signal: AbortSignal.timeout(3000) }).catch(() => {});
  }

  return {
    async state() {
      wanted = Date.now();
      await ready;
      void look();
      return {
        mode, code, name: o.name, problem,
        near: [...found.values()].filter((f) => f.old || !mode || !f.mode || f.mode !== mode).map((f) => ({ id: f.id, name: f.name, kind: f.kind, mode: f.mode, camera: !!f.camera, old: !!f.old, paired: !!peers[f.id]?.mine, on: links.has(f.id) })),
        links: [...links].map(([id, l]) => ({ id, name: l.name, camera: mode === "mirror" && !!found.get(id)?.camera })),
        asCamera, camera: asCamera ? camera : null, far: far && links.has(far.id) ? far.state : null,
      };
    },
    async setMode(m: Mode, withCamera = false) {
      await ready;
      if (m === mode && withCamera === asCamera) return;
      for (const l of links.values()) l.stop();
      for (const d of dialing.values()) d.abort();
      mine.end();
      theirs.end();
      mode = m;
      asCamera = m === "share" && withCamera;
      camera = far = null;
      facing.clear();
      problem = "";
      keyWanted = true;
      o.onMode?.(m, asCamera);
      void look();
      for (const f of found.values()) void meet(f.host);
    },
    /** The number showing on the other device, typed here once. */
    async pair(id: string, typed: string) {
      const f = found.get(id);
      if (!f) throw new PlainError("That device is not there any more. Please check it is on the same Wi-Fi.");
      const back = randomBytes(24).toString("hex"), before = peers[id];
      // Noted before asking: the other side may call back before its answer has even arrived.
      const now = (peers[id] = { ...before, name: f.name, kind: f.kind, theirs: back, paired: Date.now(), seen: Date.now() });
      const undo = () => void (before ? (peers[id] = before) : delete peers[id]);
      const r = await call(f, `/pair?code=${encodeURIComponent(typed.trim())}&back=${back}`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
      if (!r) throw (undo(), new PlainError("The other device did not answer. Please try again."));
      if (!r.ok) throw (undo(), new PlainError("That is not the number on the other device. Please look again."));
      now.mine = ((await r.json()) as { token: string }).token;
      await save();
      void open(f);
    },
    async devices() {
      wanted = Date.now();
      await ready;
      void look();
      return Object.entries(peers).map(([id, p]) => ({ id, name: p.name, kind: p.kind, seen: p.seen, near: found.has(id), showing: links.has(id) })).sort((a, b) => b.seen - a.seen);
    },
    forget,
    /** My own screen, from whatever is recording it on this device. Says whether a whole picture is needed next. */
    frames(part: Uint8Array) {
      if (mode !== "share") return { stop: true, key: false };
      mine.write(part);
      const key = keyWanted;
      keyWanted = false;
      return { stop: false, key };
    },
    /** From this phone's own camera. */
    cameraIs(c: Camera) {
      if (asCamera) camera = c;
    },
    /** Ask the camera we are looking through how it is, and perhaps tell it something. */
    async remote(c?: Command) {
      const id = [...links.keys()][0], f = id ? found.get(id) : undefined, token = id ? peers[id]?.mine : undefined;
      if (!id || !f?.camera || !token) return null;
      const r = await call(f, `/camera?token=${encodeURIComponent(token)}`, { method: c ? "POST" : "GET", body: c && JSON.stringify(c), signal: AbortSignal.timeout(4000) }).catch(() => null);
      if (!r?.ok) {
        if (c) throw new PlainError("The phone did not answer. Please press it again.");
        return null;
      }
      far = { id, state: (await r.json()) as Camera };
      return far.state;
    },
    watch: (signal: AbortSignal) => (mode === "mirror" && links.size ? theirs.watch(signal) : null),
    get busy() {
      return mode !== null;
    },
    fail(text: string) {
      problem = text;
    },
  };
}
