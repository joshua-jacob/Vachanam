import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Feed, makeSharing } from "../src/share";

let dir: string;
beforeAll(async () => void (dir = await mkdtemp(join(tmpdir(), "share-"))));
afterAll(() => rm(dir, { recursive: true, force: true }));
const message = (flags: number, n: number) => { const m = new Uint8Array(4 + 1 + 3); new DataView(m.buffer).setUint32(0, 4); m.set([flags, n, n, n], 4); return m; };
const until = async (f: () => Promise<unknown> | unknown, ms = 9000) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(60)) if (await f()) return; throw new Error(`never: ${f}`); };
const pairOf = (a: number, b: number, names = ["Laptop", "Tab"]) => [
  makeSharing({ file: join(dir, `${a}.json`), name: names[0]!, kind: "laptop", port: a, fixed: [`127.0.0.1:${b}`] }),
  makeSharing({ file: join(dir, `${b}.json`), name: names[1]!, kind: "android", port: b, fixed: [`127.0.0.1:${a}`] }),
] as const;
/** What the watcher sees, as the numbers put in. */
async function see(s: ReturnType<typeof makeSharing>) {
  let stream: ReadableStream<Uint8Array> | null = null;
  const stop = new AbortController();
  await until(() => (stream = s.watch(stop.signal)));
  const got: number[] = [];
  void (async () => { for await (const c of stream!) for (let p = 0; p + 4 < c.length; p += 4 + new DataView(c.buffer, c.byteOffset + p).getUint32(0)) if (new DataView(c.buffer, c.byteOffset + p).getUint32(0) > 1) got.push(c[p + 5]!); })();
  return { got, stop };
}

for (const [who, from, to] of [["the mirroring side types the number", 0, 1], ["the sharing side types the number", 1, 0]] as const)
  test(`they find each other, pair once, and the picture arrives: ${who}`, async () => {
    const base = 52100 + from * 10;
    const [laptop, tab] = pairOf(base, base + 1);
    const both = [laptop, tab];
    // from = who shares; the typing is always done on the laptop, so both directions of calling are used.
    const share = both[from]!, mirror = both[to]!;
    await share.setMode("share");
    await mirror.setMode("mirror");
    await until(async () => (await laptop.state()).near[0]);
    const other = (await laptop.state()).near[0]!;
    expect(other).toMatchObject({ name: "Tab", paired: false });
    const right = (await tab.state()).code;
    await expect(laptop.pair(other.id, right === "0000" ? "1111" : "0000")).rejects.toThrow("not the number");
    await laptop.pair(other.id, right);
    expect((await tab.state()).code).not.toBe(right);
    const eye = await see(mirror);
    await until(() => share.frames(message(0, 1)).key); // somebody is waiting for a whole picture
    share.frames(message(1, 7));
    const two = new Uint8Array([...message(0, 8), ...message(0, 9)]);
    share.frames(two.slice(0, 5)); // cut anywhere
    share.frames(two.slice(5));
    await until(() => eye.got.includes(9));
    expect(eye.got.slice(eye.got.indexOf(7))).toEqual([7, 8, 9]);
    expect((await share.state()).links.length).toBe(1);
    // Removing it ends the picture at once, and the number is needed again.
    await laptop.forget(other.id);
    await until(async () => !(await share.state()).links.length && !(await mirror.state()).links.length);
    expect((await laptop.state()).near[0]?.paired).toBe(false);
    for (const s of both) await s.setMode(null);
  }, 25_000);

test("after pairing once, it connects by itself next time", async () => {
  const [a, b] = pairOf(52140, 52141);
  await a.setMode("share");
  await b.setMode("mirror");
  await until(async () => (await b.state()).near[0]);
  await b.pair((await b.state()).near[0]!.id, (await a.state()).code);
  await until(async () => (await a.state()).links.length);
  await a.setMode(null);
  await until(async () => !(await b.state()).links.length);
  await a.setMode("share");
  await until(async () => (await b.state()).links.length);
  // The one watching stops: the one sharing notices, and keeps waiting for the next.
  await b.setMode(null);
  await until(async () => !(await a.state()).links.length);
  expect((await a.state()).mode).toBe("share");
  for (const s of [a, b]) await s.setMode(null);
}, 25_000);

test("strangers get nothing", async () => {
  const s = makeSharing({ file: join(dir, "s.json"), name: "L", kind: "laptop", port: 52150, fixed: [] });
  await s.setMode("share");
  await until(() => fetch("http://127.0.0.1:52150/hello").then((r) => r.ok, () => false));
  const as = { "X-Vachanam": encodeURIComponent(JSON.stringify({ app: "vachanam", id: "x", name: "x", mode: "mirror" })) };
  const ask = (p: string, headers: Record<string, string> = as) => fetch(`http://127.0.0.1:52150${p}`, { headers }).then((r) => r.status);
  expect(await ask("/stream?token=")).toBe(403);
  expect(await ask("/stream?token=undefined")).toBe(403);
  expect(await ask("/hello", { Origin: "http://evil.com" })).toBe(403);
  const before = (await s.state()).code;
  for (let i = 0; i < 5; i++) expect(await ask(`/pair?code=${before === "1234" ? "4321" : "1234"}x`)).toBe(403);
  expect((await s.state()).code).not.toBe(before);
  await s.setMode(null);
}, 15_000);

test("a slow watcher skips ahead to a whole picture", async () => {
  let asked = 0;
  const f = new Feed(() => asked++);
  const r = f.watch().getReader();
  f.write(message(0, 1)); // nothing before the first whole picture
  f.write(message(1, 2));
  for (let i = 0; i < 80; i++) f.write(message(0, 3));
  await Bun.sleep(5);
  expect(asked).toBeGreaterThan(1);
  f.write(message(0, 4));
  f.write(message(1, 5));
  const { value } = await r.read();
  expect([...value!].filter((_, i) => i % 8 === 5)).toEqual([5]);
});

test("a phone as the camera: the other device sees it, and its Record button reaches the phone", async () => {
  const told: unknown[] = [];
  const phone = makeSharing({ file: join(dir, "p.json"), name: "Phone", kind: "android", port: 52160, fixed: ["127.0.0.1:52161"], control: (c) => told.push(c) });
  const tab = makeSharing({ file: join(dir, "t.json"), name: "Tab", kind: "android", port: 52161, fixed: ["127.0.0.1:52160"] });
  await phone.setMode("share", true);
  await tab.setMode("mirror");
  const now = { recording: false, seconds: 0, mics: [{ id: 1, name: "Phone" }], mic: 1, front: false, zoom: 1, maxZoom: 8, light: false, hasLight: true, turn: 90, level: 0 };
  phone.cameraIs(now);
  await until(async () => (await phone.state()).near[0]);
  // Typed on the phone this time: the tablet must still be able to call it.
  await phone.pair((await phone.state()).near[0]!.id, (await tab.state()).code);
  await until(async () => (await tab.state()).links[0]?.camera);
  expect(await tab.remote()).toEqual(now);
  await tab.remote({ do: "record" });
  await tab.remote({ do: "zoom", value: 2.5 });
  expect(told).toEqual([{ do: "record", value: 0 }, { do: "zoom", value: 2.5 }]);
  expect((await tab.state()).far).toEqual(now);
  await phone.setMode("share", false);
  await until(async () => !(await tab.state()).links[0]?.camera);
  await expect(Promise.resolve(tab.remote())).resolves.toBeNull();
  for (const s of [phone, tab]) await s.setMode(null);
}, 30_000);
