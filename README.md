# Vajanam (വചനം)

Made for Dad, who is in his 60s: big buttons, one decision at a time, and nothing that ends in a dead end.

- **Captions**: a video from the device or a YouTube link becomes a copy with captions in one of 24 languages. He drags
  the caption where he wants it, and picks its size and colour. If speech is hard to hear, the sound is cleaned first.
- **Bible**: English beside one of 14 Indian languages, for Zoom.
- **Camera**: one phone films, another device shows the picture and has the Record button. The video stays in the phone's gallery.
- **Sharing**: any device shares its screen or mirrors another's, over Wi-Fi or a hotspot.

The Windows app and the Android app are **the same program**. Change `src/` once and both get it.

## Sending an update
Double-click **`Send update.command`**, type what changed, and press Enter. It checks, tests, builds both apps, signs them
and uploads them. Each installed copy looks for a newer version when it is opened and every 30 minutes, then shows
"Update now". GitHub can take a few minutes to show a new version everywhere.

By hand: `bun run check`, `bun run test`, `bun run release "What changed"`, `bun run publish`.
To choose the number yourself: `bun run release "What changed" 1.2.0`. Then commit and push: the release changes `src/version.ts`.

Install or repair on any Windows PC, in PowerShell (it keeps the keys already there):

    irm https://github.com/joshua-jacob/Vachanam/releases/download/app/install.ps1 | iex

Android: https://github.com/joshua-jacob/Vachanam/releases/download/app/Vachanam.apk

