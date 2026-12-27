// The page API, version 1 (#410, #721). A page can edit files in its
// publishing folder. Asset actions and requests still need a reader's press.

export const PAGE_API = 1;

const REQUEST_WORDS_MAX = { title: 200, body: 10_000 };

const lastChange = ({ versions }) => versions.at(-1).created_at;

const publicVersion = (it) => ({
  version: it.version,
  fileName: it.file_name,
  mime: it.mime,
  size: it.size,
  createdAt: it.created_at,
  task: it.task ? { number: it.task.number, title: it.task.title } : null,
  note: it.note ?? null,
});

/** The assets as a page is told of them, the last changed first. */
export const publicAssets = (library) => [...(library?.assets ?? [])]
  .sort((one, other) => lastChange(other).localeCompare(lastChange(one)))
  .map(({ id, name, versions }) => ({ id, name, versions: versions.map(publicVersion) }));

function listedVersion(library, id, version) {
  const asset = library?.assets.find((it) => it.id === id);
  const listed = asset?.versions.find((it) => it.version === version);
  if (!listed) throw new Error("This project has no such asset version.");
  return { asset, version: listed };
}

const words = (value, name) => {
  if (value === undefined) return "";
  if (typeof value !== "string") throw new Error(`${name} must be text.`);
  return value.slice(0, REQUEST_WORDS_MAX[name]);
};

/**
 * Answers one page's calls. `library()` is the library as last painted, and
 * `actions` does what the app does for a page: `preview`, `open`, `download`
 * and `openTask` take `{ asset, version }`; `request` takes that or null, and
 * the title and body the page suggested. `pressed()` resolves to whether the
 * reader has just pressed something on this page.
 */
export function pageMethods({ library, actions, pressed, files, watchFiles }) {
  const onVersion = (act) => ({ id, version }) => act(listedVersion(library(), id, version));
  const onPress = (act) => async (params) => {
    if (!(await pressed())) throw new Error("Build does this only when the reader presses something on the page.");
    return act(params);
  };
  const methods = new Map([
    ["files.watch", ({ enabled }) => watchFiles(enabled === true)],
    ["files.read", ({ path }) => files.read(path)],
    ["files.write", ({ path, text, revision }) => files.write(path, text, revision)],
    ["files.list", ({ path }) => files.list(path)],
    ["assets.list", () => publicAssets(library())],
    ["assets.preview", onVersion(actions.preview)],
    ["assets.open", onPress(onVersion(actions.open))],
    ["assets.download", onPress(onVersion(actions.download))],
    ["assets.openTask", onPress(onVersion(actions.openTask))],
    ["requests.open", onPress(({ assetId, version, title, body }) => actions.request(
      assetId === undefined ? null : listedVersion(library(), assetId, version),
      { title: words(title, "title"), body: words(body, "body") },
    ))],
  ]);
  return async (method, params) => {
    const answer = methods.get(method);
    if (!answer) throw new Error(`The page API has no ${method}.`);
    return answer(params ?? {});
  };
}
