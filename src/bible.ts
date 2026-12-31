import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { BOOKS } from "./books";
import { PlainError } from "./gemini";
import { LANGUAGES } from "./languages";
import { web } from "./web";

type Bible = { id: string; books: Record<string, { name: string; chapters: string[][] }> };
export type Ref = { book: string; chapter?: number; verses?: number[] };
export type Hit = Ref & { label: string; hint?: string };

/** Indian Revised Version unless noted. Licences: all Creative Commons Attribution-ShareAlike, via eBible.org. */
const SOURCES: Record<string, string> = {
  ml: "Indian Revised Version", hi: "Indian Revised Version", ta: "Indian Revised Version", te: "Indian Revised Version", kn: "Indian Revised Version",
  mr: "Indian Revised Version", gu: "Indian Revised Version", bn: "Indian Revised Version", pa: "Indian Revised Version", or: "Indian Revised Version", as: "Indian Revised Version",
  ur: "Biblica Open Urdu Contemporary Version", ne: "Nepali Unlocked Literal Bible", sa: "Sanskrit New Testament, SanskritBible.in",
};
export const BIBLE_LANGUAGES = LANGUAGES.filter((l) => SOURCES[l.code]).map((l) => ({ code: l.code, name: l.name, native: l.native, source: `${SOURCES[l.code]}, CC BY-SA, eBible.org`, rtl: l.code === "ur" }));

