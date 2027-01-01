import { mkdir, readdir, rename, rm, stat, statfs } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { BETTER, cleaner, measure, score, unclear, type Heard, type Sound } from "./sound";
import { cuesFromSpeech, cuesFromTranslation, maxLetters, toAss, toSentences, toSrt, LOOK, type Look, type Word } from "./captions";
import { PlainError, transcribe, translate } from "./gemini";
import type { Language } from "./languages";
import { ANDROID } from "./platform";

export type Tools = { ffmpeg: string; ffprobe: string; fonts: string };
export type Progress = { step: 1 | 2 | 3 | 4; percent: number; message: string; detail?: string; left?: string };
export type Result = { video: string; srt: string; captions: number; cleaned?: number; hard?: boolean };

const CHUNK = 600;
const BATCH = 120;
/** The new video is made and saved in pieces this long, so an interruption costs two minutes at most. */
const PIECE = 120;

async function run(cmd: string[], opts: { cwd?: string; signal?: AbortSignal; onLine?: (l: string) => void } = {}) {
  const p = Bun.spawn(cmd, { cwd: opts.cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
  const kill = () => p.kill();
  opts.signal?.addEventListener("abort", kill, { once: true });
  const errText = new Response(p.stderr).text();
  let out = "";
  let buf = "";
  const dec = new TextDecoder();
  for await (const part of p.stdout) {
    const s = dec.decode(part, { stream: true });
    if (!opts.onLine) out += s;
    else {
      buf += s;
      const lines = buf.split("\n");
      buf = lines.pop()!;
      lines.forEach(opts.onLine);
    }
  }
  const code = await p.exited;
  const err = await errText;
  opts.signal?.removeEventListener("abort", kill);
  opts.signal?.throwIfAborted();
  return { code, out, err };
}

export async function probe(t: Tools, file: string) {
  const r = await run([t.ffprobe, "-v", "error", "-show_format", "-show_streams", "-of", "json", file]);
  if (r.code) throw new PlainError("This file could not be opened as a video. Please choose a different one.");
  const j = JSON.parse(r.out);
  const v = j.streams.find((s: any) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const a = j.streams.find((s: any) => s.codec_type === "audio");
  if (!v) throw new PlainError("There is no picture in this file. Please choose a video.");
  if (!a) throw new PlainError("This video has no sound, so there is nothing to caption.");
  const turn = Math.abs(Number(v.side_data_list?.find((s: any) => s.rotation !== undefined)?.rotation ?? 0)) % 180 === 90;
  let [w, h] = turn ? [v.height, v.width] : [v.width, v.height];
  const shrink = Math.min(1, 1920 / Math.max(w, h));
  [w, h] = [w, h].map((n: number) => Math.max(2, Math.round((n * shrink) / 2) * 2)) as [number, number];
  return { duration: Number(j.format.duration), w: w as number, h: h as number, aac: a.codec_name === "aac" };
}

/** Cut points about ten minutes apart, moved to the nearest pause so no word is cut in half. */
export function cutPoints(duration: number, pauses: number[]) {
  const cuts = [0];
  while (duration - cuts.at(-1)! > CHUNK * 1.25) {
    const want = cuts.at(-1)! + CHUNK;
    const near = pauses.filter((p) => Math.abs(p - want) < 60).sort((a, b) => Math.abs(a - want) - Math.abs(b - want))[0];
    cuts.push(near ?? want);
  }
  return [...cuts, duration];
}

const readJson = async (f: string) => ((await Bun.file(f).exists()) ? Bun.file(f).json().catch(() => null) : null);
async function save(f: string, data: unknown) {
  await Bun.write(f + ".tmp", JSON.stringify(data));
  await rename(f + ".tmp", f);
}

let fast: Promise<boolean> | undefined;
/** Intel's video chip does this several times faster than the processor, when its driver works. */
const hasQuickSync = (t: Tools) =>
  (fast ??= run([t.ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=s=640x360:d=0.5", "-vf", "format=nv12", "-c:v", "h264_qsv", "-global_quality", "22", "-f", "null", "-"])
    .then((r) => r.code === 0, () => false));

/** OneDrive folders and drive roots exist, yet Windows still refuses to "make" them. Existing is all we need. */
export async function ensureFolder(dir: string, make: (d: string) => Promise<unknown> = (d) => mkdir(d, { recursive: true })) {
  if ((await stat(dir).catch(() => null))?.isDirectory()) return;
  try {
    await make(dir);
  } catch (e) {
    if ((await stat(dir).catch(() => null))?.isDirectory()) return;
    console.error("Output folder", dir, e);
    throw new PlainError("The folder for finished videos cannot be used. Press Choose another video, then Folders at the top, and pick a different one.");
  }
}

export const howLong = (s: number) => {
  const m = Math.round(s / 60);
  if (m < 2) return "about a minute";
  if (m < 60) return `about ${m} minutes`;
  const h = Math.floor(m / 60), rest = Math.round((m % 60) / 10) * 10;
  return `about ${h} hour${h > 1 ? "s" : ""}${rest && rest < 60 ? ` ${rest} minutes` : ""}`;
};

export async function makeCaptions(o: {
  file: string;
  lang: Language;
  outDir: string;
  workRoot: string;
  key: string;
  tools: Tools;
  signal: AbortSignal;
  look?: Look;
  /** Also put the cleaned sound in the finished video. */
  cleanSound?: boolean;
  report: (p: Progress) => void;
}): Promise<Result> {
  const look = o.look ?? LOOK;
  const { file, lang, tools, signal } = o;
  const info = await stat(file).catch(() => null);
  if (!info) throw new PlainError("The video could not be found. It may have been moved. Please choose it again.");
  const id = new Bun.CryptoHasher("sha256").update(`${file}|${info.size}|${info.mtimeMs}`).digest("hex").slice(0, 20);
  const work = join(o.workRoot, id);
  await mkdir(work, { recursive: true });

  // 1. Sound
  o.report({ step: 1, percent: 0, message: "Opening your video" });
  const meta = await probe(tools, file);
  const disk = await statfs(work).catch(() => null);
  if (disk && disk.bavail * disk.bsize < info.size * 1.5 + 5e8)
    throw new PlainError(`The computer is nearly full. Please delete some old files to free up ${Math.ceil((info.size * 1.5 + 5e8) / 1e9)} GB, then press Try again.`);

  // The bar is shared out by how long each step really takes on this computer.
  const speedFile = join(o.workRoot, "speed.json");
  const known: { sound?: number; burn?: number } = (await readJson(speedFile)) ?? {};
  const spans = Math.max(1, Math.round(meta.duration / CHUNK));
  const cost = [Math.max(2, meta.duration / (known.sound ?? 80)), 15 * spans, 25 * spans, Math.max(4, meta.duration / (known.burn ?? 3))];
  const total = cost.reduce((a, b) => a + b, 0);
  let top = 0;
  /** `done` is 0..1 of this step. The bar never moves backwards. */
  const report = (step: 1 | 2 | 3 | 4, done: number, message: string, detail?: string) => {
    const before = cost.slice(0, step - 1).reduce((a, b) => a + b, 0) + cost[step - 1]! * Math.min(1, done);
    top = Math.max(top, Math.min(99, (100 * before) / total));
    o.report({ step, percent: top, message, detail, left: known.burn || step === 4 ? howLong(total - before) : undefined });
  };
  /** While waiting for one long answer, keep the bar creeping so it never looks stuck. */
  const creeping = async <T>(step: 2 | 3, i: number, of: number, message: string, work: (onWait: (d: string) => void) => Promise<T>) => {
    const began = Date.now();
    let note = of > 1 ? `Part ${i + 1} of ${of}` : undefined;
    const show = () => report(step, (i + 0.9 * (1 - Math.exp(-(Date.now() - began) / 20_000))) / of, message, note);
    show();
    const t = setInterval(show, 1000);
    try {
      return await work((d) => { note = d; show(); });
    } finally {
      clearInterval(t);
    }
  };
  const audio = join(work, "audio.mp3");
  const cutsFile = join(work, "cuts.json");
  let cuts: number[] | null = await readJson(cutsFile);
  if (!cuts || !(await Bun.file(audio).exists())) {
    const began = Date.now();
    const r = await run(
      [tools.ffmpeg, "-hide_banner", "-y", "-i", file, "-vn", "-map", "0:a:0", "-af", "aresample=async=1:first_pts=0,silencedetect=n=-35dB:d=0.35",
        "-ac", "1", "-ar", "16000", "-b:a", "48k", "-progress", "pipe:1", "-nostats", audio],
      { signal, onLine: (l) => {
        const t = /^out_time_us=(\d+)/.exec(l);
        if (t) report(1, Number(t[1]) / 1e6 / meta.duration, "Taking the sound out of your video");
      } },
    );
    if (r.code) {
      console.error(r.err.slice(-2000));
      throw new PlainError("The sound in this video could not be read. Please try a different video.");
    }
    const starts = [...r.err.matchAll(/silence_start: ([\d.]+)/g)].map((m) => Number(m[1]));
    const ends = [...r.err.matchAll(/silence_end: ([\d.]+)/g)].map((m) => Number(m[1]));
    cuts = cutPoints(meta.duration, ends.map((e, i) => (e + (starts[i] ?? e)) / 2));
    await save(cutsFile, cuts);
    known.sound = meta.duration / Math.max(0.5, (Date.now() - began) / 1000);
    await save(speedFile, known);
  }

  // 2. Listen
  const parts = cuts.length - 1;
  const words: Word[] = [];
  const spoken: string[] = [];
  let cleaned = 0, hard = false;
  for (let i = 0; i < parts; i++) {
    const saved = join(work, `speech-${i}.json`);
    let got = await readJson(saved);
    if (!got) {
      const cut = ["-ss", String(cuts[i]), "-t", String(cuts[i + 1]! - cuts[i]!), "-i", audio];
      const listen = async (name: string, filter: string | null, message: string) => {
        const piece = join(work, `piece-${i}-${name}.mp3`);
        const r = await run([tools.ffmpeg, "-v", "error", "-y", ...cut, ...(filter ? ["-af", filter] : []), "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "48k", piece], { signal });
        if (r.code) throw new Error(r.err);
        const heard = await creeping(2, i, parts, message, async (onWait) => transcribe(await Bun.file(piece).bytes(), { key: o.key, signal, onWait }));
        await rm(piece, { force: true });
        return heard as Heard;
      };
      const raw = join(work, `piece-${i}.pcm`);
      const d = await run([tools.ffmpeg, "-v", "error", "-y", ...cut, "-f", "s16le", "-ac", "1", "-ar", "16000", raw], { signal });
      const bytes = d.code ? new Uint8Array(0) : await Bun.file(raw).bytes();
      await rm(raw, { force: true });
      const sound: Sound = measure(new Int16Array(bytes.slice().buffer, 0, bytes.length >> 1));
      let best = await listen("as-is", null, "Listening to the speech");
      let mark = score(sound, best), filter: string | null = null;
      // Clean the sound only when it was hard to hear, and keep the cleaned result only if it really is better.
      for (const strong of [false, true]) {
        if (!unclear(sound, mark)) break;
        const f = cleaner(strong);
        const again = await listen(strong ? "strong" : "clean", f, strong ? "Still not clear. Cleaning the sound more" : "The sound is not clear. Removing the noise");
        const next = score(sound, again);
        console.log(`Sound ${i}: clear ${sound.clear.toFixed(0)} dB, score ${mark.toFixed(2)} -> ${next.toFixed(2)} (${strong ? "strong" : "gentle"})`);
        if (next > mark + BETTER) {
          best = again;
          mark = next;
          filter = f;
        }
      }
      got = { ...best, filter, hard: !!filter || unclear(sound, mark) };
      await save(saved, got);
    }
    report(2, (i + 1) / parts, "Listening to the speech", parts > 1 ? `Part ${i + 1} of ${parts}` : undefined);
    for (const w of got.words) words.push({ ...w, start: w.start + cuts[i]!, end: w.end + cuts[i]! });
    spoken.push(...got.languages);
    if (got.filter) cleaned++;
    if (got.hard) hard = true;
  }
  if (!words.length) throw new PlainError("No speech was found in this video, so there is nothing to caption.");
  const sentences = toSentences(words);

  // 3. Translate
  const max = maxLetters(meta.w, meta.h, lang, look);
  let cues;
  if (spoken.length && spoken.every((l) => l === lang.code)) {
    report(3, 1, `The speech is already in ${lang.name}`);
    cues = cuesFromSpeech(sentences, max);
  } else {
    const lines = sentences.map((s) => s.text);
    const batches = Math.ceil(lines.length / BATCH);
    const translated: string[] = [];
    for (let b = 0; b < batches; b++) {
      const saved = join(work, `text-${lang.code}-${b}.json`);
      const from = b * BATCH;
      let got: string[] | null = await readJson(saved);
      if (!got) {
        got = await creeping(3, b, batches, `Writing the captions in ${lang.name}`, (onWait) => translate(lines.slice(from, from + BATCH), lines.slice(Math.max(0, from - 5), from), lang, { key: o.key, signal, onWait }));
        await save(saved, got);
      }
      translated.push(...got);
    }
    cues = cuesFromTranslation(sentences, translated, max);
  }

  // 4. New video
  const ass = toAss(cues, meta.w, meta.h, lang, look);
  await ensureFolder(o.outDir);
  const stem = `${basename(file, extname(file))} - ${lang.name} captions`;
  const taken = new Set((await readdir(o.outDir)).map((n) => n.toLowerCase()));
  let name = stem;
  for (let n = 2; taken.has(`${name}.mp4`.toLowerCase()); n++) name = `${stem} (${n})`;
  const video = join(o.outDir, `${name}.mp4`);
  const srt = join(o.outDir, `${name}.srt`);
  const part = join(work, "video.mp4");
  const message = "Putting the captions on your video";
  report(4, 0, message);
  const count = Math.max(1, Math.round(meta.duration / PIECE));
  const burn = async (quick: boolean) => {
    // Named after the captions themselves, so pieces are only ever reused for the same captions.
    const dir = join(work, `burn-${new Bun.CryptoHasher("sha256").update(ass).digest("hex").slice(0, 12)}-${quick ? "q" : "x"}`);
    await mkdir(join(dir, "fonts"), { recursive: true });
    // Relative names inside `dir`: a Windows path in a filter needs three layers of escaping.
    await Bun.write(join(dir, "captions.ass"), ass);
    for (const f of await readdir(tools.fonts)) await Bun.write(join(dir, "fonts", f), Bun.file(join(tools.fonts, f)));
    const began = Date.now();
    let fresh = 0;
    for (let i = 0; i < count; i++) {
      const from = i * PIECE;
      const len = i === count - 1 ? meta.duration - from : PIECE;
      const show = (sec: number) => {
        const spent = (Date.now() - began) / 1000;
        if (fresh + sec > 10 && spent > 5) {
          cost[3] = Math.max(1, meta.duration / ((fresh + sec) / spent));
          remaining = (meta.duration - from - sec) * (spent / (fresh + sec));
        }
        top = Math.max(top, Math.min(99, stepStart + (99 - stepStart) * ((from + sec) / meta.duration)));
        o.report({ step: 4, percent: top, message, detail: count > 1 ? `Part ${i + 1} of ${count}` : undefined, left: remaining === undefined ? undefined : howLong(remaining) });
      };
      const piece = join(dir, `v${i}.mkv`);
      if (await Bun.file(piece).exists()) {
        show(len);
        continue;
      }
      // A run that was cut off may still hold its file open on Windows, so never reuse its name.
      const temp = join(dir, `v${i}-${process.pid}.part.mkv`);
      const encoder = quick
        ? ["-pix_fmt", "nv12", "-c:v", "h264_qsv", "-preset", "faster", "-global_quality", "22"]
        : ["-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", ANDROID ? "superfast" : "veryfast", "-crf", "20", ...(ANDROID ? ["-x264-params", "asm=NEON"] : [])];
      const last = i === count - 1;
      const r = await run(
        [tools.ffmpeg, "-hide_banner", "-y", "-ss", String(from), "-i", file, ...(last ? [] : ["-t", String(len)]), "-map", "0:v:0", "-an", "-sn", "-dn",
          "-vf", `setpts=PTS+${from}/TB,scale=${meta.w}:${meta.h},setsar=1,ass=captions.ass:fontsdir=fonts,setpts=PTS-${from}/TB`,
          ...encoder, "-progress", "pipe:1", "-nostats", temp],
        { cwd: dir, signal, onLine: (l) => {
          const t = /^out_time_us=(\d+)/.exec(l);
          if (t) show(Math.min(len, Number(t[1]) / 1e6));
        } },
      );
      if (r.code) return r;
      await rename(temp, piece);
      fresh += len;
    }
    if (fresh > 20) {
      known.burn = fresh / ((Date.now() - began) / 1000);
      await save(speedFile, known);
    }
    // Join the pieces without redoing them, and put the original sound back.
    await Bun.write(join(dir, "list.txt"), Array.from({ length: count }, (_, i) => `file v${i}.mkv\n${i < count - 1 ? `duration ${PIECE}\n` : ""}`).join(""));
    return run([tools.ffmpeg, "-hide_banner", "-y", "-f", "concat", "-safe", "0", "-i", "list.txt", "-i", file, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy",
      ...(soundFilter ? ["-af", soundFilter, "-c:a", "aac", "-b:a", "160k"] : meta.aac ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "160k"]), "-movflags", "+faststart", part], { cwd: dir, signal });
  };
  let remaining: number | undefined;
  // For people to listen to, the gentle setting, and the whole range of the voice.
  const soundFilter = o.cleanSound ? "highpass=f=70,afftdn=nr=12:nf=-40:tn=1,dynaudnorm=f=300:g=15:p=0.9:m=8,alimiter=limit=0.95" : null;
  const stepStart = top;
  const quick = await hasQuickSync(tools);
  let r = await burn(quick);
  if (r.code && quick && !/No space left/i.test(r.err)) {
    console.error("Quick Sync failed, using the processor", r.err.slice(-1500));
    r = await burn(false);
  }
  if (r.code) {
    console.error(r.err.slice(-3000));
    if (/No space left/i.test(r.err)) throw new PlainError("The computer is full. Please delete some old files, then press Try again. Your progress is saved.");
    throw new Error("ffmpeg failed");
  }
  o.report({ step: 4, percent: 99, message: "Saving your new video" });
  // The output folder can be on another drive, where a rename fails.
  await rename(part, video).catch(async () => {
    await Bun.write(video, Bun.file(part));
    await rm(part, { force: true });
  });
  await Bun.write(srt, toSrt(cues));
  for (const n of await readdir(work)) if (n.startsWith("burn-")) await rm(join(work, n), { recursive: true, force: true }).catch(() => {});
  return { video, srt, captions: cues.length, cleaned, hard };
}
