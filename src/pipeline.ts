import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { cuesFromSpeech, cuesFromTranslation, maxLetters, toAss, toSentences, toSrt, type Word } from "./captions";
import { PlainError, transcribe, translate } from "./gemini";
import type { Language } from "./languages";

export type Tools = { ffmpeg: string; ffprobe: string; fonts: string };
export type Progress = { step: 1 | 2 | 3 | 4; percent: number; message: string; detail?: string };
export type Result = { video: string; srt: string; captions: number };

const CHUNK = 600;
const BATCH = 120;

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

const mins = (s: number) => (s < 90 ? "about a minute" : `about ${Math.round(s / 60)} minutes`);

export async function makeCaptions(o: {
  file: string;
  lang: Language;
  outDir: string;
  workRoot: string;
  key: string;
  tools: Tools;
  signal: AbortSignal;
  report: (p: Progress) => void;
}): Promise<Result> {
  const { file, lang, tools, signal, report } = o;
  const info = await stat(file).catch(() => null);
  if (!info) throw new PlainError("The video could not be found. It may have been moved. Please choose it again.");
  const id = new Bun.CryptoHasher("sha256").update(`${file}|${info.size}|${info.mtimeMs}`).digest("hex").slice(0, 20);
  const work = join(o.workRoot, id);
  await mkdir(work, { recursive: true });

  // 1. Sound
  report({ step: 1, percent: 1, message: "Opening your video" });
  const meta = await probe(tools, file);
  const audio = join(work, "audio.mp3");
  const cutsFile = join(work, "cuts.json");
  let cuts: number[] | null = await readJson(cutsFile);
  if (!cuts || !(await Bun.file(audio).exists())) {
    const r = await run(
      [tools.ffmpeg, "-hide_banner", "-y", "-i", file, "-vn", "-map", "0:a:0", "-af", "aresample=async=1:first_pts=0,silencedetect=n=-35dB:d=0.35",
        "-ac", "1", "-ar", "16000", "-b:a", "48k", "-progress", "pipe:1", "-nostats", audio],
      { signal, onLine: (l) => {
        const t = /^out_time_us=(\d+)/.exec(l);
        if (t) report({ step: 1, percent: Math.min(10, 1 + (9 * Number(t[1])) / 1e6 / meta.duration), message: "Taking the sound out of your video" });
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
  }

  // 2. Listen
  const parts = cuts.length - 1;
  const words: Word[] = [];
  const spoken: string[] = [];
  for (let i = 0; i < parts; i++) {
    const base = { step: 2 as const, percent: 10 + (40 * i) / parts, message: "Listening to the speech", detail: parts > 1 ? `Part ${i + 1} of ${parts}` : undefined };
    report(base);
    const saved = join(work, `speech-${i}.json`);
    let got = await readJson(saved);
    if (!got) {
      const piece = join(work, `piece-${i}.mp3`);
      const r = await run([tools.ffmpeg, "-v", "error", "-y", "-ss", String(cuts[i]), "-t", String(cuts[i + 1]! - cuts[i]!), "-i", audio, "-c:a", "libmp3lame", "-b:a", "48k", piece], { signal });
      if (r.code) throw new Error(r.err);
      got = await transcribe(await Bun.file(piece).bytes(), { key: o.key, signal, onWait: (detail) => report({ ...base, detail }) });
      await save(saved, got);
      await rm(piece, { force: true });
    }
    for (const w of got.words) words.push({ ...w, start: w.start + cuts[i]!, end: w.end + cuts[i]! });
    spoken.push(...got.languages);
  }
  if (!words.length) throw new PlainError("No speech was found in this video, so there is nothing to caption.");
  const sentences = toSentences(words);

  // 3. Translate
  const max = maxLetters(meta.w, meta.h);
  let cues;
  if (spoken.length && spoken.every((l) => l === lang.code)) {
    report({ step: 3, percent: 65, message: `The speech is already in ${lang.name}` });
    cues = cuesFromSpeech(sentences, max);
  } else {
    const lines = sentences.map((s) => s.text);
    const batches = Math.ceil(lines.length / BATCH);
    const translated: string[] = [];
    for (let b = 0; b < batches; b++) {
      const base = { step: 3 as const, percent: 50 + (15 * b) / batches, message: `Writing the captions in ${lang.name}`, detail: batches > 1 ? `Part ${b + 1} of ${batches}` : undefined };
      report(base);
      const saved = join(work, `text-${lang.code}-${b}.json`);
      const from = b * BATCH;
      let got: string[] | null = await readJson(saved);
      if (!got) {
        got = await translate(lines.slice(from, from + BATCH), lines.slice(Math.max(0, from - 5), from), lang, { key: o.key, signal, onWait: (detail) => report({ ...base, detail }) });
        await save(saved, got);
      }
      translated.push(...got);
    }
    cues = cuesFromTranslation(sentences, translated, max);
  }

  // 4. New video
  await Bun.write(join(work, "captions.ass"), toAss(cues, meta.w, meta.h, lang));
  await mkdir(o.outDir, { recursive: true }).catch(() => {
    throw new PlainError("The folder for finished videos cannot be used. Please choose another one in Folders.");
  });
  const stem = `${basename(file, extname(file))} - ${lang.name} captions`;
  const taken = new Set((await readdir(o.outDir)).map((n) => n.toLowerCase()));
  let name = stem;
  for (let n = 2; taken.has(`${name}.mp4`.toLowerCase()); n++) name = `${stem} (${n})`;
  const video = join(o.outDir, `${name}.mp4`);
  const srt = join(o.outDir, `${name}.srt`);
  const part = join(work, "video.mp4");
  // Relative names inside `work`: a Windows path in a filter needs three layers of escaping.
  await rm(join(work, "fonts"), { recursive: true, force: true });
  await mkdir(join(work, "fonts"));
  for (const f of await readdir(tools.fonts)) await Bun.write(join(work, "fonts", f), Bun.file(join(tools.fonts, f)));
  const burn = (quick: boolean) => {
    const began = Date.now();
    const encoder = quick
      ? ["-pix_fmt", "nv12", "-c:v", "h264_qsv", "-preset", "faster", "-global_quality", "22"]
      : ["-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20"];
    return run(
      [tools.ffmpeg, "-hide_banner", "-y", "-i", file, "-map", "0:v:0", "-map", "0:a:0", "-vf", `scale=${meta.w}:${meta.h},setsar=1,ass=captions.ass:fontsdir=fonts`,
        ...encoder, ...(meta.aac ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "160k"]),
        "-movflags", "+faststart", "-progress", "pipe:1", "-nostats", part],
      { cwd: work, signal, onLine: (l) => {
        const t = /^out_time_us=(\d+)/.exec(l);
        if (!t) return;
        const done = Math.min(1, Number(t[1]) / 1e6 / meta.duration);
        const spent = (Date.now() - began) / 1000;
        report({ step: 4, percent: 65 + 34 * done, message: "Putting the captions on your video", detail: done > 0.03 && spent > 5 ? `${mins((spent / done) * (1 - done))} left` : undefined });
      } },
    );
  };
  report({ step: 4, percent: 65, message: "Putting the captions on your video" });
  const quick = await hasQuickSync(tools);
  let r = await burn(quick);
  if (r.code && quick) {
    console.error("Quick Sync failed, using the processor", r.err.slice(-1500));
    r = await burn(false);
  }
  if (r.code) {
    console.error(r.err.slice(-3000));
    if (/No space left/i.test(r.err)) throw new PlainError("The computer is full. Delete some files, then press Try again.");
    throw new Error("ffmpeg failed");
  }
  report({ step: 4, percent: 99, message: "Saving your new video" });
  // The output folder can be on another drive, where a rename fails.
  await rename(part, video).catch(async () => {
    await Bun.write(video, Bun.file(part));
    await rm(part, { force: true });
  });
  await Bun.write(srt, toSrt(cues));
  await rm(join(work, "fonts"), { recursive: true, force: true });
  return { video, srt, captions: cues.length };
}
