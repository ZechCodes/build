# PDF.js dependency review — #583

Reviewed 2026-12-25 against base `aa3a9b38e`.

- Add exact production dependency **pdfjs-dist 6.5.438** (Apache-2.0), published
  **2026-11-01**, over seven weeks before installation, with an npm provenance
  attestation. Integrity
  `sha512-vg8Pw1x+AFKy4AMDvhuWl5cOYV8d698UoEANoFFhc79hqXDnZQqnOXoxw3HG907WHOg1JYOvLhP756boddFxpA==`.
  Reason: draw PDF attachments in the preview. The browsers' own viewers need a
  policy we don't grant, differ on phones, and offer the file's own actions.
- Node 22.23.4 / npm 12.0.2. After `npm ci`, installed from `spa/` with
  `npm install pdfjs-dist@6.5.438 --save-exact --legacy-peer-deps`. The committed
  `.npmrc` keeps `min-release-age=7`, `ignore-scripts=true` and
  `legacy-peer-deps=true`. **No age exclusions or script exceptions.**
- Lock delta: 13 entries added, **no existing resolution changed or removed**.
  Besides `pdfjs-dist` they are its optional `@napi-rs/canvas` 1.2.1 (MIT,
  published 2026-11-25) and that package's 11 platform builds. PDF.js uses those
  only under Node; nothing of ours imports them and no build carries them. None
  of the 13 has an install script.
- Licences: PDF.js, its character maps, the Foxit and Liberation fonts and the two
  decoders each carry their own. Their texts are built beside them.
- `npm audit --json` reports the **same eight packages before and after**:
  vitest and `@vitest/mocker` (moderate); dompurify, es-toolkit, parse5 and undici
  (high); cross-spawn and vite (critical). It exits 1 on both. This change fixes
  none of them.

## What a PDF can do

A PDF is a stranger's file. What stands between it and the app:

- **It is read in a worker we start.** When its worker cannot load, PDF.js reads
  the file on the page itself, and goes on doing so until a reload.
  `pdfLibrary.js` starts the worker and hands PDF.js a running one, so that path
  is never taken: the preview says the viewer could not be loaded, with Retry.
  Closing the preview ends the worker within a second, whatever the file has it
  doing.
- **Pages are pictures.** We use PDF.js's core and none of its viewer, so there is
  no annotation, form, link, text or scripting layer. A PDF's JavaScript has
  nothing to run it, its forms nothing to fill in or submit, and its links nothing
  to press. The price is that text can't be selected or searched, and links can't
  be followed: Download is there for that. `enableXfa` is off.
- **No policy changed.** The build in use has no `eval(` and no `new Function(`.
  The JPEG 2000 and JBIG2 decoders are WebAssembly, which `'wasm-unsafe-eval'`
  already allows; the worker is a same-origin file, under `worker-src 'self'`.
- **No outside requests.** The worker, 14 standard fonts, character maps and
  decoders are files of our own build. PDF.js asks for them by name through a fixed
  table made at build time; a name that is not in it fails. The bytes of the PDF
  are handed over, never a URL.
- **Limits.** 32 MiB a file, checked before it is read and again after; 1,000
  pages; 2^23 pixels a page; 8,192 pixels a side; 2^26 pixels a picture inside a
  page. Only pages near the view hold a canvas, drawn one at a time.

`spa/test/browser/attachmentPdfPreview.test.js` runs the pinned library in
Chromium under production's policy, on the page and on the worker. It opens a
normal, a 400-page, a mixed-size, a broken, a password-protected and a hostile
PDF. The last declares document and page scripts, a launch action, links, and a
form that submits; every place it declares is pressed. No request reaches its
addresses, no dialog or window opens, and the policy refuses nothing.

## What it adds to the app

Production builds of the base and of this change, everything `index.html` loads
(11 files on both):

| | raw | gzip |
| --- | --- | --- |
| base | 3,364,819 | 1,038,092 |
| with PDF previews | 3,365,595 | 1,038,375 |

The 776 bytes (283 gzipped) are the preview's entry for the kind and two icons. No
part of PDF.js is among those files. Opening a first PDF loads `pdfPreview` (525,623
bytes) and the worker (1,327,591), then only the fonts, character maps and decoders
that PDF names. All the files together add about 4 MB to the build's folder.

The built `pdfPreview` chunk was also opened by itself, under the production policy:
it drew a PDF with its built worker and fonts, and refused a password-protected one.
