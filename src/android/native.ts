import { createInterface } from "node:readline";

/**
 * Talking to the Android side, over this program's own input and output: one line of JSON each way.
 * Lines we print that start with @@ are requests; everything else is log.
 */
const waiting = new Map<number, (v: any) => void>();
let n = 0;
export const heard: { capture?: (on: boolean) => void; camera?: (state: unknown) => void } = {};
if (process.env.VACHANAM_ANDROID)
  // When the app goes, its end of the line closes, and the engine goes too.
  createInterface({ input: process.stdin }).on("close", () => process.exit(0)).on("line", (l) => {
    try {
      const j = JSON.parse(l);
      if (j.id) waiting.get(j.id)?.(j.value), waiting.delete(j.id);
      else if (j.event === "camera") heard.camera?.(j.value);
      else if (j.event === "log") console.log("Android:", j.value);
      else if (j.event === "capture") heard.capture?.(!!j.value);
    } catch (e) {
      console.error("native", e);
    }
  });
export const native = (what: string, args: Record<string, unknown> = {}): Promise<any> =>
  new Promise((ok) => {
    const id = ++n;
    waiting.set(id, ok);
    process.stdout.write(`@@${JSON.stringify({ id, what, ...args })}\n`);
  });