/** Malayalam writes these letters two ways; both must match. */
const CHILLU: Record<string, string> = { "ൺ": "ണ്", "ൻ": "ന്", "ർ": "ര്", "ൽ": "ല്", "ൾ": "ള്", "ൿ": "ക്" };
const same = (s: string) => s.normalize("NFC").replace(/[ൺൻർൽൾൿ]/g, (c) => CHILLU[c]!).replace(/[\u200b-\u200d]/g, "").toLowerCase();
const isNkjv = (b: any) => /^(eng)?NKJV$/i.test(b.abbreviationLocal ?? "") || /^(eng)?NKJV$/i.test(b.abbreviation ?? "") || /new king james/i.test(b.name ?? "");
const norm = (s: string) => same(s).replace(/[\u200b-\u200d.'’]/g, "").replace(/^(first|1st|i)\s+/, "1 ").replace(/^(second|2nd|ii)\s+/, "2 ").replace(/^(third|3rd|iii)\s+/, "3 ").replace(/^([123])\s*(?=\p{L})/u, "$1 ").replace(/\s+/g, " ").trim();

/** "15-17;20" -> [15,16,17,20]. Dash is "to"; ; or , or & is "and". */
export function verseList(s: string): number[] {
  const out = new Set<number>();
  for (const part of s.split(/[;,&]|\band\b/)) {
    const m = /(\d+)\s*(?:(?:-|–|—|to)\s*(\d+)?)?/.exec(part);
    if (!m) continue;
    const a = Number(m[1]), b = Math.min(200, Number(m[2] ?? a));
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.add(i);
  }
  return [...out].filter((n) => n > 0).sort((a, b) => a - b);
}

/** [15,16,17,20] -> "15-17;20" */
export const verseText = (v: number[]) => {
  const runs: number[][] = [];
  for (const n of v) if (runs.at(-1)?.at(-1) === n - 1) runs.at(-1)!.push(n); else runs.push([n]);
  return runs.map((r) => (r.length > 1 ? `${r[0]}-${r.at(-1)}` : r[0])).join(";");
};

export function makeBible(o: { dir: string; cache: string; key: () => string | undefined }) {
  const loaded = new Map<string, Promise<Bible>>();
  const load = (code: string) => {
    if (code !== "kjv" && !SOURCES[code]) throw new Error(`No Bible for ${code}`);
    let b = loaded.get(code);
    if (!b) {
      b = Bun.file(join(o.dir, `${code}.json.gz`)).bytes().then((z) => JSON.parse(new TextDecoder().decode(Bun.gunzipSync(z))) as Bible);
      loaded.set(code, b);
      b.catch(() => loaded.delete(code));
      // English plus the two most recent: they are about 10 MB each once opened.
      for (const k of loaded.keys()) if (loaded.size > 3 && k !== "kjv" && k !== code) loaded.delete(k);
    }
    return b;
  };

  // --- NKJV, from API.Bible, with the reader's own free key ---
  const session = crypto.randomUUID();
  const API = "https://rest.api.bible/v1";
  let nkjvId: Promise<string> | undefined;
  const get = async (path: string) => {
    const r = await web(API + path, { headers: { "api-key": o.key()! }, seconds: 10 });
    if (!r.ok) throw new Error(`API.Bible ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r.json() as Promise<any>;
  };
  type Page = { verses: string[]; copyright: string };
  async function nkjv(book: string, chapter: number): Promise<Page> {
    const file = join(o.cache, `${book}.${chapter}.json`);
    const age = Date.now() - ((await stat(file).catch(() => null))?.mtimeMs ?? 0);
    // Their rule: a saved chapter must be fetched again within 30 days.
    const saved = age < 30 * 86400_000 ? ((await Bun.file(file).json().catch(() => null)) as (Page & { token?: string }) | null) : null;
    if (saved) return saved;
    nkjvId ??= get("/bibles?language=eng").then((j) => {
      const b = j.data.find(isNkjv);
      if (!b) throw new Error("This API.Bible key does not include the NKJV");
      return b.id as string;
    });
    const id = await nkjvId.catch((e) => { nkjvId = undefined; throw e; });
    const j = await get(`/bibles/${id}/chapters/${book}.${chapter}?content-type=text&include-titles=false&include-notes=false&include-verse-numbers=true`);
    const page = { verses: readNumbered(j.data.content), copyright: String(j.data.copyright ?? "").trim() };
    if (!page.verses.length) throw new Error("Unreadable NKJV chapter");
    await mkdir(o.cache, { recursive: true });
    await Bun.write(file, JSON.stringify(page));
    // Their fair-use counter: which chapter was opened, with a random number instead of a name.
    if (j.meta?.fumsToken) void web(`https://fums.api.bible/f3?${new URLSearchParams({ t: j.meta.fumsToken, dId: await deviceId(), sId: session })}`, { seconds: 10 }).catch(() => {});
    return page;
  }
  const deviceId = async () => {
    const f = Bun.file(join(o.cache, "device-id"));
    if (!(await f.exists())) await Bun.write(f, crypto.randomUUID());
    return f.text();
  };

  /** One chapter, both languages, side by side. */
  async function chapter(book: string, n: number, code: string) {
    const [kjv, other] = await Promise.all([load("kjv"), load(code)]);
    const info = BOOKS.find((b) => b.id === book);
    const fallback = kjv.books[book]?.chapters[n - 1];
    if (!info || !fallback) throw new Error(`No ${book} ${n}`);
    let english = { verses: fallback, copyright: "King James Version. Public domain." }, version = "KJV", why = o.key() ? "" : "nokey";
    if (o.key())
      try {
        english = await nkjv(book, n);
        version = "NKJV";
      } catch (e) {
        console.error("NKJV", e);
        why = /does not include|API.Bible 40[13]/.test(String(e)) ? "refused" : "offline";
      }
    const theirs = other.books[book]?.chapters[n - 1] ?? [];
    const count = Math.max(english.verses.length, theirs.length);
    /** A joined verse shows its text once, on its first number. */
    const cell = (v?: string) => (!v ? { text: "" } : v[0] === "^" ? { text: "", joined: Number(v.slice(1)) } : { text: v });
    return {
      book, chapter: n, chapters: kjv.books[book]!.chapters.length, english: info.name, native: other.books[book]?.name ?? info.name,
      version, why, copyright: english.copyright, missing: !theirs.length,
      verses: Array.from({ length: count }, (_, i) => ({ n: i + 1, en: cell(english.verses[i]), other: cell(theirs[i]) })),
    };
  }

  async function books(code: string) {
    const [kjv, other] = await Promise.all([load("kjv"), load(code)]);
    return BOOKS.map((b) => ({ id: b.id, name: b.name, old: b.old, native: other.books[b.id]?.name ?? "", chapters: kjv.books[b.id]!.chapters.map((c) => c.length) }));
  }

  /** What he might mean by what he has typed so far. */
  async function find(q: string, code: string): Promise<{ hits: Hit[]; note?: string; words?: boolean }> {
    const [kjv, other] = await Promise.all([load("kjv"), load(code)]);
    const text = norm(q);
    if (!text) return { hits: [] };
    const m = /^((?:[123] )?[\p{L}\p{M}][\p{L}\p{M} ]*?)\s*(?:(\d+)\s*(?:(?:[:;,]|\s)\s*(\d.*)?)?)?$/u.exec(text);
    if (m) {
      const name = m[1]!, chapter = m[2] ? Number(m[2]) : undefined, verses = m[3] ? verseList(m[3]) : undefined;
      const score = (b: (typeof BOOKS)[number]) => {
        const names = [norm(b.name), ...b.also, norm(other.books[b.id]?.name ?? "")].filter(Boolean);
        if (names.includes(name)) return 0;
        if (names.some((n) => n.startsWith(name))) return 1;
        // "john" also offers 1 John; "corinth" offers both letters.
        if (names.some((n) => n.replace(/^[123] /, "").startsWith(name))) return 2;
        return 9;
      };
      const found = BOOKS.map((b) => ({ b, s: score(b) })).filter((x) => x.s < 9).sort((x, y) => x.s - y.s).map((x) => x.b);
      if (found.length) {
        let note: string | undefined;
        const hits: Hit[] = [];
        for (const b of found.slice(0, 7)) {
          const chapters = kjv.books[b.id]!.chapters;
          if (!chapter) hits.push({ book: b.id, label: b.name, hint: `${chapters.length} chapter${chapters.length > 1 ? "s" : ""}` });
          else if (!chapters[chapter - 1]) note ??= `${b.name} has ${chapters.length} chapter${chapters.length > 1 ? "s" : ""}.`;
          else {
            const max = chapters[chapter - 1]!.length;
            const ok = verses?.filter((v) => v <= max);
            if (verses?.length && !ok!.length) note ??= `${b.name} ${chapter} has ${max} verses.`;
            else if (ok?.length) hits.push({ book: b.id, chapter, verses: ok, label: `${b.name} ${chapter}:${verseText(ok)}` });
            else hits.push({ book: b.id, chapter, label: `${b.name} ${chapter}`, hint: `${max} verses` });
          }
        }
        return { hits, note: hits.length ? undefined : note };
      }
    }
    // Not a book: look for the words themselves, in English or in the other language.
    const plain = (s: string) => same(s).replace(/[^\p{L}\p{M}\p{N} ]/gu, "").replace(/\s+/g, " ").trim();
    const words = plain(q);
    if (words.length < 3) return { hits: [] };
    const hits: Hit[] = [];
    for (const bible of [kjv, other])
      for (const b of BOOKS)
        for (const [c, chapter] of (bible.books[b.id]?.chapters ?? []).entries())
          for (const [v, t] of chapter.entries())
            if (hits.length < 30 && plain(t).includes(words)) hits.push({ book: b.id, chapter: c + 1, verses: [v + 1], label: `${b.name} ${c + 1}:${v + 1}`, hint: t.length > 90 ? t.slice(0, 90) + "…" : t });
    return { hits, words: true, note: hits.length ? undefined : "Nothing found. Try a book name, like John 3:16." };
  }
  /** Try a new API.Bible key before keeping it. */
  async function checkKey(key: string) {
    const r = await web(`${API}/bibles?language=eng`, { headers: { "api-key": key }, seconds: 20 }).catch(() => null);
    if (!r || r.status >= 500) throw new PlainError("API.Bible did not answer. Check the internet and try again.");
    if (!r.ok) throw new PlainError("API.Bible does not accept that key. Copy it again, all of it, and paste it here.");
    if (!((await r.json()) as any).data?.some(isNkjv)) throw new PlainError("That key works, but it does not include the NKJV. Add the NKJV to it on the API.Bible website first.");
    nkjvId = undefined;
  }
  return { chapter, books, find, checkKey };
}

/** API.Bible plain text: "[14] And the Word became flesh…  [15] John bore witness…" */
export function readNumbered(content: string): string[] {
  const out: string[] = [];
  for (const m of content.matchAll(/\[(\d+)(?:-(\d+))?\]([\s\S]*?)(?=\[\d+(?:-\d+)?\]|$)/g)) {
    const a = Number(m[1]);
    while (out.length < a) out.push("");
    out[a - 1] = `${out[a - 1]} ${m[3]!.replace(/¶/g, "").replace(/\s+/g, " ").trim()}`.trim();
    for (let k = a + 1; k <= Number(m[2] ?? a); k++) out[k - 1] = `^${a}`;
  }
  return out;
}
