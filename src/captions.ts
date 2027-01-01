import type { Language } from "./languages";

export type Word = { text: string; start: number; end: number };
export type Sentence = { text: string; start: number; end: number; words: Word[] };
export type Cue = { text: string; start: number; end: number };

const SENTENCE_END = /[.!?।॥۔؟]["'”’)]*$/;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Visible letters, not code points: one Malayalam letter can be four code points. */
export const width = (s: string) => [...segmenter.segment(s)].length;

/** Words -> sentences, broken at punctuation, a pause, or 12 seconds. */
export function toSentences(words: Word[]): Sentence[] {
  const out: Sentence[] = [];
  let cur: Word[] = [];
  const flush = () => {
    if (!cur.length) return;
    out.push({ text: cur.map((w) => w.text).join(" "), start: cur[0]!.start, end: cur.at(-1)!.end, words: cur });
    cur = [];
  };
  for (const w of words) {
    const prev = cur.at(-1);
    if (prev && (w.start - prev.end > 0.9 || w.end - cur[0]!.start > 12)) flush();
    cur.push(w);
    if (SENTENCE_END.test(w.text)) flush();
  }
  flush();
  return out;
}

/** Split words into groups of at most `max` letters, evenly, so no caption is one stray word. */
function groupWords(words: string[], max: number): number[][] {
  const total = words.reduce((n, w) => n + width(w) + 1, 0);
  const target = total / Math.max(1, Math.ceil(total / max));
  const groups: number[][] = [];
  let cur: number[] = [];
  let len = 0;
  words.forEach((w, i) => {
    const n = width(w) + 1;
    if (cur.length && (len + n > max || len + n / 2 > target)) {
      groups.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(i);
    len += n;
  });
  if (cur.length) groups.push(cur);
  return groups;
}

/** Same language as the speech: every caption uses the real time of its own words. */
export function cuesFromSpeech(sentences: Sentence[], max: number): Cue[] {
  return tidy(
    sentences.flatMap((s) =>
      groupWords(s.words.map((w) => w.text), max).map((g) => ({
        text: g.map((i) => s.words[i]!.text).join(" "),
        start: s.words[g[0]!]!.start,
        end: s.words[g.at(-1)!]!.end,
      })),
    ),
  );
}

/** Translated: a sentence's time is shared between its captions by length. */
export function cuesFromTranslation(sentences: Sentence[], translated: string[], max: number): Cue[] {
  return tidy(
    sentences.flatMap((s, n) => {
      const words = (translated[n] ?? "").split(/\s+/).filter(Boolean);
      if (!words.length) return [];
      const groups = groupWords(words, max).map((g) => g.map((i) => words[i]).join(" "));
      const total = groups.reduce((t, g) => t + width(g), 0);
      let at = s.start;
      return groups.map((text) => {
        const start = at;
        at += ((s.end - s.start) * width(text)) / total;
        return { text, start, end: at };
      });
    }),
  );
}

/** Hold short captions long enough to read, and never overlap the next one. */
function tidy(cues: Cue[]): Cue[] {
  return cues.map((c, i) => {
    const next = cues[i + 1]?.start ?? Infinity;
    const wanted = Math.max(c.end + 0.25, c.start + 1.2);
    return { ...c, end: Math.max(c.start + 0.1, Math.min(wanted, next)) };
  });
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
function clock(t: number, unit: 100 | 1000, sep: string, hours: number) {
  const n = Math.round(t * unit);
  const s = Math.floor(n / unit);
  return `${pad(Math.floor(s / 3600), hours)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}${sep}${pad(n % unit, unit === 100 ? 2 : 3)}`;
}

export const toSrt = (cues: Cue[]) =>
  "\uFEFF" +
  cues.map((c, i) => `${i + 1}\r\n${clock(c.start, 1000, ",", 2)} --> ${clock(c.end, 1000, ",", 2)}\r\n${c.text}\r\n`).join("\r\n");

/** Where the captions go and how they look. x and y are 0..1 of the picture: the middle of the caption's bottom line. */
export type Look = { x: number; y: number; size: number; color: string; back: "outline" | "box" };
export const LOOK: Look = { x: 0.5, y: 0.94, size: 1, color: "#ffffff", back: "outline" };

/** Anything odd from a settings file or the screen becomes something that can be read. */
export function tidyLook(l?: Partial<Look> | null): Look {
  const n = (v: unknown, lo: number, hi: number, or: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : or);
  return {
    x: n(l?.x, 0.3, 0.7, LOOK.x), y: n(l?.y, 0.14, 0.98, LOOK.y), size: n(l?.size, 0.6, 2, LOOK.size),
    color: /^#[0-9a-f]{6}$/i.test(l?.color ?? "") ? l!.color! : LOOK.color, back: l?.back === "box" ? "box" : "outline",
  };
}

/** The caption's box is centred on x, so nearer the side it gets narrower rather than falling off. */
export const lookWidth = (look: Look) => Math.min(0.88, 2 * Math.min(look.x, 1 - look.x) - 0.06);
export const lookSize = (w: number, h: number, look: Look) => (w >= h ? h * 0.062 : w * 0.068) * look.size;

/** About two lines. English letters are narrower than Indian ones, so more of them fit. */
export function maxLetters(w: number, h: number, lang: Language, look: Look = LOOK) {
  const usual = lang.code === "en" ? (w >= h ? 76 : 50) : w >= h ? 48 : 38;
  return Math.max(10, Math.round((usual * (lookWidth(look) / 0.88)) / look.size));
}

export function toAss(cues: Cue[], w: number, h: number, lang: Language, look: Look = LOOK) {
  const size = Math.round(lookSize(w, h, look));
  const half = (lookWidth(look) * w) / 2;
  const left = Math.round(look.x * w - half), right = Math.round(w - look.x * w - half);
  const bottom = Math.round((1 - look.y) * h);
  const rgb = look.color.slice(1).toUpperCase();
  const colour = `&H00${rgb.slice(4)}${rgb.slice(2, 4)}${rgb.slice(0, 2)}`;
  // Dark letters need a light edge, and the other way round.
  const light = parseInt(rgb.slice(0, 2), 16) * 0.3 + parseInt(rgb.slice(2, 4), 16) * 0.59 + parseInt(rgb.slice(4), 16) * 0.11 > 110;
  const edge = light ? "101010" : "FFFFFF";
  const box = look.back === "box";
  // Encoding -1 lets libass work out the reading direction, which Urdu needs.
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${w}
PlayResY: ${h}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Main,${lang.font},${size},${colour},${colour},&H${box ? "30" : "00"}${edge},&H${box ? "30" : "80"}${edge},-1,0,0,0,100,100,0,0,${box ? 3 : 1},${(size * (box ? 0.2 : 0.075)).toFixed(1)},${box ? 0 : (size * 0.03).toFixed(1)},2,${left},${right},${bottom},-1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${cues.map((c) => `Dialogue: 0,${clock(c.start, 100, ".", 1)},${clock(c.end, 100, ".", 1)},Main,,0,0,0,,${c.text.replace(/[{}\\\r\n]/g, " ")}`).join("\n")}
`;
}
