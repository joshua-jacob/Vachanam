import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { PlainError } from "./gemini";

export const TAB_PORT = 47812;
export type Device = { name: string; token: string; paired: number; seen: number };
type Found = { host: string; id: string; name: string; sharing: boolean };

/**
 * Finds the tablet and carries its picture. The laptop always calls the tablet, never the other way
 * round: Windows blocks incoming calls until somebody answers a firewall question, and the tablet does not.
 */
export function makeTablet(file: string, fixed?: string) {
  let found: Found | null = null;
  let wanted = 0;
  let running = false;
  let known: { host?: string; devices: Record<string, Device> } = { devices: {} };
  const ready = Bun.file(file).json().then((j) => {
    known = { host: j.host, devices: j.devices ?? {} };
    // The first version kept only the secret.
    for (const [id, token] of Object.entries((j.tokens ?? {}) as Record<string, string>)) known.devices[id] ??= { name: "Tablet", token, paired: Date.now(), seen: Date.now() };
  }, () => {});
  const streams = new Map<string, Set<AbortController>>();
  const save = () => Bun.write(file, JSON.stringify(known));

  const hello = async (host: string, ms: number): Promise<Found | null> => {
    try {
      const r = await fetch(`http://${host}/hello`, { signal: AbortSignal.timeout(ms) });
      const j = (await r.json()) as any;
      return j.app === "vachanam-tab" ? { host, id: String(j.id), name: String(j.name).slice(0, 60), sharing: !!j.sharing } : null;
    } catch {
      return null;
    }
  };
  /** Is anything listening there? A bare knock, closed at once, so hundreds of them do not hold up the rest of the app. */
  const knock = (at: string) =>
    new Promise<boolean>((done) => {
      const [host, port] = at.split(":") as [string, string];
      const s = connect({ host, port: Number(port) });
      const end = (v: boolean) => { clearTimeout(t); s.destroy(); done(v); };
      const t = setTimeout(() => end(false), 500);
      s.on("connect", () => end(true));
      s.on("error", () => end(false));
    });
  /** Every address on the networks we are on. When the tablet is the hotspot it is usually the first. */
  const around = () => {
    if (fixed) return [fixed];
    const out: string[] = [];
    for (const n of Object.values(networkInterfaces()).flat())
      if (n?.family === "IPv4" && !n.internal && !n.address.startsWith("169.254.")) {
        const base = n.address.split(".").slice(0, 3).join(".");
        for (let i = 1; i < 255; i++) if (`${base}.${i}` !== n.address) out.push(`${base}.${i}:${TAB_PORT}`);
      }
    return out;
  };
  async function look() {
    if (running) return;
    running = true;
    await ready;
    let misses = 0;
    // Only while the Tablet screen is open.
    while (Date.now() - wanted < 8000) {
      const near = found?.host ?? known.host;
      const again = near ? await hello(near, 1500) : null;
      if (again) {
        found = again;
        misses = 0;
        const d = known.devices[again.id];
        if (d && (d.name !== again.name || Date.now() - d.seen > 60_000)) {
          d.name = again.name;
          d.seen = Date.now();
          await save();
        }
      } else if (!found || ++misses > 2) {
        found = null;
        const hosts = around();
        for (let i = 0; i < hosts.length && !found; i += 32) {
          const some = hosts.slice(i, i + 32);
          const open = await Promise.all(some.map(knock));
          for (const [k, yes] of open.entries()) if (yes) found ??= await hello(some[k]!, 1500);
        }
        if (found && found.host !== known.host) {
          known.host = found.host;
          await save();
        }
      }
      await Bun.sleep(1500);
    }
    running = false;
  }

  return {
    state() {
      wanted = Date.now();
      void look();
      return found ? { name: found.name, sharing: found.sharing, paired: !!known.devices[found.id] } : null;
    },
    async pair(code: string) {
      if (!found) throw new PlainError("The tablet is not connected any more.");
      const r = await fetch(`http://${found.host}/pair?code=${encodeURIComponent(code.trim())}`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
      if (!r) throw new PlainError("The tablet did not answer. Please try again.");
      if (!r.ok) throw new PlainError("That is not the number on the tablet. Please look again.");
      known.devices[found.id] = { name: found.name, token: ((await r.json()) as any).token, paired: Date.now(), seen: Date.now() };
      await save();
    },
    /** Every tablet that has ever been let in, newest first. */
    async devices() {
      wanted = Date.now();
      void look();
      await ready;
      return Object.entries(known.devices).map(([id, d]) => ({ id, name: d.name, paired: d.paired, seen: d.seen, near: found?.id === id, showing: !!streams.get(id)?.size })).sort((x, y) => y.seen - x.seen);
    },
    /** Stops its picture now and forgets it. The tablet is told too, if it is near enough to hear. */
    async forget(id: string) {
      await ready;
      const d = known.devices[id];
      if (!d) return;
      delete known.devices[id];
      await save();
      for (const c of streams.get(id) ?? []) c.abort();
      if (found?.id === id) await fetch(`http://${found.host}/unpair?token=${encodeURIComponent(d.token)}`, { signal: AbortSignal.timeout(3000) }).catch(() => {});
    },
    async stream(signal: AbortSignal) {
      if (!found) return new Response(null, { status: 404 });
      const id = found.id, stop = new AbortController();
      const mine = streams.get(id) ?? new Set();
      streams.set(id, mine.add(stop));
      const over = () => mine.delete(stop);
      signal.addEventListener("abort", () => stop.abort(), { once: true });
      stop.signal.addEventListener("abort", over, { once: true });
      const r = await fetch(`http://${found.host}/stream?token=${encodeURIComponent(known.devices[id]?.token ?? "")}`, { signal: stop.signal }).catch(() => null);
      if (r?.status === 403 && known.devices[id]) {
        // Removed on the tablet's side.
        delete known.devices[id];
        await save();
      }
      if (!r?.ok || !r.body) {
        over();
        return new Response(null, { status: r?.status ?? 502 });
      }
      const from = r.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(to) {
          // Stopped, removed, or the tablet went away: for the screen here these are all just "the end".
          const next = await from.read().catch(() => null);
          if (next && !next.done) return to.enqueue(next.value);
          over();
          to.close();
        },
        cancel: () => stop.abort(),
      });
      return new Response(body, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } });
    },
  };
}
