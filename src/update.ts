import { createPublicKey, verify } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { downloadTo, web } from "./web";

/** `asset` is the name it is downloaded by; `packed` is its size when it travels gzipped. */
export type File = { path: string; sha256: string; size: number; asset: string; packed?: number };
export type Manifest = { version: string; notes: string; files: File[] };

export const newer = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number)) as [number[], number[]];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

/** Ask every place at once and take the newest. A place that does not answer is not an error. */
export async function findUpdate(sources: string[], publicKey: string, current: string, list = "latest.json") {
  const all = await Promise.all(
    [...new Set(sources)].map(async (source) => {
      try {
        const res = await web(`${source}/${list}`, { seconds: 15 });
        if (!res.ok) return null;
        const { manifest, signature } = (await res.json()) as { manifest: string; signature: string };
        if (!verify(null, Buffer.from(manifest), createPublicKey(publicKey), Buffer.from(signature, "base64"))) {
          console.error("Update ignored: signature does not match", source);
          return null;
        }
        const m = JSON.parse(manifest) as Manifest;
        return newer(m.version, current) && m.files.every((f) => f.asset) ? { source, manifest: m } : null;
      } catch {
        return null;
      }
    }),
  );
  return all.filter((x) => x !== null).reduce<(typeof all)[number]>((best, x) => (!best || newer(x.manifest.version, best.manifest.version) ? x : best), null);
}

const sha = async (file: string) => {
  const h = new Bun.CryptoHasher("sha256");
  for await (const c of Bun.file(file).stream()) h.update(c);
  return h.digest("hex");
};

/** Download only what changed, check all of it, and only then swap it in. */
export async function installUpdate(source: string, m: Manifest, root: string, onPercent: (n: number) => void) {
  const changed: File[] = [];
  for (const f of m.files) {
    if (!/^[\w][\w.\-/]*$/.test(f.path) || f.path.includes("..") || !/^[\w][\w.\-]*$/.test(f.asset)) throw new Error(`Bad path ${f.path}`);
    const here = join(root, f.path);
    if (!(await Bun.file(here).exists()) || (await sha(here)) !== f.sha256) changed.push(f);
  }
  // Kept between tries: on a slow line, a second try carries on where the first stopped.
  const staging = join(root, "update");
  const weight = (f: File) => f.packed ?? f.size;
  const total = changed.reduce((n, f) => n + weight(f), 0) || 1;
  let done = 0;
  for (const f of changed) {
    const to = join(staging, f.path), raw = join(staging, f.asset);
    await mkdir(dirname(to), { recursive: true });
    if (!(await Bun.file(to).exists()) || (await sha(to)) !== f.sha256) {
      await downloadTo(`${source}/${f.asset}`, raw, weight(f), (n) => onPercent((100 * (done + n)) / total));
      if (f.packed) {
        await pipeline(createReadStream(raw), createGunzip(), createWriteStream(to));
        await rm(raw);
      } else await rename(raw, to);
      if ((await sha(to)) !== f.sha256) {
        await rm(to, { force: true });
        throw new Error(`Damaged download: ${f.path}`);
      }
    }
    done += weight(f);
    onPercent((100 * done) / total);
  }
  const swapped: string[] = [];
  try {
    for (const f of changed) {
      const to = join(root, f.path);
      await mkdir(dirname(to), { recursive: true });
      await rm(to + ".old", { force: true });
      // Windows will not overwrite a running program, but it will let it be renamed.
      if (await Bun.file(to).exists()) await rename(to, to + ".old");
      swapped.push(to);
      await rename(join(staging, f.path), to);
    }
  } catch (e) {
    for (const to of swapped.reverse())
      if (await Bun.file(to + ".old").exists()) {
        await rm(to, { force: true });
        await rename(to + ".old", to);
      }
    throw e;
  }
  await rm(staging, { recursive: true, force: true });
}
