import { randomUUID } from "node:crypto";
import { appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CURL = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "curl.exe") : "curl";
const useCurl = process.platform === "win32" || !!process.env.CAPTIONS_CURL;

type Init = { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; seconds: number };

/**
 * fetch() for the internet. On Windows it goes through the curl that comes with Windows: on Dad's laptop
 * that reached Google while our own fetch() sat waiting. Fails like fetch(): TimeoutError, or a TypeError.
 */
export async function web(url: string, o: Init): Promise<Response> {
  if (!useCurl) {
    const limit = AbortSignal.timeout(o.seconds * 1000);
    return fetch(url, { method: o.method, headers: o.headers, body: o.body, signal: o.signal ? AbortSignal.any([o.signal, limit]) : limit });
  }
  return viaCurl(url, o);
}

export async function viaCurl(url: string, o: Init): Promise<Response> {
  o.signal?.throwIfAborted();
  // Headers go in a private file, because a command line can be read by other programs and one header is the AI key.
  const head = join(tmpdir(), `vachanam-${randomUUID()}.txt`);
  await Bun.write(head, Object.entries(o.headers ?? {}).map(([k, v]) => `${k}: ${v}\n`).join("") || "Accept: */*\n", { mode: 0o600 });
  try {
    const p = Bun.spawn(
      [CURL, "-q", "-sS", "-L", "--proto", "=http,https", "--proto-redir", "=https", "--connect-timeout", String(Math.min(20, o.seconds)), "-m", String(o.seconds), "-H", `@${head}`, "-H", "Expect:",
        ...(process.platform === "win32" ? ["--ssl-revoke-best-effort"] : []), ...(o.body === undefined ? [] : ["--data-binary", "@-"]), ...(o.method && o.method !== "POST" ? ["-X", o.method] : []),
        "-w", "%{stderr}\nSTATUS %{http_code}", url],
      { stdin: o.body === undefined ? "ignore" : new TextEncoder().encode(o.body), stdout: "pipe", stderr: "pipe", windowsHide: true },
    );
    const kill = () => p.kill();
    o.signal?.addEventListener("abort", kill, { once: true });
    const [body, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
    o.signal?.removeEventListener("abort", kill);
    o.signal?.throwIfAborted();
    const status = Number(/STATUS (\d{3})/.exec(err)?.[1] ?? 0);
    const why = err.replace(/\s*STATUS \d+\s*/, "").trim();
    if (code === 28) throw new DOMException(why || "Timed out", "TimeoutError");
    if (code || status < 200) throw new TypeError(why || `curl ${code}`);
    return new Response(status === 204 || status === 205 || status === 304 ? null : body, { status });
  } finally {
    await rm(head, { force: true });
  }
}

/** The same for Android, which has no curl. Gives the reason it stopped, or nothing when the server said it was all there. */
export async function plainDownload(url: string, file: string, from: number): Promise<string> {
  const stop = new AbortController();
  let t = setTimeout(() => stop.abort(), 30_000);
  try {
    const r = await fetch(url, { headers: from ? { Range: `bytes=${from}-` } : {}, signal: stop.signal });
    if (r.status >= 400 && r.status < 500 && r.status !== 416) return `not there: ${r.status}`;
    if (!r.ok || !r.body) return String(r.status);
    // A server that ignores "from here on" starts again from the beginning.
    if (from && r.status !== 206) await rm(file, { force: true });
    const body = r.body.getReader();
    for (;;) {
      const { done, value } = await body.read();
      if (done) return "";
      clearTimeout(t);
      t = setTimeout(() => stop.abort(), 30_000);
      await appendFile(file, value);
    }
  } catch (e) {
    return String(e);
  } finally {
    clearTimeout(t);
  }
}

/** A large file, straight to disk. A broken connection is picked up again from where it stopped. */
export async function downloadTo(url: string, file: string, size: number, onBytes: (n: number) => void) {
  const have = () => Bun.file(file).size;
  if (have() > size) await rm(file, { force: true });
  const timer = setInterval(() => onBytes(Math.min(size, have())), 500);
  try {
    let err = "";
    for (let i = 0; i < 30 && have() < size; i++) {
      const before = have();
      if (process.env.VACHANAM_ANDROID) {
        err = await plainDownload(url, file, before);
        if (err.startsWith("not there")) break;
        if (have() > before) i = 0;
        if (have() < size) await Bun.sleep(3000);
        continue;
      }
      const p = Bun.spawn(
        // Give up on a line that has gone silent, not on one that is merely slow.
        [CURL, "-q", "-sSfL", "--proto", "=http,https", "--proto-redir", "=https", "--connect-timeout", "20", "--speed-limit", "200", "--speed-time", "30", "-C", "-",
          ...(process.platform === "win32" ? ["--ssl-revoke-best-effort"] : []), "-o", file, url],
        { stdin: "ignore", stdout: "ignore", stderr: "pipe", windowsHide: true },
      );
      err = (await new Response(p.stderr).text()).trim();
      const code = await p.exited;
      if (code === 22) break; // Not there, or not allowed: asking again will not help.
      if (have() > before) i = 0;
      if (have() < size) await Bun.sleep(3000);
    }
    if (have() !== size) throw new Error(`Download failed: ${url.split("/").at(-1)} ${have()}/${size} ${err}`);
  } finally {
    clearInterval(timer);
  }
}
