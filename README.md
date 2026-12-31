# Vachanam

A Windows app for Dad, with three screens:
- **Captions**: a video from the computer or a YouTube link becomes a copy with captions on it.
- **Bible**: English beside one of 14 Indian languages, for sharing on Zoom.
- **Tablet**: the Android tablet's screen, live, over Wi-Fi or the tablet's own hotspot (`android/`).

It runs on the PC. The program file is still called VideoCaptions.exe so that older copies can update. The AI is Google Gemini's free tier. This Mac only hands out the app and its updates.

## First time
1. Get a free key at https://aistudio.google.com and save it in `gemini-key.txt` in this folder.
2. `bun install`, then `bun run release "First version"` (needs the Windows ffmpeg files in `assets/ffmpeg`, from the FFmpeg-Builds `win64-gpl-shared` zip).
3. `bun run share`, and paste the line it prints into PowerShell on the PC.

## The NKJV
Copyrighted, so it is not in this repo. Make a free, non-commercial key at https://api.bible, pick the NKJV as one of its Bibles,
save the key in `bible-key.txt`, and run the install line on the PC again. Without it the app shows the KJV.
The Indian Bibles are from eBible.org (CC BY-SA); `tools/build-bibles.py` made `assets/bibles`.

## Other files the build needs
`assets/tools/yt-dlp.exe` and `assets/tools/qjs.exe` (quickjs-ng), from their GitHub releases. `android/build.sh` makes the tablet app.
Keep `.apk-key.jks`: a tablet app signed with a different key cannot replace the installed one.

## Sending an update
1. `bun run release "What changed, in plain words"` raises the version, builds and signs it.
2. `bun run share` and leave it running. The app looks at start-up and every 30 minutes, and shows "Update now".

## Keep safe
- `.signing-key.pem`: installed apps only accept updates signed with it. If it is lost, reinstall on the PC.
- `.share-token`: part of the address. If it changes, installed apps stop finding updates.
- A new Gemini key reaches the PC by running the install line again.

## When something goes wrong
The log is `%LOCALAPPDATA%\VideoCaptionsData\log.txt` on the PC.

`bun run test` checks everything except the real AI.
