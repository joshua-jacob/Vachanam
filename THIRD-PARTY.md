# What Vachanam is made with
The Windows download includes these unmodified programs and texts, each under its own licence.

| Part | Licence | Source |
|---|---|---|
| FFmpeg 8.1, GPL shared build | GPL v3 (`ffmpeg/LICENSE.txt`) | https://github.com/FFmpeg-Builds/FFmpeg-Builds and https://ffmpeg.org |
| yt-dlp | Unlicense; its Windows program bundles GPL v3 parts | https://github.com/yt-dlp/yt-dlp |
| quickjs-ng | MIT | https://github.com/quickjs-ng/quickjs |
| Bun | MIT, with other licences for its parts | https://github.com/oven-sh/bun |
| qrcode-generator | MIT | https://github.com/kazuhikoarase/qrcode-generator |
| Noto fonts | SIL Open Font License 1.1 | https://github.com/notofonts |
| Indian Revised Version Bibles (Hindi, Malayalam, Tamil, Telugu, Kannada, Marathi, Gujarati, Bengali, Punjabi, Odia, Assamese), © Bridge Connectivity Solutions | CC BY-SA 4.0 | https://ebible.org |
| Urdu Contemporary Version, © Biblica, Inc. | CC BY-SA 4.0 | https://ebible.org |
| Nepali Unlocked Literal Bible, © Door43 World Missions Community | CC BY-SA 4.0 | https://ebible.org |
| Sanskrit New Testament, © SanskritBible.in | CC BY-SA 4.0 | https://ebible.org |
| King James Version | Public domain | https://ebible.org |

The Android app also includes:

| Part | Licence | Source |
|---|---|---|
| FFmpeg 7.1, GPL build, and Python 3 with yt-dlp, as packed by youtubedl-android 0.18.1 | GPL v3; PSF; Unlicense | https://github.com/yausername/youtubedl-android |
| QuickJS | MIT | https://bellard.org/quickjs |
| Node.js 24 with ICU, OpenSSL, SQLite, c-ares, zlib, libc++, as packed by Termux | MIT, Unicode, Apache 2.0, public domain, and others | https://github.com/termux/termux-packages |

The exact files, with their checksums, are listed in `android/parts.txt`.

The Bible texts were converted to the app's own file format by `tools/build-bibles.py`; the wording is unchanged.
