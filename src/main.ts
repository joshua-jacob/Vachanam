import { mkdirSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { PlainError, WaitError } from "./gemini";
import { LANGUAGES } from "./languages";
import { makeCaptions, type Progress, type Result, type Tools } from "./pipeline";
import { onBattery, openFile, openWifi, openWindow, pickFolder, pickVideo, reopenAfterRestart, showInFolder, stayAwake, videosFolder, WIN } from "./platform";
import { findUpdate, installUpdate } from "./update";
import page from "./ui.html" with { type: "text" };
import { VERSION } from "./version";

const PORT = Number(process.env.CAPTIONS_PORT ?? 47811);
const ORIGIN = `http://127.0.0.1:${PORT}`;
/** Installed: beside the exe. Development: the project, with Homebrew's ffmpeg. */
const ROOT = WIN ? dirname(process.execPath) : join(import.meta.dir, "..");
const DATA = process.env.CAPTIONS_DATA ?? (WIN ? join(process.env.LOCALAPPDATA ?? homedir(), "VideoCaptionsData") : join(ROOT, ".dev-data"));
const WORK = join(DATA, "work");
const TOOLS: Tools = WIN
  ? { ffmpeg: join(ROOT, "ffmpeg", "ffmpeg.exe"), ffprobe: join(ROOT, "ffmpeg", "ffprobe.exe"), fonts: join(ROOT, "fonts") }
  : { ffmpeg: "ffmpeg", ffprobe: "ffprobe", fonts: join(ROOT, "assets", "fonts") };
const VIDEO = new Set([".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v", ".3gp", ".wmv", ".mpg", ".mpeg", ".ts", ".flv"]);

mkdirSync(WORK, { recursive: true });
if (WIN) {
  // There is no console window, so what goes wrong is written where Joshua can read it.
  const log = Bun.file(join(DATA, "log.txt")).writer();
  const write = (...a: unknown[]) => {
    log.write(`${new Date().toISOString()} ${a.map((x) => (x instanceof Error ? x.stack : typeof x === "string" ? x : JSON.stringify(x))).join(" ")}\n`);
    log.flush();
  };
  console.log = console.error = write;
}

// A second click on the desktop icon just brings the window back.
if (!process.argv.includes("--updated")) {
  const running = await fetch(`${ORIGIN}/api/state`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);
  if (running) {
    openWindow(ORIGIN);
    await Bun.sleep(1500);
    process.exit(0);
  }
}

type Config = { geminiKey?: string; updateSources?: string[]; updateKey?: string };
type Settings = { input: string; output: string; lang?: string };
const loadJson = async (f: string) => ((await Bun.file(f).exists()) ? Bun.file(f).json().catch(() => ({})) : {});
const config: Config = await loadJson(join(DATA, "config.json"));
const settingsFile = join(DATA, "settings.json");
const saved: Partial<Settings> = await loadJson(settingsFile);
const input = saved.input ?? (await videosFolder());
const settings: Settings = { ...saved, input, output: saved.output ?? join(input, "Captions") };
const saveSettings = async () => {
  await Bun.write(settingsFile + ".tmp", JSON.stringify(settings, null, 2));
  await rename(settingsFile + ".tmp", settingsFile);
};

type Job = { file: string; lang: string; state: "working" | "done" | "failed"; progress: Progress; result?: Result; error?: string; waiting?: string; since: number; stop: AbortController };
let job: Job | null = null;
let update: Awaited<ReturnType<typeof findUpdate>> = null;
let updating: { percent: number; error?: string } | null = null;
let seen = Date.now();
let battery = false;

/** Can we reach the AI? Any answer at all counts, so this is a real test and not just "Wi-Fi is on". */
let online = true;
const NET = process.env.CAPTIONS_NET_URL ?? "https://generativelanguage.googleapis.com/";
void (async () => {
  for (let missed = 0; ; ) {
    const ok = await fetch(NET, { method: "HEAD", signal: AbortSignal.timeout(6000) }).then(() => true, () => false);
    missed = ok ? 0 : missed + 1;
    // Two misses in a row: one slow answer is not worth worrying him about.
    online = missed < 2;
    await Bun.sleep(ok ? 10_000 : 2000);
  }
})();

// The job is written down, so closing the lid, a flat battery or a restart never loses it.
const jobFile = join(DATA, "job.json");
const remember = async () => {
  if (!job) return rm(jobFile, { force: true });
  const { file, lang, state, result, error } = job;
  await Bun.write(jobFile + ".tmp", JSON.stringify({ file, lang, state, result, error }));
  await rename(jobFile + ".tmp", jobFile);
};

async function start(file: string, code: string) {
  const lang = LANGUAGES.find((l) => l.code === code);
  if (!lang) throw new PlainError("Please choose a language.");
  if (job?.state === "working") throw new PlainError("Another video is still being made. Please wait for it to finish.");
  if (updating && !updating.error) throw new PlainError("The app is updating. Please wait a moment.");
  const me: Job = { file, lang: code, state: "working", progress: { step: 1, percent: 0, message: "Starting" }, since: Date.now(), stop: new AbortController() };
  job = me;
  settings.lang = code;
  await saveSettings();
  await remember();
  await reopenAfterRestart(true).catch(() => {});
  const sleepAgain = await stayAwake();
  const watchPower = setInterval(async () => (battery = await onBattery()), 5000);
  battery = await onBattery();
  try {
    if (!config.geminiKey) throw new PlainError("The AI key is missing. Please ask Joshua to add it.");
    for (;;) {
      try {
        me.result = await makeCaptions({ file, lang, outDir: settings.output, workRoot: WORK, key: config.geminiKey, tools: TOOLS, signal: me.stop.signal, report: (p) => ((me.progress = p), (me.waiting = undefined)) });
        break;
      } catch (e) {
        if (!(e instanceof WaitError)) throw e;
        me.waiting = e.message;
        const until = Date.now() + e.minutes * 60_000;
        // Short naps against the real clock, so time spent asleep counts too.
        while (Date.now() < until) {
          await Bun.sleep(1000);
          me.stop.signal.throwIfAborted();
        }
      }
    }
    me.state = "done";
  } catch (e) {
    if (me.stop.signal.aborted) {
      if (job === me) job = null;
    } else {
      console.error("Job failed", e);
      me.state = "failed";
      me.error = e instanceof PlainError ? e.message : "Something went wrong. Press Try again. If it happens again, tell Joshua.";
    }
  } finally {
    sleepAgain();
    clearInterval(watchPower);
    await remember().catch((e) => console.error(e));
    await reopenAfterRestart(false).catch(() => {});
    // He may have closed the window long ago: bring it back to say how it went.
    if (job === me && Date.now() - seen > 90_000 && !process.env.CAPTIONS_NO_WINDOW) openWindow(ORIGIN);
  }
}

async function videos() {
  const names = await readdir(settings.input).catch(() => null);
  if (!names) return { missing: true, list: [] };
  const list = [];
  for (const n of names) {
    if (n.startsWith(".") || !VIDEO.has(extname(n).toLowerCase())) continue;
    const s = await stat(join(settings.input, n)).catch(() => null);
    if (s?.isFile()) list.push({ path: join(settings.input, n), name: basename(n, extname(n)), at: s.mtimeMs });
  }
  return { missing: false, list: list.sort((a, b) => b.at - a.at).slice(0, 60) };
}

let thumbs = Promise.resolve();
async function thumb(path: string) {
  const s = await stat(path);
  const out = join(DATA, "thumbs", new Bun.CryptoHasher("sha256").update(`${path}|${s.size}|${s.mtimeMs}`).digest("hex").slice(0, 24) + ".jpg");
  if (!(await Bun.file(out).exists())) {
    await mkdir(dirname(out), { recursive: true });
    // One at a time: sixty at once would freeze a small laptop.
    const mine = thumbs.then(async () => {
      for (const at of ["2", "0"]) {
        await Bun.spawn([TOOLS.ffmpeg, "-v", "error", "-y", "-ss", at, "-i", path, "-frames:v", "1", "-vf", "scale=480:-2", out], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true }).exited;
        if (await Bun.file(out).exists()) return;
      }
    });
    thumbs = mine.catch(() => {});
    await mine;
  }
  return Bun.file(out);
}

