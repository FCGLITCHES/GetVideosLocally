# GetVideosLocally

<div align="center">

![GetVideosLocally Logo](assets/Logo%201.png)

**A free, open-source Windows desktop app for downloading, processing, and converting video and audio from 1,000+ supported sites, with quality options up to 8K.**

For Windows 10 and 11 (64-bit). Every download can be [checked against its checksum](#check-your-download).

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows-0078D6.svg)](https://www.microsoft.com/windows)
[![Electron](https://img.shields.io/badge/Electron-45.7.0-47848F.svg)](https://www.electronjs.org/)
[![yt-dlp](https://img.shields.io/badge/yt--dlp-latest-red.svg)](https://github.com/yt-dlp/yt-dlp)
[![Latest release](https://img.shields.io/github/v/release/FCGLITCHES/GetVideosLocally)](https://github.com/FCGLITCHES/GetVideosLocally/releases)
[![XERJ Corpus Hub contributor](https://hub.xerj.org/contributors/FCGLITCHES/badge.svg)](https://hub.xerj.org/contributors/FCGLITCHES)

[Website](https://getvideoslocally.com) •
[Download](https://github.com/FCGLITCHES/GetVideosLocally/releases) •
[Donate](https://donate.stripe.com/6oU00i73R6eh2yc0oU5AQ00) •
[Report a bug](https://github.com/FCGLITCHES/GetVideosLocally/issues) •
[Community](https://www.reddit.com/r/GetVideosLocally/) •
[Source](https://github.com/FCGLITCHES/GetVideosLocally)

</div>

---

## Overview

GetVideosLocally is a local-first desktop application built around yt-dlp and FFmpeg. It is designed to provide a straightforward Windows interface for downloading and processing media without requiring an account or cloud-based workflow.

The project is actively maintained, with recent releases focused on reliability, security hardening, Windows integration, download-history persistence, dependency updates, and regression coverage.

## Highlights

- Support for 1,000+ sites through yt-dlp
- Video quality from 360p up to 8K when available
- MP4, MKV, MOV and WEBM video output
- MP3, WAV, M4A, OPUS and FLAC audio extraction
- Download queues with configurable concurrency
- Playlist handling
- Follow a channel or playlist, and new videos download by themselves
- Sponsor segments in YouTube videos kept, marked as chapters or cut out, using SponsorBlock's community list
- Download history with search, filtering and bulk actions
- Metadata, thumbnail and chapter embedding
- Custom download folders
- Desktop notifications and system-tray support
- Automatic yt-dlp updates
- Local-first operation with no account requirement

## Security and reliability

Recent releases include safeguards for local file operations and release maintenance, including:

- Restricting sensitive file actions to trusted download locations
- Sending deletions through the Windows Recycle Bin
- Escaping remote titles, filenames, paths and other dynamic content before rendering
- Verifying FFmpeg updates against shipped SHA-256 data
- Explicit opt-in for Windows Firewall/LAN access
- Updating or pinning vulnerable dependencies
- Regression coverage for history persistence, playback, path traversal rejection and affected UI states

See the [release history](https://github.com/FCGLITCHES/GetVideosLocally/releases) for version-specific details.

## Open engineering, independently referenced

A GetVideosLocally reliability improvement was [selected for the XERJ Corpus Hub](https://hub.xerj.org/contributors/FCGLITCHES) as a reference implementation for AI coding agents. The [selected commit](https://github.com/FCGLITCHES/GetVideosLocally/commit/29a04c9755123dfe38ce1822af2dbf6a6050b078) preserves dismissed download state when connections fail and retries queue cleanup. XERJ selected this specific contribution; inclusion is not a certification of the full application, video compatibility or conversion quality.

**Trust and transparency:** The [source code](https://github.com/FCGLITCHES/GetVideosLocally), [release history](https://github.com/FCGLITCHES/GetVideosLocally/releases), [MIT licence](LICENSE), [automated tests](tests), and the security and reliability measures outlined above are public for review. GetVideosLocally operates locally without requiring an account or a cloud workflow.

## Anonymous usage statistics

The app shares anonymous usage statistics by default. The first step of the setup guide says so in small print, and on a new install nothing is recorded or sent until you pass or skip that step. Installs updated from 3.3.0 or earlier are switched on once, and the "What's new" window says so. The only switch is in Settings → Advanced → Diagnostics, and what you pick there stays.

When it is on, the packaged app sends a random install ID (deleted when you turn statistics off), the app version, whether it is the installer or portable build and, with the time of each event, every app launch and update. A launch includes the operating system family, the Windows version (10 or 11), the CPU type and the system language. For each finished, failed or cancelled download it sends the outcome, audio or video, whether it was part of a playlist, the site family (for example YouTube, TikTok or "other"), and rough length and size ranges. For a failed download, including a link or playlist that could not be read, it also sends an error category, a label for the cause (for example "bot check" or "disk full"), the step that failed, the number of attempts, the yt-dlp version and whether saved cookies for that site are missing, valid or expired, never the cookies themselves. When the cause is not clear from its label, it adds the general technical words of the error message, such as "timeout", from a fixed list in `backend/services/failure-detail.js`; every other word is replaced with `*`. It also sends that a download was asked for (audio or video, whether it was a playlist, and the site family), and when the support popup is shown, closed or its donate button used, with a rough range of how many downloads you have finished and which time you were asked. It never sends links, video titles, file names, folders, user names or cookies. Development builds never send, and `GVL_TELEMETRY=0` turns it off completely. See the [privacy policy](https://getvideoslocally.com/privacy).

## Quick start

1. Open the [latest release](https://github.com/FCGLITCHES/GetVideosLocally/releases).
2. Download either the Windows installer or portable package.
3. Launch GetVideosLocally.
4. Paste a supported media URL.
5. Select the required format and quality, then start the download.

Prefer a package manager? Install the portable build with [Scoop](https://scoop.sh):

```powershell
scoop bucket add getvideoslocally https://github.com/FCGLITCHES/scoop-bucket
scoop install getvideoslocally/getvideoslocally
```

**System requirements:** Windows 10/11 (64-bit), an internet connection, and sufficient local storage for the selected media.

### Check your download

On the [releases page](https://github.com/FCGLITCHES/GetVideosLocally/releases), each file has a SHA-256 checksum next to it. To check the file you downloaded, run this in PowerShell with the file's own name, then compare the result with the checksum on the page:

```powershell
Get-FileHash "$HOME\Downloads\GetVideosLocally.Setup.3.3.2.exe" -Algorithm SHA256
```

If the two match, the file is the one that was published.

## Screenshots

<div align="center">

![GetVideosLocally Screenshot 1](public/Pic1.png)

![GetVideosLocally Screenshot 2](public/Pic2.png)

![GetVideosLocally Screenshot 3](public/Pic3.png)

![GetVideosLocally Screenshot 4](public/Pic4.png)

</div>

## Usage

### Downloads

1. Paste a supported URL.
2. Choose the output format and quality.
3. Optionally configure advanced download settings.
4. Select **Download Now**.

For playlists, the app can process either the selected item or the full playlist. Concurrent downloads can be limited when connection stability or bandwidth is a concern.

### Authentication

For content you are authorised to access, browser cookies can be imported from **Settings → Import Cookies**.

### History

The History tab supports:

- Singles and playlist views
- Search by title or filename
- Date and type filters
- Sorting by date, name or file size
- Bulk deletion
- Opening completed files or their containing folders

### Updating tools

GetVideosLocally can update yt-dlp from within **Settings → Update Tools**. FFmpeg updates can be installed separately when required.

## Development

### Prerequisites

- Node.js 16+
- npm
- Git

### Setup

```bash
git clone https://github.com/FCGLITCHES/GetVideosLocally.git
cd GetVideosLocally
npm install
```

### Development commands

```bash
# Run in development mode
npm run electron:dev

# Run the backend server
npm start

# Build the portable package
npm run build:portable

# Build the Windows installer
npm run build

# Icon management
npm run icon:generate
npm run icon:verify
npm run icon:verify-exe
```

Build output is written to `dist/`.

### Project structure

```text
GetVideosLocally/
├── assets/              # Images, sounds and UI assets
├── backend/             # Backend modules and services
├── bin/                 # Download tools, fetched before a build (not in the repo)
├── browser-extension/   # The browser extension
├── docs/                # Architecture notes and release notes
├── i18n/                # Translations
├── public/              # Static HTML and assets
├── scripts/             # Build, check and translation scripts
├── store-listing/       # The extension's store page text and pictures
├── tests/               # Automated tests
├── electron-main.js     # Electron main process
├── server.js            # Express/WebSocket backend
├── script.js            # Frontend logic
├── index.html           # Main UI
├── style.css            # Styles
├── preload.js           # Electron preload
├── package.json
└── README.md
```

### Architecture

- **Electron main process:** application lifecycle, windows and IPC
- **Backend:** Express, WebSocket, media-processing orchestration and local services
- **Frontend:** download workflow, queue, history and settings UI
- **Media tooling:** yt-dlp and FFmpeg

More detail is in [docs/architecture.md](docs/architecture.md). The notes for each release are in [docs/release-notes](docs/release-notes).

## Contributing

Bug reports, feature requests, documentation improvements, translations and code contributions are welcome.

- [Open an issue](https://github.com/FCGLITCHES/GetVideosLocally/issues)
- Ask questions, share ideas and follow releases in [r/GetVideosLocally](https://www.reddit.com/r/GetVideosLocally/), the official subreddit
- Check existing issues before filing a duplicate
- Keep changes focused and consistent with the existing project
- Test behavioural changes before submitting them
- Update documentation where behaviour changes

For larger changes, opening an issue first is recommended so the approach can be discussed before implementation.

## Support

GetVideosLocally is free and open source. The most useful ways to support the project are to report reproducible bugs, suggest improvements, contribute fixes, and share the project with people who may find it useful.

GetVideosLocally is made by one independent developer. It has no ads and no paid tier, so donations are what pay for the time that goes into it. If it has saved you a subscription, you can [donate here](https://donate.stripe.com/6oU00i73R6eh2yc0oU5AQ00).

Need help? Post in [r/GetVideosLocally](https://www.reddit.com/r/GetVideosLocally/), the official community, where the developer answers questions and bug reports, or use **Settings → Advanced → Report a problem** in the app to send one privately.

Guides, the changelog and the latest download are at [getvideoslocally.com](https://getvideoslocally.com).

## License

GetVideosLocally is licensed under the [MIT License](LICENSE).

### Third-party software

- [yt-dlp](https://github.com/yt-dlp/yt-dlp) — Unlicense
- [FFmpeg](https://ffmpeg.org/legal.html) — LGPL/GPL depending on build configuration
- [Electron](https://github.com/electron/electron) — MIT
- Other dependencies are listed in `package.json`

If you fork or redistribute GetVideosLocally, retain the licence notices required by the MIT licence. Visible attribution back to the original project is appreciated:

`https://github.com/FCGLITCHES/GetVideosLocally`

## Responsible use

GetVideosLocally is a media-processing tool. Users are responsible for ensuring they have the rights or permission required for the content they process and for complying with applicable copyright law and platform terms.

The software is provided as-is for lawful use.