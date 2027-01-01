import { mkdirSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { checkKey, PlainError, WaitError } from "./gemini";
import { LANGUAGES } from "./languages";
import { tidyLook, type Look } from "./captions";
import { BIBLE_LANGUAGES, makeBible } from "./bible";
import { heard, native } from "./android/native";
import { ensureFolder, howLong, makeCaptions, type Progress, type Result, type Tools } from "./pipeline";
import { ANDROID, deviceName, installApp, keepVideo, makeReport, onBattery, openFile, openFolder, openWifi, openWindow, pickFolder, pickVideo, renameShortcuts, reopenAfterRestart, showInFolder, stayAwake, videosFolder, WIN } from "./platform";
import { makeGiver } from "./give";
import { ANDROID_APP, PUBLIC_KEY, SOURCE } from "./source";
import { findUpdate, installUpdate } from "./update";
import qrcode from "qrcode-generator";
import { makeSharing, type Camera, type Command } from "./share";
import { aboutVideo, download, youtubeId } from "./youtube";
import page from "./ui/index.html" with { type: "text" };
import css from "./ui/style.css" with { type: "text" };
import appJs from "./ui/app.txt" with { type: "text" };
import lookJs from "./ui/look.txt" with { type: "text" };
import bibleJs from "./ui/bible.txt" with { type: "text" };
import shareJs from "./ui/share.txt" with { type: "text" };
import reportScript from "./report.ps1" with { type: "text" };
import logo from "../assets/logo.svg" with { type: "text" };
import { VERSION } from "./version";
import { web } from "./web";

const PORT = Number(process.env.CAPTIONS_PORT ?? 47811);
const ORIGIN = `http://127.0.0.1:${PORT}`;
/** Installed: beside the exe. Development: the project, with Homebrew's ffmpeg. */
const ROOT = ANDROID ? process.env.VACHANAM_ROOT! : WIN ? dirname(process.execPath) : join(import.meta.dir, "..");
const DATA = process.env.CAPTIONS_DATA ?? (WIN ? join(process.env.LOCALAPPDATA ?? homedir(), "VideoCaptionsData") : join(ROOT, ".dev-data"));
const WORK = join(DATA, "work");
const LIB = process.env.VACHANAM_LIB ?? "";
const TOOLS: Tools = ANDROID
  ? { ffmpeg: join(LIB, "libffmpeg.so"), ffprobe: join(LIB, "libffprobe.so"), fonts: join(ROOT, "fonts") }
  : WIN
    ? { ffmpeg: join(ROOT, "ffmpeg", "ffmpeg.exe"), ffprobe: join(ROOT, "ffmpeg", "ffprobe.exe"), fonts: join(ROOT, "fonts") }
    : { ffmpeg: "ffmpeg", ffprobe: "ffprobe", fonts: join(ROOT, "assets", "fonts") };
const VIDEO = new Set([".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v", ".3gp", ".wmv", ".mpg", ".mpeg", ".ts", ".flv"]);

const DEV = ANDROID ? ROOT : join(ROOT, "assets");
const YT = ANDROID
  ? { tool: join(ROOT, "yt-dlp"), run: join(LIB, "libpython.so"), js: "", js2: join(LIB, "libqjs.so"), ffmpeg: join(LIB, "libffmpeg.so") }
  : WIN
    ? { tool: join(ROOT, "tools", "yt-dlp.exe"), js: process.execPath, js2: join(ROOT, "tools", "qjs.exe"), ffmpeg: join(ROOT, "ffmpeg") }
    : { tool: process.env.CAPTIONS_YTDLP ?? "yt-dlp", js: process.execPath, ffmpeg: "/opt/homebrew/bin" };

mkdirSync(WORK, { recursive: true });
if (WIN || ANDROID) {
  // There is no console window, so what goes wrong is written where Joshua can read it.
  const log = Bun.file(join(DATA, "log.txt")).writer();
  const write = (...a: unknown[]) => {
    log.write(`${new Date().toISOString()} ${a.map((x) => (x instanceof Error ? x.stack : typeof x === "string" ? x : JSON.stringify(x))).join(" ")}\n`);
    log.flush();
  };
  console.log = console.error = write;
}

// One stray error must never close the app in the middle of a video or a meeting.
process.on("unhandledRejection", (e) => console.error("Unhandled", e));
process.on("uncaughtException", (e) => console.error("Uncaught", e));

// A second click on the desktop icon just brings the window back.
if (!ANDROID && !process.argv.includes("--updated")) {
  const running = await fetch(`${ORIGIN}/api/state`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);
  if (running) {
    openWindow(ORIGIN);
    await Bun.sleep(1500);
    process.exit(0);
  }
}

type Config = { geminiKey?: string; bibleKey?: string; updateSources?: string[]; updateKey?: string };
type Settings = { input: string; output: string; lang?: string; bible?: string; look?: Look; cleanSound?: boolean };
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

// Stopped from the notification, or by Android itself.
heard.camera = (c) => sharing.cameraIs(c as Camera);
heard.capture = (on) => void (on || (sharing.busy && sharing.setMode(null)));

const bible = makeBible({ dir: WIN ? join(ROOT, "bibles") : join(DEV, "bibles"), cache: join(DATA, "nkjv"), key: () => config.bibleKey });
const giveApk = makeGiver(join(DATA, "android"), process.env.CAPTIONS_SOURCE ?? SOURCE);
const sharing = makeSharing({ file: join(DATA, "sharing.json"), name: deviceName(), kind: ANDROID ? "android" : "laptop", onMode: (m, camera) => ANDROID && void native(camera ? "camera" : "capture", { on: m === "share" }).then((ok) => ok || sharing.setMode(null)), control: (c) => void native("control", c), needKey: () => ANDROID && void native("key"), fixed: process.env.CAPTIONS_SHARE?.split(","), port: Number(process.env.CAPTIONS_SHARE_PORT) || undefined });

type Job = { file: string; link?: string; title: string; lang: string; look?: Look; cleanSound?: boolean; state: "working" | "done" | "failed"; progress: Omit<Progress, "step"> & { step: number }; result?: Result; error?: string; waiting?: string; since: number; stop: AbortController };
let job: Job | null = null;
let update: Awaited<ReturnType<typeof findUpdate>> = null;
let updating: { percent: number; error?: string } | null = null;
let seen = Date.now();
/** A file or folder window is open. Never two, however often the button is pressed. */
let dialog = false;
let battery = false;

/** Any answer from any of these means there is internet. One of them failing says nothing about the Wi-Fi. */
let online = true;
let netError = "";
const NETS = process.env.CAPTIONS_NET_URL ? [process.env.CAPTIONS_NET_URL] : ["https://generativelanguage.googleapis.com/", "https://www.gstatic.com/generate_204", "http://www.msftconnecttest.com/connecttest.txt"];
void (async () => {
  for (let missed = 0; ; ) {
    const errors: string[] = [];
    let ok = false;
    for (const u of NETS) {
      ok = await web(u, { seconds: 8 }).then(() => true, (e) => (errors.push(`${new URL(u).host}: ${e?.name} ${e?.message}`), false));
      if (ok) break;
    }
    missed = ok ? 0 : missed + 1;
    if (missed === 2) console.error("No internet:", (netError = errors.join(" | ")));
    if (ok && !online) console.log("Internet is back");
    online = missed < 2;
    await Bun.sleep(ok ? 15_000 : 2000);
  }
})();

// The job is written down, so closing the lid, a flat battery or a restart never loses it.
const jobFile = join(DATA, "job.json");
const remember = async () => {
  if (!job) return rm(jobFile, { force: true });
  const { file, link, title, lang, look, cleanSound, state, result, error } = job;
  await Bun.write(jobFile + ".tmp", JSON.stringify({ file, link, title, lang, look, cleanSound, state, result, error }));
  await rename(jobFile + ".tmp", jobFile);
};

async function start(from: { file?: string; link?: string; title?: string; look?: Look; cleanSound?: boolean }, code: string) {
  const lang = LANGUAGES.find((l) => l.code === code);
  if (!lang) throw new PlainError("Please choose a language.");
  if (job?.state === "working") throw new PlainError("Another video is still being made. Please wait for it to finish.");
  if (updating && !updating.error) throw new PlainError("The app is updating. Please wait a moment.");
  const link = from.link ? (youtubeId(from.link) ?? undefined) : undefined;
  if (!link && !from.file) throw new PlainError("Please choose a video first.");
  const me: Job = { file: from.file ?? "", link, title: from.title || (from.file ? basename(from.file, extname(from.file)) : "YouTube video"), lang: code, look: tidyLook(from.look ?? settings.look), cleanSound: from.cleanSound ?? !!settings.cleanSound, state: "working", progress: { step: 1, percent: 0, message: "Starting" }, since: Date.now(), stop: new AbortController() };
  job = me;
  settings.lang = code;
  await saveSettings();
  await remember();
  await reopenAfterRestart(true).catch(() => {});
  const sleepAgain = await stayAwake();
  const watchPower = setInterval(async () => {
    battery = await onBattery();
    if (ANDROID) void native("progress", { title: me.title, percent: Math.floor(me.progress.percent) });
  }, 5000);
  battery = await onBattery();
  try {
    if (!config.geminiKey) throw new PlainError("The AI key is missing. Open Settings to add it, or ask Joshua.");
    for (;;) {
      try {
        // A link has one extra step in front, which gets the first quarter of the bar.
        const share = link ? 25 : 0;
        if (link)
          me.file = await download(link, { ...YT, dir: join(WORK, "youtube"), toolDir: join(DATA, "tools"), signal: me.stop.signal,
            report: (p, detail, left) => { me.progress = { step: 1, percent: (p * share) / 100, message: "Downloading from YouTube", detail, left: left && `download: ${left}` }; me.waiting = undefined; } }, howLong);
        me.result = await makeCaptions({ file: me.file, lang, outDir: settings.output, workRoot: WORK, key: config.geminiKey, tools: TOOLS, signal: me.stop.signal, look: me.look, cleanSound: me.cleanSound,
          report: (p) => { me.progress = { ...p, step: p.step + (link ? 1 : 0), percent: share + (p.percent * (100 - share)) / 100 }; me.waiting = undefined; } });
        me.result.video = await keepVideo(me.result.video);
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
    if (ANDROID && job === me) void native("finished", { title: me.title, ok: me.state === "done" });
    // He may have closed the window long ago: bring it back to say how it went.
    if (job === me && Date.now() - seen > 90_000 && !process.env.CAPTIONS_NO_WINDOW) openWindow(ORIGIN);
  }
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
  update = await findUpdate([process.env.CAPTIONS_SOURCE ?? SOURCE, ...(config.updateSources ?? [])], PUBLIC_KEY, VERSION, ANDROID ? "latest-android.json" : "latest.json");
};

const state = () => ({
  version: VERSION,
  platform: ANDROID ? "android" : "laptop",
  online,
  netError: online ? "" : netError,
  settings,
  bibles: BIBLE_LANGUAGES,
  keys: { ai: !!config.geminiKey, bible: !!config.bibleKey },
  languages: LANGUAGES.map(({ code, name, native, also, font }) => ({ code, name, native, also, font })),
  job: job && { file: job.file, name: job.title, link: job.link && `https://youtu.be/${job.link}`, steps: job.link ? 5 : 4, lang: job.lang, state: job.state, progress: job.progress, waiting: job.waiting, since: job.since, battery: battery && job.state === "working", error: job.error, result: job.result },
  update: update && { version: update.manifest.version, notes: update.manifest.notes },
  updating,
});

async function api(req: Request, url: URL): Promise<Response> {
  const path = url.pathname.slice(5);
  if (req.method === "GET") {
    if (path === "state") return Response.json(state());
    const q = (k: string) => url.searchParams.get(k) ?? "";
    if (path === "bible/books") return Response.json(await bible.books(q("lang")));
    if (path === "bible/find") return Response.json(await bible.find(q("q").slice(0, 200), q("lang")));
    if (path === "bible/chapter") return Response.json(await bible.chapter(q("book"), Number(q("chapter")), q("lang")));
    if (path === "phone") return Response.json(q("from") === "here" ? await giveApk() : { url: `${SOURCE}/${ANDROID_APP}` });
    if (path === "phone/qr") {
      const code = qrcode(0, "M");
      code.addData(q("at").slice(0, 300));
      code.make();
      return new Response(code.createSvgTag({ cellSize: 6, margin: 12, scalable: true }), { headers: { "Content-Type": "image/svg+xml" } });
    }
    if (path === "devices") return Response.json(await sharing.devices());
    if (path === "share/state") return Response.json(await sharing.state());
    if (path === "share/watch") {
      const body = sharing.watch(req.signal);
      return body ? new Response(body, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } }) : new Response(null, { status: 404 });
    }
    return new Response(null, { status: 404 });
  }
  if (path === "share/frames") {
    let now = { stop: true, key: false };
    if (req.body) for await (const c of req.body) now = sharing.frames(c);
    return Response.json(now);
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
      if (dialog) return Response.json({});
      dialog = true;
      const file = await pickVideo(settings.input).finally(() => (dialog = false));
      if (file) {
        // Next time, start looking where he last found one.
        settings.input = dirname(file);
        await saveSettings();
      }
      return Response.json(file ? { path: file, name: basename(file, extname(file)) } : {});
    }
    case "folder": {
      if (dialog) return Response.json(state());
      dialog = true;
      const dir = await pickFolder(settings.output, "Where should finished videos go?").finally(() => (dialog = false));
      if (dir) {
        settings.output = dir;
        await saveSettings();
      }
      return Response.json(state());
    }
    case "open-output":
      await ensureFolder(settings.output);
      openFolder(settings.output);
      return Response.json({});
    case "link": {
      const id = youtubeId(body.link ?? "");
      if (!id) throw new PlainError("That is not a YouTube video link. In YouTube press Share, then Copy link, and paste it here.");
      return Response.json({ link: `https://youtu.be/${id}`, id, name: await aboutVideo(id), tall: /\/shorts\//.test(body.link ?? "") });
    }
    case "bible-language":
      if (BIBLE_LANGUAGES.some((l) => l.code === body.lang)) {
        settings.bible = body.lang;
        await saveSettings();
      }
      return Response.json({});
    case "look": {
      const b = body as { look?: Look; cleanSound?: unknown };
      if (b.look) settings.look = tidyLook(b.look);
      if (typeof b.cleanSound === "boolean") settings.cleanSound = b.cleanSound;
      await saveSettings();
      return Response.json({});
    }
    case "key": {
      // Tried first, so a wrong paste never replaces a key that works. Kept on this computer only, and never sent back to the screen.
      const key = (body.key ?? "").trim(), which = body.which === "bible" ? "bibleKey" : "geminiKey";
      if (!/^[\x21-\x7e]{10,300}$/.test(key)) throw new PlainError("That does not look like a key. Copy it again and paste it here.");
      await (which === "bibleKey" ? bible.checkKey(key) : checkKey(key));
      config[which] = key;
      const file = join(DATA, "config.json");
      await Bun.write(file + ".tmp", JSON.stringify(config, null, 2));
      await rename(file + ".tmp", file);
      return Response.json(state());
    }
    case "forget":
      await sharing.forget(body.id ?? "");
      return Response.json(await sharing.devices());
    case "report": {
      const file = await makeReport(reportScript as unknown as string);
      showInFolder(file);
      return Response.json({ file });
    }
    case "share/mode":
      await sharing.setMode(body.mode === "share" || body.mode === "mirror" ? body.mode : null, ANDROID && !!body.camera);
      return Response.json({});
    case "share/camera":
      return Response.json((await sharing.remote(body.do ? (body as unknown as Command) : undefined)) ?? {});
    case "share/pair":
      await sharing.pair(body.id ?? "", body.code ?? "");
      return Response.json({});
    case "start":
      void start({ file: body.path, link: body.link, title: body.name }, body.lang ?? "").catch((e) => console.error(e));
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
    case "clip":
      return Response.json({ text: ANDROID ? await native("clip") : "" });
    case "wifi":
      openWifi();
      return Response.json({});
    case "watch":
      if (job?.result) openFile(job.result.video);
      return Response.json({});
    case "reveal":
      if (job?.result) showInFolder(job.result.video);
      return Response.json({});
    case "check-update": {
      const answered = await web(`${process.env.CAPTIONS_SOURCE ?? SOURCE}/latest.json`, { seconds: 15 }).then((r) => r.ok, () => false);
      await checkUpdate();
      return Response.json({ answered: answered || !!update });
    }
    case "update": {
      if (job?.state === "working") throw new PlainError("Please wait for your video to finish, then update.");
      if (!update || (updating && !updating.error)) return Response.json({});
      const now = (updating = { percent: 0 } as { percent: number; error?: string });
      const { source, manifest } = update;
      void installUpdate(source, manifest, ANDROID ? join(DATA, "new") : ROOT, (n) => (now.percent = n)).then(
        async () => {
          if (ANDROID) {
            await installApp(join(DATA, "new", manifest.files[0]!.path));
            updating = null;
            return;
          }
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

/** The same letters on the little screen as in the finished video. */
const FONTS: Record<string, string> = { "Noto Sans": "NotoSans", "Noto Naskh Arabic": "NotoNaskhArabic" };
const FONT_FACES = [...new Set(LANGUAGES.map((l) => l.font))].map((f) => `@font-face{font-family:"${f}";font-weight:700;src:url(/font/${FONTS[f] ?? f.replace(/ /g, "")}.ttf)}`).join("\n");
const ASSETS: Record<string, [string, string]> = {
  "/": ["text/html", page as unknown as string],
  "/style.css": ["text/css", (css as unknown as string) + FONT_FACES],
  "/app.js": ["text/javascript", appJs as unknown as string],
  "/look.js": ["text/javascript", lookJs as unknown as string],
  "/bible.js": ["text/javascript", bibleJs as unknown as string],
  "/share.js": ["text/javascript", shareJs as unknown as string],
  "/logo.svg": ["image/svg+xml", logo as unknown as string],
};

/** On Android every app can reach this address, so the window carries a secret that only it was given. */
const DOOR = process.env.VACHANAM_DOOR;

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
      if (DOOR) {
        if (url.searchParams.get("k") === DOOR && url.pathname === "/") return new Response(null, { status: 302, headers: { Location: "/", "Set-Cookie": `k=${DOOR}; HttpOnly; SameSite=Strict; Path=/` } });
        if (!(req.headers.get("cookie") ?? "").split(/; */).includes(`k=${DOOR}`)) return new Response(null, { status: 403 });
      }
      seen = Date.now();
      if (url.pathname === "/") void checkUpdate();
      const asset = ASSETS[url.pathname];
      if (asset) return new Response(asset[1], { headers: { "Content-Type": `${asset[0]}; charset=utf-8`, "Cache-Control": "no-store" } });
      const font = /^\/font\/(Noto\w+)\.ttf$/.exec(url.pathname)?.[1];
      if (font) return new Response(Bun.file(join(TOOLS.fonts, `${font}.ttf`)), { headers: { "Content-Type": "font/ttf", "Cache-Control": "max-age=86400" } });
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
    if (i > 20) {
      console.error("Could not start", e);
      process.exit(1);
    }
    await Bun.sleep(500);
  }
}
if (!process.argv.includes("--updated") && !process.env.CAPTIONS_NO_WINDOW) openWindow(ORIGIN);

// Pick up whatever was going on when the app last stopped.
const last = await loadJson(jobFile);
if ((last.file || last.link) && !job) {
  if (last.state === "working") void start({ file: last.link ? undefined : last.file, link: last.link && `https://youtu.be/${last.link}`, title: last.title, look: last.look, cleanSound: last.cleanSound }, last.lang).catch((e) => console.error(e));
  else job = { title: basename(last.file, extname(last.file)), ...last, progress: { step: 4, percent: 100, message: "" }, since: Date.now(), stop: new AbortController() };
}

// Have the Bible open already by the time he presses it.
setTimeout(() => void bible.books(settings.bible ?? "ml").catch(() => {}), 2500);

void checkUpdate();
setInterval(checkUpdate, 30 * 60_000);

// Close by ourselves once the window is gone and no video is being made.
setInterval(() => {
  if (!ANDROID && job?.state !== "working" && !sharing.busy && !(updating && !updating.error) && Date.now() - seen > 30 * 60_000) process.exit(0);
}, 30_000);

// Tidy: old working files after two weeks, and what the last update replaced.
void (async () => {
  for (const dir of [WORK, join(DATA, "dropped"), join(DATA, "thumbs")])
    for (const n of await readdir(dir).catch(() => [])) {
      const s = await stat(join(dir, n)).catch(() => null);
      if (s && Date.now() - s.mtimeMs > 14 * 86400_000) await rm(join(dir, n), { recursive: true, force: true });
    }
  if (!WIN) return;
  await renameShortcuts(ROOT);
  await Bun.sleep(5000);
  for (const dir of [ROOT, join(ROOT, "ffmpeg"), join(ROOT, "fonts")])
    for (const n of await readdir(dir).catch(() => [])) if (n.endsWith(".old")) await rm(join(dir, n), { force: true }).catch(() => {});
})();