## Setting up another computer to build on
A Mac with [Bun](https://bun.sh), Python 3, `ffmpeg` (for the tests), the GitHub CLI, and Android Studio with SDK
platform 36 and build-tools 36.0.0.

1. Clone this repository and run `bun install`.
2. **Copy the two signing files from the old computer or the backup** (see below). Without them nothing can be released.
3. Sign in: `gh auth login --web`, as `joshua-jacob`. Publishing always uses that account, whichever one is active.
4. Put the Windows programs in place. They are too big for the repository:
   - `assets/ffmpeg/`: everything in `bin/` except `ffplay.exe`, plus `LICENSE.txt`, from the newest
     `ffmpeg-n8.1-latest-win64-gpl-shared-8.1.zip` at https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases
   - `assets/tools/yt-dlp.exe` from https://github.com/yt-dlp/yt-dlp/releases
   - `assets/tools/qjs.exe`: `qjs-windows-x86_64.exe` from https://github.com/quickjs-ng/quickjs/releases
5. The Android parts are fetched by the build itself, at the exact versions in `android/parts.txt`. If one has gone from
   its site, copy `android/parts/` from the old computer, or choose a newer one and test it on a device.

## Files that are not in the repository
This repository is public. Never commit any of these; `.gitignore` covers them.

| File | What it is | If it is lost |
|---|---|---|
| `.signing-key.pem` | Signs updates. Its public half is in `src/source.ts`. | Installed Windows and Android copies refuse every update. Make a new one, put its public half in `src/source.ts`, and everybody installs again by hand. |
| `.apk-key.jks` | Signs the Android app. | Android refuses to replace the installed app; it must be uninstalled first, which loses its settings. |
| `gemini-key.txt` | A Gemini key, for testing and `bun run share`. | Make another at https://aistudio.google.com/apikey |
| `bible-key.txt` | An API.Bible key with the NKJV, if there is one. | Make another at https://api.bible |

Keep a copy of the first two somewhere safe. People's own keys live only on their device, added in Settings.

## How it fits together
`src/main.ts` is a small web server on `127.0.0.1:47811`; the window is a page it serves. On Windows that is Edge without
its toolbar. On Android it is a WebView, and Node runs the same server inside the app.

| Where | What |
|---|---|
| `src/pipeline.ts` | Making a captioned video: sound, listen, translate, burn in. Every step is saved, so a stop loses little. |
| `src/gemini.ts` | The AI calls, waiting out limits, and moving to another model when one is busy or used up. |
| `src/sound.ts` | Deciding whether speech was heard properly, and the noise filters. |
| `src/captions.ts` | Splitting into captions, and where and how they look. `src/ui/look.txt` draws the same thing on screen. |
| `src/youtube.ts` | Downloads with yt-dlp, which keeps itself up to date. |
| `src/bible.ts`, `src/books.ts` | Scripture search, the Bibles, and the NKJV. `tools/build-bibles.py` made `assets/bibles`. |
| `src/share.ts` | Finding devices, pairing, and carrying the picture. Port 47812. |
| `src/give.ts` | The laptop handing the Android app to a phone. Port 47813. |
| `src/update.ts`, `release.ts`, `publish.ts` | Updates. |
| `src/platform.ts` | Everything that differs between Windows, Android and a Mac used for development. |
| `src/web.ts` | Internet access. On Windows it goes through Windows' own `curl.exe`. |
| `src/ui/` | The pages. The `.txt` files are JavaScript, named so that they are packed as they are. |
| `src/android/` | `bun.ts` gives Node the few Bun features used here; `native.ts` talks to the Java side. |
| `android/` | The Java around it: window, gallery, notifications, screen and camera (`Film.java` writes the recording). |

## Working on it
- `bun run dev` opens the app on a Mac, with its data in `.dev-data/`.
- `TEST=1 zsh android/build.sh` makes `android/build/Vachanam-test.apk`, which Chrome can look into at `chrome://inspect`.
  Never publish that one.
- `bun run test` uses a stand-in for the AI. It cannot show that the real AI, Windows or a real phone work.
- If a new Bun feature is used in `src/`, add it to `src/android/bun.ts` too, or Android breaks while the tests pass.

## Learned the hard way
- **OneDrive**: Windows refuses to "make" a OneDrive folder that already exists. See `ensureFolder`.
- **Dad's laptop and the internet**: Bun's own `fetch` did not get through there while `curl.exe` did. Use `web()`.
- **Firewall**: Windows blocks incoming calls until somebody presses Allow, so a laptop must also be able to call out.
- **The AI is often busy**: expect 503 and slow answers on the free tier. Never show them as a failure.
- **Cleaning sound can make it worse**. Measure it, and keep the original unless the cleaned one scores better.
- **One small model mixed Hindi letters into Malayalam**. `rightScript` refuses those lines.
- **Do not restart the camera to record.** The first version did, with Android's MediaRecorder. It passed on the emulator
  and froze on a real phone, and the recording was lost. `CameraService` now runs both encoders from the start, and
  `Film` only listens. An encoder can be seconds behind, so a recording waits for the last pictures before it closes.
- **Android has no curl**, and its programs only run from the app's library folder, so they are named `lib….so`.
- **Old names that must stay.** People see "Vajanam". Underneath, the program is `VideoCaptions.exe`, the Android package is
  `io.vachanam.tab`, and the repository, `Vachanam.apk` and the pairing messages say "vachanam". Changing any of them breaks updates or pairing.
- **The Android app is 64-bit only.** Some cheaper tablets cannot run it.

## Not tried on real devices when 1.1.0 was released
Sharing a Windows screen, Bluetooth microphones, zoom and the light, real Wi-Fi and hotspots between devices, and the
NKJV with a real key. Remove a line once it has been seen working.

## When something goes wrong
Ask for **Settings > Make a report for Joshua**. On Windows it puts a file on the desktop; on Android it opens WhatsApp
and the like. It never contains a key. If the app will not open at all, on Windows:

    irm https://github.com/joshua-jacob/Vachanam/releases/download/app/report.ps1 | iex

The log itself is `%LOCALAPPDATA%\VideoCaptionsData\log.txt`.

Licences of everything included are in `THIRD-PARTY.md`. The NKJV is copyrighted and must not be added to the repository.
