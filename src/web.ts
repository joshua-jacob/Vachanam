import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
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
