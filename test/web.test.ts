import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadTo, viaCurl } from "../src/web";

test("the Windows web path behaves like fetch", async () => {
  const s = Bun.serve({ port: 0, async fetch(r) {
    const p = new URL(r.url).pathname;
    if (p === "/slow") await Bun.sleep(5000);
    if (p === "/none") return new Response(null, { status: 204 });
    const t = await r.text();
    return Response.json({ method: r.method, key: r.headers.get("x-goog-api-key"), type: r.headers.get("content-type"), size: t.length, tail: t.slice(-3) }, { status: p === "/bad" ? 429 : 200 });
  } });
  const at = `http://127.0.0.1:${s.port}`;
  const big = "x".repeat(6_000_000) + "മീൻ";
  expect(await (await viaCurl(at, { method: "POST", headers: { "x-goog-api-key": "k", "Content-Type": "application/json" }, body: big, seconds: 10 })).json()).toEqual({ method: "POST", key: "k", type: "application/json", size: big.length, tail: "മീൻ" });
  const bad = await viaCurl(`${at}/bad`, { seconds: 5 });
  expect([bad.status, bad.ok, ((await bad.json()) as any).method]).toEqual([429, false, "GET"]);
  expect((await viaCurl(`${at}/none`, { seconds: 5 })).status).toBe(204);
  expect(await viaCurl(`${at}/slow`, { seconds: 1 }).catch((e) => e.name)).toBe("TimeoutError");
  expect(await viaCurl("http://127.0.0.1:1/", { seconds: 2 }).catch((e) => e.name)).toBe("TypeError");
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 200);
  expect(await viaCurl(`${at}/slow`, { seconds: 9, signal: stop.signal }).catch((e) => e.name)).toBe("AbortError");
  s.stop(true);
});

for (const android of [false, true])
  test(`a large download carries on after a break${android ? ", on Android" : ""}`, async () => {
    const data = crypto.getRandomValues(new Uint8Array(60_000)), file = join(tmpdir(), `dl-${crypto.randomUUID()}`);
    let n = 0;
    const s = Bun.serve({ port: 0, fetch(r) {
      if (!r.url.endsWith("/x")) return new Response(null, { status: 404 });
      const from = Number(/bytes=(\d+)-/.exec(r.headers.get("range") ?? "")?.[1] ?? 0);
      if (!n++) return new Response(data.slice(0, 25_000));
      return new Response(data.slice(from), { status: from ? 206 : 200, headers: from ? { "Content-Range": `bytes ${from}-59999/60000` } : {} });
    } });
    if (android) process.env.VACHANAM_ANDROID = "1";
    try {
      await downloadTo(`http://127.0.0.1:${s.port}/x`, file, data.length, () => {});
      expect(new Uint8Array(await Bun.file(file).arrayBuffer())).toEqual(data);
      expect(n).toBe(2);
      await expect(downloadTo(`http://127.0.0.1:${s.port}/gone`, file + "2", 5, () => {})).rejects.toThrow("Download failed");
    } finally {
      delete process.env.VACHANAM_ANDROID;
      s.stop(true);
      await rm(file, { force: true });
    }
  }, 20_000);
