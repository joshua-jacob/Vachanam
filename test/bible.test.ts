import { expect, test } from "bun:test";
import { join } from "node:path";
import { BIBLE_LANGUAGES, makeBible, readNumbered, verseList, verseText } from "../src/bible";
import { explain, youtubeId } from "../src/youtube";

const b = makeBible({ dir: join(import.meta.dir, "../assets/bibles"), cache: "/nonexistent", key: () => undefined });
const first = async (q: string, lang = "ml") => (await b.find(q, lang)).hits[0]?.label;

test("scriptures are understood the way people type them", async () => {
  for (const [q, want] of Object.entries({
    john: "John", "john 1:14": "John 1:14", "John 1:15-20": "John 1:15-20", "john 1:15;20": "John 1:15;20", "john 1:15,20": "John 1:15;20", "john 1 14": "John 1:14", "john 1:15-17;20": "John 1:15-17;20",
    "1john 4:8": "1 John 4:8", "1 cor 13": "1 Corinthians 13", "ps 23": "Psalms 23", "psalm 23:1": "Psalms 23:1", "first john 1:9": "1 John 1:9", "song of solomon 2": "Song of Solomon 2", "jn 3:16": "John 3:16", "gen 1:1 to 3": "Genesis 1:1-3",
    "യോഹന്നാൻ 1:14": "John 1:14", "phil 4:13": "Philippians 4:13", "john 1:": "John 1", "john 1:50-99": "John 1:50-51",
  })) expect(await first(q), q).toBe(want);
  expect((await b.find("john", "ml")).hits.map((h) => h.label)).toEqual(["John", "1 John", "2 John", "3 John"]);
  expect((await b.find("john 30", "ml")).note).toBe("John has 21 chapters.");
  expect((await b.find("john 1:80", "ml")).note).toBe("John 1 has 51 verses.");
});

test("searching for words finds the verse in either language", async () => {
  expect((await b.find("god so loved the world", "ml")).hits.map((h) => h.label)).toContain("John 3:16");
  expect((await b.find("വചനം ജഡമായി തീർന്നു", "ml")).hits.map((h) => h.label)).toContain("John 1:14");
});

test("every language opens beside English", async () => {
  for (const l of BIBLE_LANGUAGES) {
    const c = await b.chapter("JHN", 3, l.code);
    expect(c.version).toBe("KJV");
    expect(c.verses.length, l.name).toBeGreaterThanOrEqual(36);
    expect(c.verses[15]!.other.text!.length, l.name).toBeGreaterThan(20);
    expect(c.verses[15]!.en.text).toContain("For God so loved");
  }
  expect((await b.chapter("GEN", 1, "sa")).missing).toBe(true);
});

test("verse lists and the NKJV service's text", () => {
  expect(verseList("15-17;20")).toEqual([15, 16, 17, 20]);
  expect(verseText([15, 16, 17, 20])).toBe("15-17;20");
  expect(readNumbered("  [1] In the beginning\n   was the Word, [2] He was  [3-4] All things ")).toEqual(["In the beginning was the Word,", "He was", "All things", "^3"]);
});

test("YouTube links and refusals", () => {
  for (const l of ["https://youtu.be/jNQXAC9IVRw?si=x", "youtube.com/shorts/jNQXAC9IVRw", "https://m.youtube.com/watch?app=desktop&v=jNQXAC9IVRw&list=a", "https://www.youtube.com/live/jNQXAC9IVRw?t=3", "Watch this https://youtu.be/jNQXAC9IVRw"]) expect(youtubeId(l), l).toBe("jNQXAC9IVRw");
  for (const l of ["https://evil.com/watch?v=jNQXAC9IVRw", "https://youtube.com/@channel", "hello", "https://youtube.com.evil.com/watch?v=jNQXAC9IVRw"]) expect(youtubeId(l), l).toBeNull();
  expect(explain("ERROR: Private video. Sign in")).toContain("private");
  expect(explain("ERROR: something new")).toBeNull();
});
