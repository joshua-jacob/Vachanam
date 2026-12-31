import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const WIN = process.platform === "win32";

/** PowerShell with everything variable passed through the environment, never pasted into the script. */
async function ps(script: string, env: Record<string, string> = {}) {
  const p = Bun.spawn(["powershell.exe", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8;${script}`], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, env: { ...process.env, ...env },
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if ((await p.exited) !== 0) console.error("powershell", err.slice(0, 800));
  return out.trim();
}
async function osa(script: string) {
  const p = Bun.spawn(["osascript", "-e", script], { stdout: "pipe", stderr: "ignore" });
  return (await new Response(p.stdout).text()).trim();
}

// An invisible always-on-top owner: without it the picker opens behind the app window.
const OWNER = `Add-Type -AssemblyName System.Windows.Forms;$o=New-Object Windows.Forms.Form -Property @{TopMost=$true;ShowInTaskbar=$false;Opacity=0;StartPosition='CenterScreen'};$o.Show();$o.Activate();`;

export const pickVideo = (dir: string) =>
  WIN
    ? ps(`${OWNER}$d=New-Object Windows.Forms.OpenFileDialog;$d.Title='Choose your video';$d.InitialDirectory=$env:PICK_DIR;$d.Filter='Videos|*.mp4;*.mov;*.mkv;*.avi;*.webm;*.m4v;*.3gp;*.wmv;*.mpg;*.mpeg;*.ts;*.flv|All files|*.*';if($d.ShowDialog($o) -eq 'OK'){$d.FileName};$o.Close()`, { PICK_DIR: dir })
    : osa(`POSIX path of (choose file with prompt "Choose your video")`);

export const pickFolder = (dir: string, title: string) =>
  WIN
    ? ps(`${OWNER}$d=New-Object Windows.Forms.FolderBrowserDialog;$d.Description=$env:PICK_TITLE;$d.SelectedPath=$env:PICK_DIR;if($d.ShowDialog($o) -eq 'OK'){$d.SelectedPath};$o.Close()`, { PICK_DIR: dir, PICK_TITLE: title })
    : osa(`POSIX path of (choose folder with prompt "${title.replace(/["\\]/g, "")}")`);

export async function videosFolder() {
  if (!WIN) return join(homedir(), "Movies");
  return (await ps(`[Environment]::GetFolderPath('MyVideos')`)) || join(homedir(), "Videos");
}

export function openFile(path: string) {
  if (WIN) void ps(`Invoke-Item -LiteralPath $env:OPEN_PATH`, { OPEN_PATH: path });
  else Bun.spawn(["open", path]);
}
export function showInFolder(path: string) {
  if (WIN) void ps(`Start-Process explorer.exe -ArgumentList ('/select,"'+$env:OPEN_PATH+'"')`, { OPEN_PATH: path });
  else Bun.spawn(["open", "-R", path]);
}

export function openWindow(url: string) {
  if (!WIN) return void Bun.spawn(["open", url]);
  const edge = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles]
    .filter(Boolean)
    .map((r) => join(r!, "Microsoft", "Edge", "Application", "msedge.exe"))
    .find(existsSync);
  if (edge) Bun.spawn([edge, `--app=${url}`, "--start-maximized"], { stdio: ["ignore", "ignore", "ignore"] }).unref();
  else void ps(`Start-Process $env:OPEN_PATH`, { OPEN_PATH: url });
}

/** Tell Windows somebody is using the computer, so it does not go to sleep mid-video. */
export async function stayAwake(): Promise<() => void> {
  if (!WIN) return () => {};
  try {
    const { dlopen } = await import("bun:ffi");
    const k = dlopen("kernel32.dll", { SetThreadExecutionState: { args: ["u32"], returns: "u32" } });
    const poke = () => void k.symbols.SetThreadExecutionState(1);
    poke();
    const t = setInterval(poke, 30_000);
    return () => clearInterval(t);
  } catch (e) {
    console.error("stayAwake", e);
    return () => {};
  }
}
