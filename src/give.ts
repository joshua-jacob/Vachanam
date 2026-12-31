import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";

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
 * Hands the tablet app to a tablet on the same Wi-Fi. Open only while he is on that screen, and it can
 * give out nothing but that one file.
 */
export function makeGiver(apk: string) {
  let server: ReturnType<typeof Bun.serve> | null = null;
  let wanted = 0, taken = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  return async () => {
    wanted = Date.now();
    if (!server) {
      taken = 0;
      server = Bun.serve({
        hostname: "0.0.0.0", port: PORT, idleTimeout: 0,
        fetch(req) {
          if (req.method !== "GET" || new URL(req.url).pathname !== "/tab") return new Response(null, { status: 404 });
          taken = Date.now();
          return new Response(Bun.file(apk), { headers: { "Content-Type": "application/vnd.android.package-archive", "Content-Disposition": 'attachment; filename="Vachanam-Tab.apk"' } });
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
    return { url: ip && `http://${ip}:${PORT}/tab`, taken: taken > 0 };
  };
}
