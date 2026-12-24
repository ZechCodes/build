# Build project pages

A page is your own HTML, CSS and JavaScript, shown in a project beside Tasks, Changes and Files, on desktop and phone. You publish it from a folder; nobody changes Build.

To keep a file you made where the user can preview it, download it and ask for changes, you do not need a page: call `publish_asset`. The project already has an Assets page for that.

## Make one

```sh
buildctl --env <channel> pages init ./launch-plan             # a small starter
buildctl --env <channel> pages init ./gallery --template assets  # the Assets page's own source
buildctl --env <channel> pages preview ./launch-plan --out ./launch-plan.html
```

Use the channel you already use with buildctl (`dev` or `prod`); these commands touch no bridge state.

1. Edit `page.json`, then the files it lists.
2. Preview. The output is one file with sample assets and the same isolation as the app. Open it in a browser, or screenshot it headless at 1280 and 390 pixels wide. Add `#dark` or `#light` to the address to pick a theme.
3. Publish: call `publish_page` with the folder's absolute path. The user sees the new tab at once. Publish the same `id` again to replace the page.
4. `list_project_library` shows what is there. `remove_page` takes a page out and leaves every asset.

## page.json

| Field | |
|---|---|
| `api` | `1` |
| `id` | Lowercase letters, digits, hyphens, starting with a letter, at most 40. The page's identity: keep it. |
| `title` | The tab's words. At most 40 characters; one or two words fit a phone. |
| `icon` | `page`, `images`, `calendar`, `chart`, `list` or `book`. Default `page`. |
| `html` | The markup inside the body. No doctype, `<html>` or `<head>`. Default `index.html`. |
| `styles`, `scripts` | Files in the folder, in order. |

The finished page is at most 512 KB. A project has at most 12 pages.

## What a page can and cannot do

It runs in an isolated frame with **no network**: no fetch, no CDN, no web fonts, no remote images, no storage, no cookies, no popups, no forms that submit, no frames of its own. Inline what you need; use `data:` for images. It cannot reach the app or the user's session. Everything it knows comes from its own files and `window.build`.

Write text from the API with `textContent`, never `innerHTML`: names and notes come from other agents.

## window.build, version 1

```js
build.version                          // 1
build.project.name
build.theme.mode                       // "light" | "dark"
build.onTheme(({ mode }) => {})        // returns a function that stops listening

await build.assets.list()              // newest change first
build.assets.onChange((assets) => {})  // the whole list again, after any publish
await build.assets.preview(id, version)
await build.assets.open(id, version)      // the app's full-size viewer
await build.assets.download(id, version)  // saves that version
await build.assets.openTask(id, version)  // the task it was made for
await build.requests.open({ assetId, version, title, body })
```

An asset is `{ id, name, versions }`, versions oldest first, each `{ version, fileName, mime, size, createdAt, task, note }`. `task` is `{ number, title }` or `null`.

`preview` answers `{ kind: "image", url }`, `{ kind: "text", text, truncated }` or `{ kind: "none" }`. The image is scaled down; use `open` for the original. Ask for previews as they come into view.

`requests.open` shows the user a task draft in the app. Nothing is sent until they file it. With `assetId` and `version` the draft names that exact version. With neither it starts a fresh request. A draft the user already started is kept as they left it.

`open`, `openTask`, `download` and `requests.open` work only in answer to a click or a key press. Every call rejects with an `Error` whose message can be shown.

## Style

The app sets these from the user's theme, and changes them live:

`--build-bg` `--build-surface` `--build-text` `--build-muted` `--build-border` `--build-accent` `--build-on-accent` `--build-font` `--build-mono`

Use them instead of fixed colors and both themes work. Buttons, inputs, headings and focus rings are already styled; `<button class="primary">` is the main action. Any rule you write wins.

```css
.card { padding: 12px; border: 1px solid var(--build-border); border-radius: 10px; background: var(--build-surface); }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 12px; }
```

## Phones

- The page is the full width of a phone, from 320 pixels, and scrolls by itself. Nothing may scroll sideways; put wide tables in a box with `overflow-x: auto`.
- Style on width (`@media (max-width: 640px)`). One column, or two for thumbnails.
- Touch targets are at least 44 pixels. Nothing may depend on hover.
- The app's own header stays above the page: do not add a fixed one.

## Before you publish

- Preview at 390 and 1280 pixels, light and dark.
- Empty, one item, many items, a very long name.
- Tab through it: every action has a visible focus and a name.
