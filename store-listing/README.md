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
