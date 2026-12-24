// The Assets page (#410), written on the public page API alone, like any page
// an agent publishes.
const $ = (id) => document.getElementById(id);
const state = { assets: [], find: "", open: null };
const previews = new Map();

const latest = (asset) => asset.versions[asset.versions.length - 1];
const kindOf = ({ fileName }) => {
  const dot = fileName.lastIndexOf(".");
  return dot > 0 ? fileName.slice(dot + 1).toUpperCase().slice(0, 6) : "FILE";
};

function sizeOf(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const dayOf = (at) => new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

function make(tag, text = "", className = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

/** One version's picture or opening text. A version never changes, so each is asked for once. */
function previewOf(asset, version) {
  const key = `${asset.id}:${version.version}`;
  if (!previews.has(key)) {
    const asked = build.assets.preview(asset.id, version.version);
    previews.set(key, asked);
    asked.catch(() => previews.delete(key));
  }
  return previews.get(key);
}

function paintPreview(host, asset, version) {
  const wanted = `${asset.id}:${version.version}`;
  if (host.dataset.shows === wanted) return;
  host.dataset.shows = wanted;
  host.replaceChildren(make("span", kindOf(version), "kind"));
  previewOf(asset, version).then((preview) => {
    if (host.dataset.shows !== wanted) return;
    if (preview.kind === "image") {
      const image = make("img");
      image.alt = "";
      image.src = preview.url;
      host.replaceChildren(image);
    }
    if (preview.kind === "text") host.replaceChildren(make("pre", preview.text));
  }).catch(() => { delete host.dataset.shows; });
}

const seen = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    seen.unobserve(target);
    paintPreview(target, target.asset, latest(target.asset));
  }
}, { rootMargin: "200px" });

function card(asset) {
  const version = latest(asset);
  const row = make("li");
  const button = make("button", "", "card");
  const thumb = make("span", "", "thumb");
  thumb.append(make("span", kindOf(version), "kind"));
  thumb.asset = asset;
  const words = make("span", "", "words");
  words.append(
    make("strong", asset.name),
    make("small", `Version ${version.version} · ${dayOf(version.createdAt)}`),
  );
  button.dataset.asset = asset.id;
  button.append(thumb, words);
  button.addEventListener("click", () => openAsset(asset.id));
  row.append(button);
  seen.observe(thumb);
  return row;
}

function emptyWords(shown) {
  if (shown.length) return "";
  if (state.assets.length) return "No asset has that name.";
  return "Files your agents make for this project are kept here, with every version. Ask for the first one.";
}

function paintGrid() {
  const wanted = state.find.trim().toLowerCase();
  const shown = state.assets.filter((asset) => asset.name.toLowerCase().includes(wanted));
  const focused = document.activeElement?.dataset?.asset;
  $("find").hidden = state.assets.length < 2;
  $("status").textContent = emptyWords(shown);
  seen.disconnect();
  $("grid").replaceChildren(...shown.map(card));
  if (focused) $("grid").querySelector(`[data-asset="${CSS.escape(focused)}"]`)?.focus();
}

function chosen() {
  const asset = state.assets.find(({ id }) => id === state.open?.id);
  const version = asset?.versions.find((it) => it.version === state.open.version);
  return version ? { asset, version } : null;
}

function versionRow(asset, version, shown) {
  const row = make("li");
  const button = make("button");
  button.setAttribute("aria-pressed", String(version === shown));
  button.append(make("span", `Version ${version.version}`), make("small", dayOf(version.createdAt)));
  button.addEventListener("click", () => {
    state.open = { id: asset.id, version: version.version };
    paintDetail();
    $("versions").querySelector("[aria-pressed=true]").focus();
  });
  row.append(button);
  return row;
}

function paintDetail() {
  const open = chosen();
  $("browse").hidden = Boolean(open);
  $("detail").hidden = !open;
  if (!open) return;
  const { asset, version } = open;
  $("name").textContent = asset.name;
  $("note").textContent = version.note ?? "";
  $("meta").textContent = `Version ${version.version} · ${version.fileName} · ${sizeOf(version.size)}`;
  $("task").textContent = version.task ? `#${version.task.number} ${version.task.title}` : "";
  $("stage").className = "thumb";
  paintPreview($("stage"), asset, version);
  $("versions").replaceChildren(...[...asset.versions].reverse().map((it) => versionRow(asset, it, version)));
}

function openAsset(id) {
  const asset = state.assets.find((it) => it.id === id);
  state.open = { id, version: latest(asset).version };
  $("said").textContent = "";
  paintDetail();
  window.scrollTo(0, 0);
  $("name").focus();
}

function closeAsset() {
  const id = state.open?.id;
  state.open = null;
  paintDetail();
  if (id) $("grid").querySelector(`[data-asset="${CSS.escape(id)}"]`)?.focus();
}

/** Ask the host for something about the version on screen, and say so when it cannot. */
async function act(ask, doing = "") {
  const { asset, version } = chosen();
  $("said").textContent = doing;
  try {
    await ask(asset.id, version.version);
    $("said").textContent = "";
  } catch (error) {
    $("said").textContent = error.message;
  }
}

/** A new version that arrives while its asset is open moves the view to it only when the newest was showing. */
function take(assets) {
  const before = chosen();
  const following = before && before.version === latest(before.asset);
  state.assets = assets;
  if (following) {
    const now = assets.find(({ id }) => id === before.asset.id);
    if (now) state.open.version = latest(now).version;
  }
  paintGrid();
  paintDetail();
}

$("find").addEventListener("input", ({ target }) => { state.find = target.value; paintGrid(); });
$("new").addEventListener("click", () => {
  build.requests.open().catch((error) => { $("status").textContent = error.message; });
});
$("back").addEventListener("click", closeAsset);
document.addEventListener("keydown", ({ key }) => { if (key === "Escape" && state.open) closeAsset(); });
$("stage").addEventListener("click", () => act(build.assets.open));
$("task").addEventListener("click", () => act(build.assets.openTask));
$("download").addEventListener("click", () => act(build.assets.download, "Downloading…"));
$("request").addEventListener("click", () => act((assetId, version) => build.requests.open({ assetId, version })));

build.assets.onChange(take);
build.assets.list().then(take, (error) => { $("status").textContent = error.message; });
