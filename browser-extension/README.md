# GetVideosLocally browser extension

Send the video you are watching to the GetVideosLocally app with one click, and
keep your sign-ins up to date without exporting cookies files.

- **Toolbar button**: *Download video* or *Audio only* for the page you are on.
- **Quality**: *Auto*, *4K*, *1080p*, *720p* or *480p* in the popup. The choice
  stays picked and is used for every video sent from this browser. *Auto*
  leaves it to the app's *Downloads from your browser* setting.
- **Right-click** a link, a video or a page: *Download with GetVideosLocally*.
- **Shortcut**: `Alt+Shift+D` downloads the video on the page in view. It can
  be changed, and one for audio added, on the browser's extension-shortcuts
  page (`chrome://extensions/shortcuts`).
- **Progress**: while the app downloads, the toolbar button shows the overall
  percent, then a tick.
- **App closed?** Links are saved and start when the app opens. The first one
  asks the browser to open the app; more can be added meanwhile. The button
  shows how many are waiting, and the popup can clear them.
- **Sign-ins**: at your first download the browser asks once whether the
  extension may read your sign-ins. After *Allow*, the sign-in of each site you
  download from (Reddit, YouTube, Instagram and so on) goes to the app, and
  whenever that site refreshes it in the browser, the app gets the new one. No
  more exporting and importing cookies.txt files. *Keep my … sign-in up to date
  in the app* in the popup turns a single site off or on.

## Install

Until the store listings are live, load it by hand:

- **Chrome, Edge, Brave, Opera**: open `chrome://extensions`, turn on
  *Developer mode*, choose *Load unpacked* and pick this `browser-extension`
  folder.
- **Firefox**: open `about:debugging#/runtime/this-firefox`, choose
  *Load Temporary Add-on* and pick `manifest.json` from the Firefox zip built
  below (temporary add-ons are removed when Firefox closes; the signed version
  from addons.mozilla.org stays).

Then click the extension's button and choose **Connect**. The app asks you to
confirm once. After that, links and sign-ins go straight to the app.

## Privacy

- Everything stays on your computer. The extension only talks to the app on
  `127.0.0.1`; nothing is sent anywhere else.
- Links sent while the app is closed wait in the extension's own storage on
  this computer. They are removed once sent, when you clear them, or after
  seven days.
- For the percent on its button, the extension asks the app how far its
  downloads are. The app answers with numbers only: no titles, links or file
  names.
- Cookies are read only after the browser asks you to allow it, and only for
  sites you download from or turn on yourself. Saying no to the one-time
  question keeps it to one site at a time, from the popup's switch. Any site can
  be turned off there.
- Connecting stores a random key. The app keeps only its SHA-256 hash, and
  before sending any cookies the extension checks that the app proves it holds
  that key, so another program listening on the same port gets nothing.
- Web pages cannot use the app's extension routes: the app accepts them only
  from a browser-extension origin.

## How it works

| Part | Where |
| --- | --- |
| Popup, menus, sign-in sync | `popup.*`, `background.js`, `common.js` |
| App routes (`/extension/hello`, `/download`, `/cookies`, `/progress`) | `backend/routes/extension-routes.js` |
| `getvideoslocally://connect` and `getvideoslocally://download` links | `electron-main.js` |
| Ports the app may use (9875–9884) | `EXTENSION_PORTS` in `server.js`, `PORTS` in `common.js` |

When the app is closed, *Download* saves the link and opens the app with a
`getvideoslocally://open` link (the browser asks first). The extension looks
for the app every second for a minute and a half, then once a minute, and sends
what is waiting as soon as the app answers, so the downloads start by
themselves. A browser that is not connected yet opens a
`getvideoslocally://download?url=…` link instead, and the app starts with the
link filled in.

`/extension/hello` lists what the app understands (`features`). The quality
buttons show only for an app that lists `quality`, and progress is asked only
of an app that lists `progress`, so the extension keeps working with older
versions of the app.

The popup shows the extension's version in its bottom corner.

## Build store packages

```
npm run extension:build
```

This writes `dist/browser-extension/getvideoslocally-extension-chrome-<version>.zip`
(Chrome Web Store, Edge Add-ons) and `…-firefox-<version>.zip`
(addons.mozilla.org). Bump `version` in `manifest.json` for each release.

Store reviewers will ask why the `cookies` permission is needed. It is used
only for sites the person turns on, to keep their sign-in current in the
desktop app on the same computer.
