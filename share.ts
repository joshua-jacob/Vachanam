/** bun run share  -> this Mac hands out the app, and its updates, on the home network. */
import { randomBytes } from "node:crypto";
import { chmod } from "node:fs/promises";
import { hostname, networkInterfaces } from "node:os";
import { join, normalize } from "node:path";

const root = import.meta.dir;
const PORT = 8765;
const tokenFile = join(root, ".share-token");
// The address contains a secret, because the installer carries the AI key.
if (!(await Bun.file(tokenFile).exists())) {
  await Bun.write(tokenFile, randomBytes(5).toString("hex"));
  await chmod(tokenFile, 0o600);
}
const token = (await Bun.file(tokenFile).text()).trim();
const ip = Object.values(networkInterfaces()).flat().find((n) => n?.family === "IPv4" && /^(192\.168|10|172\.(1[6-9]|2\d|3[01]))\./.test(n.address))?.address;
if (!ip) throw new Error("This Mac is not on a home network.");
const key = (await Bun.file(join(root, "gemini-key.txt")).text().catch(() => "")).trim();
if (!key) throw new Error(`Put the Gemini key in ${join(root, "gemini-key.txt")} first.`);
const sources = [`http://${hostname().replace(/\.local$/, "")}.local:${PORT}/${token}`, `http://${ip}:${PORT}/${token}`];

Bun.serve({
  hostname: "0.0.0.0",
  port: PORT,
  idleTimeout: 0,
  maxRequestBodySize: 5_000_000,
  async fetch(req) {
    const path = decodeURIComponent(new URL(req.url).pathname);
    // The tablet app holds no secrets, and this address may have to be typed by hand.
    if (path === "/tab") {
      console.log("Tablet is getting its app…");
      return new Response(Bun.file(join(root, "assets/vachanam-tab.apk")), { headers: { "Content-Type": "application/vnd.android.package-archive", "Content-Disposition": 'attachment; filename="Vachanam-Tab.apk"' } });
    }
    if (!path.startsWith(`/${token}/`)) return new Response(null, { status: 404 });
    const rest = path.slice(token.length + 2);
    const base = `http://${req.headers.get("host")}/${token}`;
    if (rest === "i") {
      console.log("Installing…");
      return new Response((await Bun.file(join(root, "src/install.ps1")).text()).replace("__BASE__", base));
    }
    if (rest === "r") return new Response((await Bun.file(join(root, "src/report.ps1")).text()).replace("__BASE__", base));
    if (rest === "report" && req.method === "POST") {
      const name = join(root, "reports", `${new Date().toISOString().replace(/[:.]/g, "-")}.txt`);
      await Bun.write(name, await req.arrayBuffer());
      console.log(`Report received: ${name}`);
      return new Response("ok");
    }
    if (rest === "config.json")
      return Response.json({ geminiKey: key, bibleKey: (await Bun.file(join(root, "bible-key.txt")).text().catch(() => "")).trim() || undefined, updateSources: sources, updateKey: await Bun.file(join(root, "dist/public-key.pem")).text() });
    const asset = Bun.file(join(root, "dist/assets", rest));
    if (/^[\w][\w.\-]*$/.test(rest) && (await asset.exists())) return new Response(asset);
    if (rest !== "latest.json" && !rest.startsWith("files/")) return new Response(null, { status: 404 });
    const file = normalize(join(root, "dist", rest));
    if (!file.startsWith(join(root, "dist") + "/") || !(await Bun.file(file).exists())) return new Response(null, { status: 404 });
    if (rest !== "latest.json") console.log("  sent", rest);
    return new Response(Bun.file(file));
  },
});
console.log(`On the Windows PC: press Start, type PowerShell, open it, paste this and press Enter:\n\n  irm http://${ip}:${PORT}/${token}/i | iex\n\nTablet app: http://${ip}:${PORT}/tab\n\nLeave this running until it says Done. (Ctrl+C stops it.)`);