const checkUpdate = async () => {
  if (config.updateSources && config.updateKey) update = await findUpdate(config.updateSources, config.updateKey, VERSION);
};

const state = () => ({
  version: VERSION,
  online,
  settings,
  languages: LANGUAGES.map(({ code, name, native, also }) => ({ code, name, native, also })),
  job: job && { file: job.file, name: basename(job.file, extname(job.file)), lang: job.lang, state: job.state, progress: job.progress, waiting: job.waiting, since: job.since, battery: battery && job.state === "working", error: job.error, result: job.result },
  update: update && { version: update.manifest.version, notes: update.manifest.notes },
  updating,
});

async function api(req: Request, url: URL): Promise<Response> {
  const path = url.pathname.slice(5);
  if (req.method === "GET") {
    if (path === "state") return Response.json(state());
    if (path === "videos") return Response.json(await videos());
    if (path === "thumb") return new Response(await thumb(url.searchParams.get("path") ?? ""), { headers: { "Cache-Control": "max-age=86400" } });
    return new Response(null, { status: 404 });
  }
  if (path === "drop") {
    // A dropped file arrives without its location, so a copy is kept while we work on it.
    const name = basename((url.searchParams.get("name") ?? "video.mp4").replace(/\\/g, "/")).replace(/[<>:"|?*\x00-\x1f]/g, "_");
    if (!VIDEO.has(extname(name).toLowerCase())) throw new PlainError("That is not a video. Please choose a video file.");
    const dir = join(DATA, "dropped", crypto.randomUUID());
    await mkdir(dir, { recursive: true });
    const w = Bun.file(join(dir, name)).writer();
    if (req.body) for await (const c of req.body) await w.write(c);
    await w.end();
    return Response.json({ path: join(dir, name), name: basename(name, extname(name)) });
  }
  const body = (await req.json().catch(() => ({}))) as Record<string, string>;
  switch (path) {
    case "pick": {
      const file = await pickVideo(settings.input);
      return Response.json(file ? { path: file, name: basename(file, extname(file)) } : {});
    }
    case "folder": {
      const which = body.which === "output" ? "output" : "input";
      const dir = await pickFolder(settings[which], which === "input" ? "Where are your videos?" : "Where should finished videos go?");
      if (dir) {
        settings[which] = dir;
        await saveSettings();
      }
      return Response.json(state());
    }
    case "start":
      void start(body.path ?? "", body.lang ?? "").catch((e) => console.error(e));
      return Response.json({});
    case "cancel":
      job?.stop.abort();
      return Response.json({});
    case "clear":
      if (job && job.state !== "working") {
        job = null;
        await remember();
      }
      return Response.json({});
    case "wifi":
      openWifi();
      return Response.json({});
    case "watch":
      if (job?.result) openFile(job.result.video);
      return Response.json({});
    case "reveal":
      if (job?.result) showInFolder(job.result.video);
      return Response.json({});
    case "update": {
      if (job?.state === "working") throw new PlainError("Please wait for your video to finish, then update.");
      if (!update || (updating && !updating.error)) return Response.json({});
      const now = (updating = { percent: 0 } as { percent: number; error?: string });
      const { source, manifest } = update;
      void installUpdate(source, manifest, ROOT, (n) => (now.percent = n)).then(
        () => {
          if (!WIN) return;
          server.stop(true);
          Bun.spawn([join(ROOT, "VideoCaptions.exe"), "--updated"], { stdio: ["ignore", "ignore", "ignore"] }).unref();
          setTimeout(() => process.exit(0), 500);
        },
        (e) => {
          console.error("Update failed", e);
          now.error = "The update did not finish. Your app still works as before. You can try again later.";
        },
      );
      return Response.json({});
    }
  }
  return new Response(null, { status: 404 });
}

const listen = () =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: PORT,
    idleTimeout: 0,
    maxRequestBodySize: 50 * 1024 ** 3,
    async fetch(req) {
      const url = new URL(req.url);
      // Only our own window may talk to this: other websites open in the browser may not.
      const origin = req.headers.get("origin");
      if (req.headers.get("host") !== `127.0.0.1:${PORT}` || (origin && origin !== ORIGIN) || (req.method !== "GET" && origin !== ORIGIN))
        return new Response(null, { status: 403 });
      seen = Date.now();
      if (url.pathname === "/") void checkUpdate();
      if (url.pathname === "/") return new Response(page as unknown as string, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
      if (!url.pathname.startsWith("/api/")) return new Response(null, { status: 404 });
      try {
        return await api(req, url);
      } catch (e) {
        if (!(e instanceof PlainError)) console.error(url.pathname, e);
        return Response.json({ error: e instanceof PlainError ? e.message : "Something went wrong. Please try again." }, { status: 400 });
      }
    },
  });

let server!: ReturnType<typeof listen>;
for (let i = 0; ; i++) {
  try {
    server = listen();
    break;
  } catch (e) {
    if (i > 20) throw e;
    await Bun.sleep(500);
  }
}
if (!process.argv.includes("--updated") && !process.env.CAPTIONS_NO_WINDOW) openWindow(ORIGIN);

// Pick up whatever was going on when the app last stopped.
const last = await loadJson(jobFile);
if (last.file && !job) {
  if (last.state === "working") void start(last.file, last.lang).catch((e) => console.error(e));
  else job = { ...last, progress: { step: 4, percent: 100, message: "" }, since: Date.now(), stop: new AbortController() };
}

void checkUpdate();
setInterval(checkUpdate, 30 * 60_000);

// Close by ourselves once the window is gone and no video is being made.
setInterval(() => {
  if (job?.state !== "working" && !(updating && !updating.error) && Date.now() - seen > 30 * 60_000) process.exit(0);
}, 30_000);

// Tidy: old working files after two weeks, and what the last update replaced.
void (async () => {
  for (const dir of [WORK, join(DATA, "dropped"), join(DATA, "thumbs")])
    for (const n of await readdir(dir).catch(() => [])) {
      const s = await stat(join(dir, n)).catch(() => null);
      if (s && Date.now() - s.mtimeMs > 14 * 86400_000) await rm(join(dir, n), { recursive: true, force: true });
    }
  if (!WIN) return;
  await Bun.sleep(5000);
  for (const dir of [ROOT, join(ROOT, "ffmpeg"), join(ROOT, "fonts")])
    for (const n of await readdir(dir).catch(() => [])) if (n.endsWith(".old")) await rm(join(dir, n), { force: true }).catch(() => {});
})();
