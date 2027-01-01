import { expect, test } from "bun:test";
import { measure, score } from "../src/sound";

const RATE = 16000;
const noise = (i: number) => Math.sin(i * 12.9898) * 43758.5453 % 1;
/** Ten seconds: talking for the first six, with a given loudness of background. */
const clip = (background: number) => Int16Array.from({ length: RATE * 10 }, (_, i) => 32767 * (noise(i) * background + (i < RATE * 6 && Math.floor(i / 2400) % 4 ? 0.3 * Math.sin(i * 0.1) : 0)));
const words = (from: number, to: number, text = (i: number) => `w${i}`) => Array.from({ length: Math.round((to - from) / 0.4) }, (_, i) => ({ text: text(i), start: from + i * 0.4, end: from + i * 0.4 + 0.35 }));

test("clear sound: all words heard is good, half missing is not, pauses do not count", () => {
  const s = measure(clip(0.001));
  expect(s.clear).toBeGreaterThan(20);
  expect(score(s, { words: words(0, 6), languages: [] })).toBeGreaterThan(0.9);
  expect(score(s, { words: words(0, 2), languages: [] })).toBeLessThan(0.6);
  expect(score(s, { words: [], languages: [] })).toBe(0);
});
test("drowned in noise: hearing nothing is never called perfect", () => {
  const s = measure(clip(0.9));
  expect(s.clear).toBeLessThan(10);
  expect(score(s, { words: [], languages: [] })).toBe(0);
  expect(score(s, { words: words(0, 9.6), languages: [] })).toBeGreaterThan(score(s, { words: words(0, 3), languages: [] }));
});
test("a stuck transcript scores badly, and silence needs no cleaning", () => {
  const s = measure(clip(0.001));
  expect(score(s, { words: words(0, 6, () => "thank"), languages: [] })).toBeLessThan(0.3);
  expect(score(measure(new Int16Array(RATE * 10)), { words: [], languages: [] })).toBe(1);
});
