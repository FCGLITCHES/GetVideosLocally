# Store pages for the browser extension

The text shown on the extension's pages in the browser stores. It is kept here so
the next update can start from what is already published.

| File | Used for |
| --- | --- |
| `descriptions/<language>.txt` | The store description in English and 39 other languages. Written for Microsoft Edge Add-ons, which takes one page per language. The English text is also the Chrome Web Store description. |
| `firefox/description.md` | The description on addons.mozilla.org (English). |
| `firefox/reviewer-notes.txt` | Notes for Mozilla's reviewers: how to test, and why each permission is needed. |
| `edge/certification-notes.txt` | The same notes for Microsoft's reviewers. They have to be entered again with every submission. |
| `privacy.txt` | The short privacy text for store forms. The full policy is at https://getvideoslocally.com/privacy#browser-extension |

Language codes match the website. Two differ from the extension's own
`_locales` folders: `nb` here is `no` there, and `pt-BR`, `zh-CN` and `zh-TW`
use a hyphen here and an underscore there.

The translations were machine-written and checked for shape (same bullets,
same button names as the extension shows), not read by native speakers.
Corrections are welcome.

Keep the names of video sites out of these texts and out of store pictures.

## As published

These files are the text as it was sent to the stores on 19 December 2026
with extension 1.2.0. Change a file here only together with its store page.

## To correct at the next update

A review of this folder against the extension's code found places where the
text promises a little more than the extension does:

- **Shared hosting addresses.** Fixed in extension 1.2.1 (issue #42): each
  site under an address like `appspot.com` or `github.io` is now its own site.
  A store that still has 1.2.0 treats them as one until 1.2.1 is published
  there, so "only for sites you download from" is not exact on those
  addresses until then.
- **Links that wait for the app.** They wait only once the extension has been
  connected. Only the newest 50 are kept. If the app no longer recognises the
  browser, only the newest one is handed over, filled in rather than started.
- **"Keeps it up to date".** Clearing all of a site's cookies in the browser
  does not clear the sign-in the app saved earlier.
