# Third-Party Notices

This project bundles the following permissively licensed front-end libraries under `public/vendor/` so the Web UI works 100% offline with zero external CDN requests:

| Library | Version | License | File(s) |
| :--- | :--- | :--- | :--- |
| [marked](https://github.com/markedjs/marked) | 15.0.7 | MIT | `public/vendor/marked.min.js` |
| [DOMPurify](https://github.com/cure53/DOMPurify) | 3.5.0 | Apache-2.0 / MPL-2.0 | `public/vendor/purify.min.js` |
| [highlight.js](https://github.com/highlightjs/highlight.js) | 11.12.0 | BSD-3-Clause | `public/vendor/highlight.min.js`, `public/vendor/github*.min.css` |
| [Mermaid](https://github.com/mermaid-js/mermaid) | 11.4.1 | MIT | `public/vendor/mermaid.min.js` |

Run `npm run test:vendor` (`node scripts/verify-vendor.mjs`) to verify SHA-256 integrity of every bundled asset.
