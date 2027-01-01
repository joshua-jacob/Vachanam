import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cuesFromTranslation, LOOK, maxLetters, tidyLook, toAss, toSentences, toSrt, width } from "../src/captions";
import { LANGUAGES } from "../src/languages";
import { rightScript } from "../src/gemini";
import { cutPoints, ensureFolder, makeCaptions, type Progress } from "../src/pipeline";
import { findUpdate, installUpdate, newer } from "../src/update";

const OUT = process.env.TEST_OUT;
let dir: string;
const realFetch = globalThis.fetch;
beforeAll(async () => { dir = OUT ?? (await mkdtemp(join(tmpdir(), "captions-"))); await mkdir(dir, { recursive: true }); });
afterAll(async () => { globalThis.fetch = realFetch; if (!OUT) await rm(dir, { recursive: true, force: true }); });

const SAY: Record<string, string> = {
  ml: "ഇന്ന് നമ്മൾ വീട്ടിൽ വളരെ രുചികരമായ ഒരു മീൻ കറി എങ്ങനെ ഉണ്ടാക്കാം എന്ന് നോക്കാം, നിങ്ങൾ തയ്യാറാണോ?",
  hi: "आज हम देखेंगे कि घर पर स्वादिष्ट मछली की करी कैसे बनाई जाती है, क्या आप तैयार हैं?",
  ta: "இன்று வீட்டில் சுவையான மீன் குழம்பு எப்படி செய்வது என்று பார்ப்போம், நீங்கள் தயாரா?",
  ur: "آج ہم دیکھیں گے کہ گھر پر مزیدار مچھلی کا سالن کیسے بنایا جاتا ہے، کیا آپ تیار ہیں؟",
};
const calls: string[] = [];
function fakeAI(lang: string, fail?: (model: string, n: number) => Response | undefined) {
  calls.length = 0;
  globalThis.fetch = (async (url: any, init: any) => {
    const model = /models\/(.+):/.exec(String(url))![1]!;
    calls.push(model);
    const f = fail?.(model, calls.filter((c) => c === model).length);
    if (f) return f;
    const body = JSON.parse(init.body);
    if (model === "gemini-transcribe-1") {
      const words = "Today we will cook fish curry. Are you ready for it?".split(" ").map((word, i) => ({ word, startOffset: `${0.5 + i * 0.5}s`, endOffset: `${0.9 + i * 0.5}s` }));
      return Response.json({ candidates: [{ content: { parts: [{ audioTranscription: { text: "", languageCode: "en-US", words } }] } }] });
    }
    const lines = JSON.parse(body.contents[0].parts[0].text.split("\nLines:\n")[1]);
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(lines.map((l: any) => ({ id: l.id, text: SAY[lang] }))) }] } }] });
  }) as any;
}
async function video(name: string, size: string, secs = 8) {
  const f = join(dir, name);
  const p = Bun.spawnSync(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=${size}:d=${secs}:r=25`, "-f", "lavfi", "-i", `sine=300:d=${secs}`, "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", f]);
  expect(p.exitCode).toBe(0);
  return f;
}
const make = (file: string, code: string, report: (p: Progress) => void = () => {}, signal = new AbortController().signal) =>
  makeCaptions({ file, lang: LANGUAGES.find((l) => l.code === code)!, outDir: join(dir, "out"), workRoot: join(dir, "work"), key: "k", tools: { ffmpeg: "ffmpeg", ffprobe: "ffprobe", fonts: join(import.meta.dir, "../assets/fonts") }, signal, report });

test("captions never overlap, and stay within the letter limit", () => {
  const words = Array.from({ length: 60 }, (_, i) => ({ text: i % 9 === 8 ? "end." : "word", start: i * 0.4, end: i * 0.4 + 0.35 }));
  const s = toSentences(words);
  const cues = cuesFromTranslation(s, s.map(() => SAY.ml!), 38);
  cues.forEach((c, i) => { expect(width(c.text)).toBeLessThanOrEqual(38); expect(c.end).toBeGreaterThan(c.start); if (cues[i + 1]) expect(c.end).toBeLessThanOrEqual(cues[i + 1]!.start); });
  expect(cues.map((c) => c.text).join(" ")).toBe(s.map(() => SAY.ml).join(" "));
  expect(toSrt([{ text: "x", start: 3599.9996, end: 3661.5 }])).toContain("01:00:00,000 --> 01:01:01,500");
});

test("long videos are cut at pauses and fully covered", () => {
  expect(cutPoints(500, [])).toEqual([0, 500]);
  const c = cutPoints(3600, [590, 640, 1200]);
  expect(c.slice(0, 3)).toEqual([0, 590, 1200]);
  expect(c.at(-1)).toBe(3600);
});

test("makes a playable video in each script; the odd file name survives", async () => {
  const wide = await video("Dad's trip, 50% [part 1]; കേരളം.mp4", "1280x720");
  const tall = await video("tall.mp4", "720x1280");
  for (const [code, f] of [["ml", wide], ["hi", tall], ["ta", wide], ["ur", tall]] as const) {
    fakeAI(code);
    const seen: Progress[] = [];
    const r = await make(f, code, (p) => seen.push(p));
    expect(new Set(seen.map((p) => p.step)).size).toBe(4);
    seen.forEach((p, i) => i && expect(p.percent).toBeGreaterThanOrEqual(seen[i - 1]!.percent));
    const d = Bun.spawnSync(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", r.video]).stdout.toString();
    expect(Math.abs(Number(d) - 8)).toBeLessThan(0.3);
    expect(await Bun.file(r.srt).text()).toContain("-->");
    if (OUT) Bun.spawnSync(["ffmpeg", "-v", "error", "-y", "-ss", "1.5", "-i", r.video, "-frames:v", "1", join(OUT, `${code}.png`)]);
  }
}, 120_000);

test("a used-up model hands over, and Try again does not listen twice", async () => {
  const f = await video("resume.mp4", "640x360");
  const daily = () => Response.json({ error: { message: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" } }, { status: 429 });
  fakeAI("hi", (m) => (m === "gemini-transcribe-1" ? undefined : daily()));
  await expect(make(f, "hi")).rejects.toThrow("allowance is finished");
  expect(calls.filter((c) => c !== "gemini-transcribe-1").length).toBe(4);
  fakeAI("hi", (m) => (m === "gemini-3.8-flash" ? daily() : undefined));
  await make(f, "hi");
  expect(calls).toEqual(["gemini-3.8-flash", "gemini-3.6-flash"]);
}, 60_000);

test("bad files and a bad key are explained in plain words", async () => {
  await Bun.write(join(dir, "fake.mp4"), "not a video");
  await expect(make(join(dir, "fake.mp4"), "hi")).rejects.toThrow("could not be opened");
  await expect(make(join(dir, "gone.mp4"), "hi")).rejects.toThrow("could not be found");
  fakeAI("hi", () => Response.json({ error: { message: "API key not valid" } }, { status: 400 }));
  await expect(make(await video("key.mp4", "640x360"), "hi")).rejects.toThrow("ask Joshua");
}, 30_000);

test("updates: only newer, only signed, only undamaged, and a broken line carries on", async () => {
  globalThis.fetch = realFetch;
  expect(newer("1.0.10", "1.0.9")).toBe(true);
  expect(newer("1.0.9", "1.0.9")).toBe(false);
  const good = generateKeyPairSync("ed25519"), evil = generateKeyPairSync("ed25519");
  const pub = good.publicKey.export({ type: "spki", format: "pem" }) as string;
  const program = new TextEncoder().encode("new program ".repeat(200_000)), packed = Bun.gzipSync(program), small = new TextEncoder().encode("a font");
  const hash = (d: Uint8Array) => new Bun.CryptoHasher("sha256").update(d).digest("hex");
  const files = [{ path: "VideoCaptions.exe", size: program.length, sha256: hash(program), asset: "aa-VideoCaptions.exe.gz", packed: packed.length }, { path: "fonts/x.ttf", size: small.length, sha256: hash(small), asset: "bb-x.ttf" }];
  const make = (version: string) => JSON.stringify({ version, notes: "", files });
  let signer = good.privateKey, version = "1.0.1", cut = true;
  const ranges: (string | null)[] = [];
  const s = Bun.serve({ port: 0, fetch(r) {
    const p = new URL(r.url).pathname.slice(1);
    if (p === "latest.json") return Response.json({ manifest: make(version), signature: sign(null, Buffer.from(make(version)), signer).toString("base64") });
    if (p === "bb-x.ttf") return new Response(small);
    if (p !== files[0]!.asset) return new Response(null, { status: 404 });
    const range = r.headers.get("range"), from = Number(/bytes=(\d+)-/.exec(range ?? "")?.[1] ?? 0);
    ranges.push(range);
    // The first time, the line drops half way.
    if (cut) { cut = false; return new Response(packed.slice(0, packed.length >> 1)); }
    return new Response(packed.slice(from), { status: from ? 206 : 200, headers: from ? { "Content-Range": `bytes ${from}-${packed.length - 1}/${packed.length}` } : {} });
  } });
  const src = `http://127.0.0.1:${s.port}`;
  expect(await findUpdate([src], pub, "1.0.1")).toBeNull();
  const got = await findUpdate(["http://127.0.0.1:1", src], pub, "1.0.0");
  expect(got?.source).toBe(src);
  signer = evil.privateKey;
  expect(await findUpdate([src], pub, "1.0.0")).toBeNull();
  const root = join(dir, "app");
  await mkdir(root, { recursive: true });
  await Bun.write(join(root, "VideoCaptions.exe"), "old program");
  const wrong = structuredClone(got!.manifest);
  wrong.files[1]!.sha256 = "0".repeat(64);
  await expect(installUpdate(src, wrong, root, () => {})).rejects.toThrow("Damaged");
  expect(await Bun.file(join(root, "VideoCaptions.exe")).text()).toBe("old program");
  expect(ranges.at(-1)).toBe(`bytes=${packed.length >> 1}-`);
  const before = ranges.length;
  await installUpdate(src, got!.manifest, root, () => {});
  expect(ranges.length).toBe(before);
  expect(await Bun.file(join(root, "VideoCaptions.exe")).bytes()).toEqual(program);
  expect(await Bun.file(join(root, "fonts/x.ttf")).text()).toBe("a font");
  s.stop(true);
}, 30_000);

