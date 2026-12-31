import { createPublicKey, verify } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

export type Manifest = { version: string; notes: string; files: { path: string; sha256: string; size: number }[] };

export const newer = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number)) as [number[], number[]];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

/** Ask Joshua's Mac whether there is a newer version. Mac off or away = null, never an error. */
export async function findUpdate(sources: string[], publicKey: string, current: string) {
  for (const source of sources) {
    try {
      const res = await fetch(`${source}/latest.json`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) continue;
      const { manifest, signature } = (await res.json()) as { manifest: string; signature: string };
      const ok = verify(null, Buffer.from(manifest), createPublicKey(publicKey), Buffer.from(signature, "base64"));
      if (!ok) {
        console.error("Update ignored: signature does not match", source);
        continue;
      }
      const m = JSON.parse(manifest) as Manifest;
      return newer(m.version, current) ? { source, manifest: m } : null;
    } catch {}
  }
  return null;
}

const sha = async (file: string) => {
  const h = new Bun.CryptoHasher("sha256");
  for await (const c of Bun.file(file).stream()) h.update(c);
  return h.digest("hex");
};

/** Download only what changed, check all of it, and only then swap it in. */
export async function installUpdate(source: string, m: Manifest, root: string, onPercent: (n: number) => void) {
  const changed = [];
  for (const f of m.files) {
    if (!/^[\w][\w.\-/]*$/.test(f.path) || f.path.includes("..")) throw new Error(`Bad path ${f.path}`);
    const here = join(root, f.path);
    if (!(await Bun.file(here).exists()) || (await sha(here)) !== f.sha256) changed.push(f);
  }
  const staging = join(root, "update");
  await rm(staging, { recursive: true, force: true });
  const total = changed.reduce((n, f) => n + f.size, 0) || 1;
  let got = 0;
  for (const f of changed) {
    const to = join(staging, f.path);
    await mkdir(dirname(to), { recursive: true });
    const res = await fetch(`${source}/files/${f.path}`);
    if (!res.ok || !res.body) throw new Error(`Download failed: ${f.path}`);
    const out = Bun.file(to).writer();
    for await (const c of res.body) {
      out.write(c);
      got += c.length;
      onPercent((100 * got) / total);
    }
    await out.end();
    if ((await sha(to)) !== f.sha256) throw new Error(`Damaged download: ${f.path}`);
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
