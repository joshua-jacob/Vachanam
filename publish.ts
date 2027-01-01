/** bun run publish  -> puts what `bun run release` built on the internet, for every installed copy to find. */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import { ANDROID_APP, SOURCE } from "./src/source";

const [, , , owner, repo, , , tag] = SOURCE.split("/") as string[];
const at = `${owner}/${repo}`;
// Always as the owner of the downloads, whichever GitHub account this Mac is using for other work.
const token = (await $`gh auth token -u ${owner}`.nothrow().quiet().text()).trim();
if (!token) throw new Error(`Sign in to GitHub as ${owner} first: gh auth login --web`);
$.env({ ...process.env, GH_TOKEN: token });
const dist = join(import.meta.dir, "dist");
const there = new Set((await $`gh release view ${tag} -R ${at} --json assets -q ${".assets[].name"}`.text()).split("\n"));
const missing = (await readdir(join(dist, "assets"))).filter((n) => !there.has(n));
for (const [i, n] of missing.entries()) {
  console.log(`${i + 1}/${missing.length} ${n}`);
  await $`gh release upload ${tag} ${join(dist, "assets", n)} -R ${at} --clobber`.quiet();
}
// Last of all, so nobody is offered a version whose files are not there yet.
await $`gh release upload ${tag} ${join(dist, "install.ps1")} ${join(dist, "report.ps1")} ${join(dist, ANDROID_APP)} ${join(dist, "latest-android.json")} ${join(dist, "latest.json")} -R ${at} --clobber`;
console.log(`\nPublished. To install or repair from anywhere:\n\n  irm ${SOURCE}/install.ps1 | iex\n`);
