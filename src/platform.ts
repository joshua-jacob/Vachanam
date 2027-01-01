import { existsSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { native } from "./android/native";

export const WIN = process.platform === "win32";
/** Inside the Android app, which starts this engine and does what only Android can do. */
export const ANDROID = !!process.env.VACHANAM_ANDROID;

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
  ANDROID ? native("pick").then((v) => (v?.error ? Promise.reject(new Error(v.error)) : ((v?.path as string) ?? ""))) :
  WIN
    ? ps(`${OWNER}$d=New-Object Windows.Forms.OpenFileDialog;$d.Title='Choose your video';$d.InitialDirectory=$env:PICK_DIR;$d.Filter='Videos|*.mp4;*.mov;*.mkv;*.avi;*.webm;*.m4v;*.3gp;*.wmv;*.mpg;*.mpeg;*.ts;*.flv|All files|*.*';if($d.ShowDialog($o) -eq 'OK'){$d.FileName};$o.Close()`, { PICK_DIR: dir })
    : osa(`POSIX path of (choose file with prompt "Choose your video")`);

export const pickFolder = (dir: string, title: string) =>
  ANDROID ? Promise.resolve("") :
  WIN
    ? ps(`${OWNER}$d=New-Object Windows.Forms.FolderBrowserDialog;$d.Description=$env:PICK_TITLE;$d.SelectedPath=$env:PICK_DIR;if($d.ShowDialog($o) -eq 'OK'){$d.SelectedPath};$o.Close()`, { PICK_DIR: dir, PICK_TITLE: title })
    : osa(`POSIX path of (choose folder with prompt "${title.replace(/["\\]/g, "")}")`);

export async function videosFolder() {
  if (ANDROID) return process.env.VACHANAM_OUT!;
  if (!WIN) return join(homedir(), "Movies");
  return (await ps(`[Environment]::GetFolderPath('MyVideos')`)) || join(homedir(), "Videos");
}

export function openFile(path: string) {
  if (ANDROID) return void native("watch", { path });
  if (WIN) void ps(`Invoke-Item -LiteralPath $env:OPEN_PATH`, { OPEN_PATH: path });
  else Bun.spawn(["open", path]);
}
/** The Windows list of nearby Wi-Fi networks, the one from the taskbar. */
export function openWifi() {
  if (ANDROID) return void native("wifi");
  if (WIN) void ps(`Start-Process 'ms-availablenetworks:'`);
  else Bun.spawn(["open", "x-apple.systempreferences:com.apple.wifi-settings-extension"]);
}
export function openFolder(path: string) {
  if (ANDROID) return void native("gallery");
  if (WIN) void ps(`Start-Process explorer.exe -ArgumentList ('"'+$env:OPEN_PATH+'"')`, { OPEN_PATH: path });
  else Bun.spawn(["open", path]);
}
/** The app has had two names before this one: bring its desktop and Start menu icons up to date, once. */
export async function renameShortcuts(root: string) {
  if (!WIN) return;
  await ps(`$sh=New-Object -ComObject WScript.Shell;foreach($p in 'Desktop','Programs'){$d=[Environment]::GetFolderPath($p);foreach($n in 'Video Captions.lnk','Vachanam.lnk'){$old=Join-Path $d $n;if(Test-Path -LiteralPath $old){$s=$sh.CreateShortcut((Join-Path $d 'Vajanam.lnk'));$s.TargetPath=Join-Path $env:APP_ROOT 'VideoCaptions.exe';$s.WorkingDirectory=$env:APP_ROOT;$s.IconLocation=(Join-Path $env:APP_ROOT 'vachanam.ico');$s.Save();Remove-Item -LiteralPath $old}}}`, { APP_ROOT: root });
}
export function showInFolder(path: string) {
  if (ANDROID) return void native("send", { path });
  if (WIN) void ps(`Start-Process explorer.exe -ArgumentList ('/select,"'+$env:OPEN_PATH+'"')`, { OPEN_PATH: path });
  else Bun.spawn(["open", "-R", path]);
}

export function openWindow(url: string) {
  if (ANDROID) return;
  if (!WIN) return void Bun.spawn(["open", url]);
  const edge = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles]
    .filter(Boolean)
    .map((r) => join(r!, "Microsoft", "Edge", "Application", "msedge.exe"))
    .find(existsSync);
  if (edge) Bun.spawn([edge, `--app=${url}`, "--start-maximized"], { stdio: ["ignore", "ignore", "ignore"] }).unref();
  else void ps(`Start-Process $env:OPEN_PATH`, { OPEN_PATH: url });
}

/** True when the laptop is running on its battery. */
let power: (() => boolean) | undefined;
export async function onBattery(): Promise<boolean> {
  if (ANDROID) return !!(await native("battery"));
  if (!WIN) return false;
  try {
    if (!power) {
      const { dlopen, ptr } = await import("bun:ffi");
      const k = dlopen("kernel32.dll", { GetSystemPowerStatus: { args: ["ptr"], returns: "i32" } });
      power = () => {
        const b = new Uint8Array(12);
        return k.symbols.GetSystemPowerStatus(ptr(b)) !== 0 && b[0] === 0;
      };
    }
    return power();
  } catch {
    return false;
  }
}

/** While a video is unfinished, open the app at the next sign-in so it carries on. Windows clears this itself once used. */
export async function reopenAfterRestart(yes: boolean) {
  if (!WIN) return;
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce";
  await Bun.spawn(["reg.exe", ...(yes ? ["add", key, "/v", "VideoCaptions", "/t", "REG_SZ", "/d", `"${process.execPath}"`, "/f"] : ["delete", key, "/v", "VideoCaptions", "/f"])],
    { stdio: ["ignore", "ignore", "ignore"], windowsHide: true }).exited;
}

/** Tell Windows somebody is using the computer, so it does not go to sleep mid-video. */
export async function stayAwake(): Promise<() => void> {
  if (ANDROID) {
    await native("working", { on: true });
    return () => void native("working", { on: false });
  }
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

/** Writes "Vajanam report.txt" on the desktop, for him to send to Joshua. It never contains the AI key. */
export async function makeReport(script: string) {
  if (ANDROID) return (await native("report")) as string;
  if (!WIN) return "";
  const file = await ps(script);
  if (!file.endsWith(".txt")) throw new Error(`Report failed: ${file.slice(0, 300)}`);
  return file;
}

/** What the other device calls this one: "Jacob's laptop" rather than DESKTOP-7F3K2Q. */
export function deviceName() {
  if (ANDROID) return process.env.VACHANAM_NAME || "Android";
  let who = "";
  try { who = userInfo().username.split(/[ .@_]/)[0] ?? ""; } catch {}
  return who ? `${who[0]!.toUpperCase()}${who.slice(1)}'s laptop` : hostname();
}

/** Android keeps finished videos in the gallery; hand ours over and get back where it went. */
export async function keepVideo(path: string) {
  return ANDROID ? (((await native("keep", { path })) as string) || path) : path;
}
export const installApp = (path: string) => native("install", { path });
