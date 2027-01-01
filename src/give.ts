import { createSocket } from "node:dgram";
import { mkdir, rename, rm } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { ANDROID_APP, PUBLIC_KEY, SOURCE } from "./source";
import { findUpdate } from "./update";
import { downloadTo } from "./web";

const PORT = 47813;

/** This laptop's address on the network it is using now, whichever Wi-Fi or hotspot that is. */
export async function myAddress(): Promise<string | null> {
  const ip = await new Promise<string | null>((done) => {
    // Nothing is sent: this only asks Windows which way it would go.
    const s = createSocket("udp4");
    s.on("error", () => (s.close(), done(null)));
    s.connect(53, "8.8.8.8", () => {
      const a = s.address().address;
      s.close();
      done(a);
    });
  });
  const ok = (a?: string | null): a is string => !!a && !a.startsWith("169.254.") && !a.startsWith("127.") && a !== "0.0.0.0";
  if (ok(ip)) return ip;
  return Object.values(networkInterfaces()).flat().find((n) => n?.family === "IPv4" && !n.internal && ok(n.address))?.address ?? null;
}

/**
 * Hands the Android app to a tablet or phone on the same Wi-Fi. The app is fetched here first and checked.
 * Open only while he is on that screen, and it can give out nothing but that one file.
 */
export function makeGiver(dir: string, source = SOURCE) {
  const apk = join(dir, ANDROID_APP);
  let server: ReturnType<typeof Bun.serve> | null = null;
  let wanted = 0, taken = 0, percent: number | undefined, error = "", have = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  async function fetchIt() {
    percent = 0;
    error = "";
    try {
      await mkdir(dir, { recursive: true });
      const newest = await findUpdate([source], PUBLIC_KEY, "0.0.0", "latest-android.json");
      const f = newest?.manifest.files[0];
      if (!f) throw new Error("no android version");
      const sha = async (p: string) => ((await Bun.file(p).exists()) ? new Bun.CryptoHasher("sha256").update(await Bun.file(p).arrayBuffer()).digest("hex") : "");
      if ((await sha(apk)) !== f.sha256) {
        await downloadTo(`${source}/${f.asset}`, apk + ".part", f.size, (n) => (percent = Math.floor((100 * n) / f.size)));
        if ((await sha(apk + ".part")) !== f.sha256) {
          await rm(apk + ".part", { force: true });
          throw new Error("damaged");
        }
        await rename(apk + ".part", apk);
      }
      have = true;
    } catch (e) {
      console.error("Android app", e);
      // An older copy is better than none.
      have = await Bun.file(apk).exists();
      if (!have) error = "The app could not be fetched. Check the internet, then press Bible and come back here to try again.";
    }
    percent = undefined;
  }
  return async () => {
    const back = Date.now() - wanted > 10_000;
    wanted = Date.now();
    if (percent === undefined && (!have || back) && (back || !error)) void fetchIt();
    if (percent !== undefined) return { percent };
    if (error) return { error };
    if (!server) {
      taken = 0;
      server = Bun.serve({
        hostname: "0.0.0.0", port: PORT, idleTimeout: 0,
        fetch(req) {
          if (req.method !== "GET" || new URL(req.url).pathname !== "/app") return new Response(null, { status: 404 });
          taken = Date.now();
          return new Response(Bun.file(apk), { headers: { "Content-Type": "application/vnd.android.package-archive", "Content-Disposition": `attachment; filename="${ANDROID_APP}"` } });
        },
      });
      timer = setInterval(() => {
        if (Date.now() - wanted < 5 * 60_000) return;
        clearInterval(timer);
        void server?.stop();
        server = null;
      }, 10_000);
    }
    const ip = await myAddress();
    return ip ? { url: `http://${ip}:${PORT}/app`, taken: taken > 0 } : { error: "This laptop is not on a Wi-Fi yet. Connect it to the same Wi-Fi as the tablet." };
  };
}