test("every language's own name can be drawn with its font", () => {
  for (const l of LANGUAGES) {
    const chars = [...new Set(l.native.normalize("NFC"))].map((c) => c.codePointAt(0)!.toString(16));
    const have = Bun.spawnSync(["fc-scan", "-f", "%{family}|%{charset}\n", join(import.meta.dir, "../assets/fonts")]).stdout.toString().split("\n").find((x) => x.startsWith(l.font + "|"));
    expect(have, l.name).toBeTruthy();
    const ranges = have!.split("|")[1]!.split(" ").map((r) => r.split("-").map((h) => parseInt(h, 16)));
    for (const c of chars) expect(ranges.some(([a, b]) => parseInt(c, 16) >= a! && parseInt(c, 16) <= (b ?? a!)), `${l.name} U+${c}`).toBe(true);
  }
});

test("a long video cut off halfway carries on from the saved pieces, in step with the sound", async () => {
  const f = await video("long.mp4", "320x180", 290);
  fakeAI("hi");
  const stop = new AbortController();
  await expect(make(f, "hi", (p) => p.step === 4 && p.detail === "Part 2 of 2" && stop.abort(), stop.signal)).rejects.toThrow();
  const heard = calls.length;
  const seen: Progress[] = [];
  const r = await make(f, "hi", (p) => seen.push(p));
  expect(calls.length).toBe(heard);
  expect(seen.some((p) => p.detail === "Part 1 of 2" && p.step === 4)).toBe(true);
  seen.forEach((p, i) => i && expect(p.percent).toBeGreaterThanOrEqual(seen[i - 1]!.percent));
  const times = (file: string) => Bun.spawnSync(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0", file]).stdout.toString().trim().split("\n").map(parseFloat).sort((a, b) => a - b);
  const [a, b] = [times(f), times(r.video)];
  expect(b.length).toBe(a.length);
  expect(Math.max(...a.map((t, i) => Math.abs(t - b[i]!)))).toBeLessThan(0.05);
}, 60_000);

test("no internet: waits, then carries on by itself", async () => {
  const f = await video("offline.mp4", "320x180");
  let n = 0;
  fakeAI("hi", () => { if (n++ < 1) throw new TypeError("Unable to connect"); return undefined; });
  const seen: Progress[] = [];
  await make(f, "hi", (p) => seen.push(p));
  expect(seen.some((p) => p.detail?.startsWith("Waiting for the internet"))).toBe(true);
}, 30_000);

test("captions in the wrong script are refused", () => {
  const ml = LANGUAGES.find((l) => l.code === "ml")!, hi = LANGUAGES.find((l) => l.code === "hi")!, ur = LANGUAGES.find((l) => l.code === "ur")!;
  expect(rightScript("नमस्कारं കൂട്ടുകാരെ", ml)).toBe(false);
  expect(rightScript("നമസ്കാരം WhatsApp 2026।", ml)).toBe(true);
  expect(rightScript(SAY.hi!, hi)).toBe(true);
  expect(rightScript(SAY.ur!, ur)).toBe(true);
  for (const l of LANGUAGES) expect(rightScript(l.native, l)).toBe(true);
});

test("a silent model does not hold things up", async () => {
  const f = await video("silent.mp4", "320x180");
  fakeAI("ml");
  const quick = globalThis.fetch;
  globalThis.fetch = ((url: any, init: any) => (/gemini-3\.[86]-flash:/.test(String(url)) ? new Promise((_, no) => init.signal.addEventListener("abort", () => no(init.signal.reason))) : quick(url, init))) as any;
  const r = await make(f, "ml");
  expect(await Bun.file(r.srt).text()).toContain("മീൻ");
}, 20_000);

test("a folder that exists is used, even when Windows refuses to make it (OneDrive)", async () => {
  const refuse = async () => { throw Object.assign(new Error("EEXIST"), { code: "EEXIST" }); };
  const there = join(dir, "onedrive");
  await mkdir(there, { recursive: true });
  await ensureFolder(there, refuse);
  await expect(ensureFolder(join(dir, "nowhere"), refuse)).rejects.toThrow("cannot be used");
});

test("a caption look is always readable, and lands where it was put", () => {
  const ml = LANGUAGES.find((l) => l.code === "ml")!;
  expect(tidyLook({ x: 9, y: -3, size: 99, color: "red;}", back: "x" as any })).toEqual({ x: 0.7, y: 0.14, size: 2, color: "#ffffff", back: "outline" });
  expect(tidyLook(null)).toEqual(LOOK);
  const ass = toAss([{ text: "x", start: 0, end: 1 }], 1000, 500, ml, { x: 0.4, y: 0.5, size: 2, color: "#ffe14d", back: "box" });
  expect(ass).toContain("&H004DE1FF"); // blue, green, red
  expect(ass).toMatch(/,3,12\.4,0,2,30,230,250,-1/); // a box; centred on 400 of 1000; 250 up from the bottom
  expect(maxLetters(1000, 500, ml, { ...LOOK, size: 2 })).toBe(24);
});
