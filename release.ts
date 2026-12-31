/** bun run release "What changed"  -> builds the Windows app, signs it, puts it in dist/ for `bun run share`. */
import { generateKeyPairSync, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { chmod, cp, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

const root = import.meta.dir;
const notes = process.argv[2] ?? "";
const keyFile = join(root, ".signing-key.pem");
if (!(await Bun.file(keyFile).exists())) {
  await Bun.write(keyFile, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }));
  await chmod(keyFile, 0o600);
}
const priv = createPrivateKey(await Bun.file(keyFile).text());

const versionFile = join(root, "src/version.ts");
let version = /"([\d.]+)"/.exec(await Bun.file(versionFile).text())![1]!;
if (await Bun.file(join(root, "dist/latest.json")).exists()) {
  const [a, b, c] = version.split(".").map(Number);
  version = `${a}.${b}.${c! + 1}`;
  await Bun.write(versionFile, `export const VERSION = "${version}";\n`);
}

const next = join(root, "dist.next");
const files = join(next, "files");
await rm(next, { recursive: true, force: true });
await mkdir(files, { recursive: true });
await cp(join(root, "assets/ffmpeg"), join(files, "ffmpeg"), { recursive: true });
await cp(join(root, "assets/fonts"), join(files, "fonts"), { recursive: true });
await cp(join(root, "assets/bibles"), join(files, "bibles"), { recursive: true });
await cp(join(root, "assets/tools"), join(files, "tools"), { recursive: true });
await cp(join(root, "assets/app.ico"), join(files, "app.ico"));
// A new name, because Windows remembers the old picture for the old one.
await cp(join(root, "assets/app.ico"), join(files, "vachanam.ico"));
const exe = join(files, "VideoCaptions.exe");
const built = Bun.spawnSync(["bun", "build", "--compile", "--target=bun-windows-x64-baseline", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", join(root, "src/main.ts"), "--outfile", exe], { stdout: "inherit", stderr: "inherit" });
if (built.exitCode) process.exit(1);

// Mark it as a windowed program (PE subsystem 2), so no black console window appears.
const bytes = Buffer.from(await Bun.file(exe).arrayBuffer());
const pe = bytes.readUInt32LE(0x3c);
if (bytes.toString("latin1", pe, pe + 4) !== "PE\0\0") throw new Error("Not a Windows program");
bytes.writeUInt16LE(2, pe + 24 + 68);
await Bun.write(exe, bytes);

const list = [];
for (const path of (await readdir(files, { recursive: true })).sort()) {
  const f = Bun.file(join(files, path));
  if (!(await f.exists())) continue;
  list.push({ path, size: f.size, sha256: new Bun.CryptoHasher("sha256").update(await f.arrayBuffer()).digest("hex") });
}
const manifest = JSON.stringify({ version, notes, files: list });
await Bun.write(join(next, "latest.json"), JSON.stringify({ manifest, signature: sign(null, Buffer.from(manifest), priv).toString("base64") }));
await Bun.write(join(next, "public-key.pem"), createPublicKey(priv).export({ type: "spki", format: "pem" }));
await rm(join(root, "dist"), { recursive: true, force: true });
await Bun.$`mv ${next} ${join(root, "dist")}`;
console.log(`\nVersion ${version} is ready. Run: bun run share`);
