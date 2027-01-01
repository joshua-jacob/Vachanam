import { copyFile, mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { PlainError } from "./gemini";
import { web } from "./web";

/** The video's id, for any of the ways YouTube writes a link; null when it is not one. */
export function youtubeId(text: string): string | null {
  const m = /https?:\/\/\S+/.exec(text.trim()) ?? (/^(www\.|m\.)?(youtube\.com|youtu\.be)\//i.test(text.trim()) ? [`https://${text.trim()}`] : null);
  if (!m) return null;
  let u: URL;
  try { u = new URL(m[0]!); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, "");
  const id = host === "youtu.be" ? u.pathname.split("/")[1] : host === "youtube.com" ? (u.searchParams.get("v") ?? /^\/(?:shorts|live|embed)\/([^/]+)/.exec(u.pathname)?.[1]) : null;
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

export async function aboutVideo(id: string) {
  const r = await web(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`, { seconds: 15 }).catch((e) => (console.error("YouTube title", String(e)), null));
  if (!r) throw new PlainError("YouTube did not answer. Please press Paste again.");
  if (!r.ok) throw new PlainError("This YouTube video cannot be opened. It may be private or deleted. Please try another link.");
  return ((await r.json()) as { title: string }).title;
}

export function explain(err: string) {
  if (/private video/i.test(err)) return "This YouTube video is private, so it cannot be downloaded.";
  if (/confirm your age|age.restricted/i.test(err)) return "YouTube only shows this video to people who sign in, so it cannot be downloaded.";
  if (/members.only|join this channel/i.test(err)) return "This video is only for the channel's paying members, so it cannot be downloaded.";
  if (/premieres in|live event will begin|is live|live stream/i.test(err)) return "This is a live video. Please try again after it has finished.";
  if (/not available in your country|blocked it in your country/i.test(err)) return "This video is blocked in this country.";
  if (/unavailable|removed|terminated/i.test(err)) return "This YouTube video is no longer available.";
  if (/No space left|not enough space/i.test(err)) return "The computer is full. Please delete some old files, then press Try again.";
  if (/not a bot|HTTP Error 429/i.test(err)) return "YouTube is refusing downloads from here for now. Please try again in an hour.";
  return null;
}

type O = { tool: string; /** What runs it, when it is not a program by itself. */ run?: string; ffmpeg: string; js: string; js2?: string; dir: string; toolDir: string; signal: AbortSignal; report: (percent: number, detail?: string, left?: string) => void };

/** Download once; a half-finished download is continued. */
export async function download(id: string, o: O, howLong: (s: number) => string): Promise<string> {
  const dir = join(o.dir, id);
  await mkdir(dir, { recursive: true });
  const finished = async () => (await Bun.file(join(dir, "done.txt")).exists()) && (await readdir(dir)).find((n) => n.endsWith(".mp4"));
  const had = await finished();
  if (had) return join(dir, had);

  // YouTube changes often, so the downloader keeps itself up to date in its own copy.
  await mkdir(o.toolDir, { recursive: true });
  const tool = join(o.toolDir, o.tool.split(/[\\/]/).at(-1)!);
  if (!(await Bun.file(tool).exists())) await copyFile(o.tool, tool);
  const refresh = async () => {
    const p = Bun.spawn([...(o.run ? [o.run] : []), tool, "-U"], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true });
    const t = setTimeout(() => p.kill(), 90_000);
    await p.exited;
    clearTimeout(t);
    await Bun.write(join(o.toolDir, "checked.txt"), new Date().toISOString());
  };
  const checked = (await stat(join(o.toolDir, "checked.txt")).catch(() => null))?.mtimeMs ?? 0;
  if (Date.now() - checked > 3 * 86400_000) {
    o.report(0, "Getting ready");
    await refresh();
  }

  const attempt = async (second: boolean) => {
    const p = Bun.spawn(
      [...(o.run ? [o.run] : []), tool, "--ignore-config", ...(second ? [] : ["--force-ipv4"]), "--no-playlist", "--newline", "--no-warnings", "--windows-filenames", "--trim-filenames", "100", "--no-js-runtimes", "--js-runtimes", (second || !o.js) && o.js2 ? `quickjs:${o.js2}` : `bun:${o.js}`,
        "--ffmpeg-location", o.ffmpeg, "-f", "bv*[height<=1080][vcodec^=avc1]+ba[ext=m4a]/b[height<=1080][ext=mp4]/bv*[height<=1080]+ba/b", "--merge-output-format", "mp4", "--remux-video", "mp4",
        "--match-filters", "!is_live", "--retries", "20", "--fragment-retries", "20", "--socket-timeout", "20",
        "--progress-template", "download:P|%(progress.downloaded_bytes)s|%(progress.total_bytes,progress.total_bytes_estimate)s|%(progress.eta)s|%(info.vcodec)s",
        "-o", join(dir, "%(title)s.%(ext)s"), `https://www.youtube.com/watch?v=${id}`],
      // Our own program doubles as the JavaScript engine that YouTube links need.
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, env: { ...process.env, BUN_BE_BUN: "1", PYTHONUTF8: "1" } },
    );
    const kill = () => p.kill();
    o.signal.addEventListener("abort", kill, { once: true });
    const err = new Response(p.stderr).text();
    let buf = "";
    const dec = new TextDecoder();
    for await (const c of p.stdout) {
      buf += dec.decode(c, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop()!;
      for (const l of lines) {
        const [tag, got, total, eta, codec] = l.split("|");
        if (tag !== "P" || !Number(total)) continue;
        const part = Math.min(1, Number(got) / Number(total));
        // The picture comes first and is most of the size; the sound follows.
        o.report(codec === "none" ? 90 + 9 * part : 90 * part, `${(Number(got) / 1e6).toFixed(0)} of ${(Number(total) / 1e6).toFixed(0)} MB`, Number(eta) && codec !== "none" ? howLong(Number(eta)) : undefined);
      }
    }
    const code = await p.exited;
    o.signal.removeEventListener("abort", kill);
    o.signal.throwIfAborted();
    return { code, err: await err };
  };

  for (let i = 0; ; i++) {
    o.report(0);
    const r = await attempt(i > 0);
    const file = (await readdir(dir)).find((n) => n.endsWith(".mp4") && !/\.f\d+\.mp4$/.test(n));
    if (!r.code && file) {
      await Bun.write(join(dir, "done.txt"), "");
      return join(dir, file);
    }
    console.error("yt-dlp", r.code, r.err.slice(-1500));
    const plain = explain(r.err);
    if (plain) throw new PlainError(plain);
    if (/getaddrinfo|resolve host|Network is unreachable|timed out|Connection/i.test(r.err) && i < 200) {
      o.report(0, "Waiting for the internet. Nothing is lost, and it will carry on by itself.");
      for (let s = 0; s < 5; s++) { await Bun.sleep(1000); o.signal.throwIfAborted(); }
      continue;
    }
    if (i > 0) throw new PlainError(r.code ? "This video could not be downloaded from YouTube. Please try another link, or tell Joshua." : "This is a live video, or YouTube gave nothing to download. Please try another link.");
    o.report(0, "Updating the YouTube helper");
    await refresh();
  }
}
