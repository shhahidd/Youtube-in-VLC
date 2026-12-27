# YouTube in VLC

Stream YouTube videos directly in **VLC Media Player** at maximum available resolution (1080p / 4K / 8K) with full byte-range seeking, no temporary video files, and no `HTTP 403` errors.

## How it works

1. **`YoutubeInVlc.bat`** prompts for a YouTube URL and launches `ytvlc_proxy.js` with Node.js.
2. **`ytvlc_proxy.js`** calls **`yt-dlp.exe`** (`-J`) to resolve direct `https` video and audio URLs along with YouTube's required HTTP headers.
3. It runs a lightweight local-only HTTP Range proxy (`127.0.0.1:<port>`) with 4 MB chunked fetching, automatic chunk retries, and `HTTP 403` URL auto-refresh.
4. **VLC** plays `/video` and `/audio` from localhost with the real title, full timeline duration, and instant seeking.

## Requirements

- Windows
- [VLC Media Player](https://www.videolan.org/)
- [Node.js](https://nodejs.org/) (in `PATH`)
- `yt-dlp.exe` (included in this folder, or in `C:\Program Files\VideoLAN\VLC\` / `PATH`)

## Files

- `YoutubeInVlc.bat` — Launcher script
- `ytvlc_proxy.js` — Local chunked HTTP Range proxy (zero npm dependencies)
- `yt-dlp.exe` — Stream URL & metadata extractor

## Usage

1. Double-click `YoutubeInVlc.bat`.
2. Paste a YouTube link and press **Enter**.
3. Keep the console window open while watching. Closing VLC stops the local proxy and returns to the prompt.

## Updating `yt-dlp`

If YouTube changes its backend and extraction stops working, update `yt-dlp.exe`:

```powershell
.\yt-dlp.exe -U
```
