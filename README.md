# Video Captions

A Windows app: choose a video, choose a language, get a copy of the video with captions on it.
It runs on the PC. The AI is Google Gemini's free tier. This Mac only hands out the app and its updates.

## First time
1. Get a free key at https://aistudio.google.com and save it in `gemini-key.txt` in this folder.
2. `bun install`, then `bun run release "First version"` (needs the Windows ffmpeg files in `assets/ffmpeg`, from the FFmpeg-Builds `win64-gpl-shared` zip).
3. `bun run share`, and paste the line it prints into PowerShell on the PC.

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
