/** bun run release "What changed"  -> builds the Windows app, signs it, puts it in dist/ for `bun run share`. */
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { ANDROID_APP, PUBLIC_KEY, SOURCE } from "./src/source";

const root = import.meta.dir;
const notes = process.argv[2] ?? "";
const keyFile = join(root, ".signing-key.pem");
// Never make a new one here: every installed copy would refuse the update.
if (!(await Bun.file(keyFile).exists())) throw new Error(".signing-key.pem is missing. Copy it from the old computer or the backup. See README.md.");
const priv = createPrivateKey(await Bun.file(keyFile).text());
if (createPublicKey(priv).export({ type: "spki", format: "pem" }).toString().trim() !== PUBLIC_KEY.trim()) throw new Error(".signing-key.pem is not the one installed copies trust. See README.md.");

const versionFile = join(root, "src/version.ts");
let version = /"([\d.]+)"/.exec(await Bun.file(versionFile).text())![1]!;
if (process.argv[3]) await Bun.write(versionFile, `export const VERSION = "${(version = process.argv[3])}";\n`);
else if (await Bun.file(join(root, "dist/latest.json")).exists()) {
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

// Every file is named after its contents, so a new version only has to upload and download what changed.
const assets = join(next, "assets");
await mkdir(assets);
const list = [];
for (const path of (await readdir(files, { recursive: true })).sort()) {
  const f = Bun.file(join(files, path));
  if (!(await f.exists())) continue;
  const data = await f.arrayBuffer();
  const sha256 = new Bun.CryptoHasher("sha256").update(data).digest("hex");
  const name = `${sha256.slice(0, 12)}-${path.split("/").at(-1)}`;
  const zip = data.byteLength > 1e6 && !path.endsWith(".gz") ? Bun.gzipSync(data, { level: 9 }) : null;
  const asset = zip && zip.length < data.byteLength * 0.9 ? `${name}.gz` : name;
  await Bun.write(join(assets, asset), asset.endsWith(".gz") && zip && asset !== name ? zip : data);
  list.push({ path, size: data.byteLength, sha256, asset, ...(asset !== name ? { packed: zip!.length } : {}) });
}
const manifest = JSON.stringify({ version, notes, files: list });
await Bun.write(join(next, "latest.json"), JSON.stringify({ manifest, signature: sign(null, Buffer.from(manifest), priv).toString("base64") }));
await Bun.write(join(next, "public-key.pem"), createPublicKey(priv).export({ type: "spki", format: "pem" }));
// The Android app is one file, listed and signed the same way.
const droid = Bun.spawnSync(["zsh", join(root, "android/build.sh")], { stdout: "inherit", stderr: "inherit", env: { ...process.env, TEST: "" } });
if (droid.exitCode) process.exit(1);
{
  const data = await Bun.file(join(root, "assets", ANDROID_APP)).arrayBuffer();
  const sha256 = new Bun.CryptoHasher("sha256").update(data).digest("hex");
  const asset = `${sha256.slice(0, 12)}-${ANDROID_APP}`;
  await Bun.write(join(assets, asset), data);
  await Bun.write(join(next, ANDROID_APP), data);
  const m = JSON.stringify({ version, notes, files: [{ path: ANDROID_APP, size: data.byteLength, sha256, asset }] });
  await Bun.write(join(next, "latest-android.json"), JSON.stringify({ manifest: m, signature: sign(null, Buffer.from(m), priv).toString("base64") }));
}
const source = SOURCE;
for (const n of ["install.ps1", "report.ps1"]) await Bun.write(join(next, n), (await Bun.file(join(root, "src", n)).text()).replace("__BASE__", source));
await rm(join(root, "dist"), { recursive: true, force: true });
await Bun.$`mv ${next} ${join(root, "dist")}`;
console.log(`\nVersion ${version} is ready. For anywhere: bun run publish. For this Wi-Fi only: bun run share`);
