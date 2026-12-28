// Conversation is an additional reader of the immutable commit lists and
// patches shared with Files changed. It retains short excerpts, not whole diffs.
import { readCached, readCachedMany, subscribeCache } from "./localCache.js";
import { reviewCommitsAddress, reviewDiffAddress } from "./taskReviewReads.js";
import { createReviewPatchBodies } from "./taskReviewChanges.js";
import { canReviewRead } from "./taskReviewSupport.js";
import { parseDiff } from "./diff.js";

function commitLists(scope, snapshots) {
  return snapshots.flatMap(snapshot => (snapshot.directories || [])
    .filter(directory => directory.status === "git")
    .map(directory => ({ snapshot, directory, address: reviewCommitsAddress({ ...scope, snapshot, directory }) })));
}

function uniqueCommits(lists, records) {
  const saved = new Map();
  lists.forEach(({ snapshot, directory }, index) => {
    for (const commit of records[index]?.value?.commits || []) {
      const oid = commit.oid || commit.sha;
      const key = JSON.stringify([directory.id, oid]);
      if (!oid || saved.has(key)) continue;
      saved.set(key, { oid, subject: commit.subject, time: commit.time, directoryId: directory.id, revision: snapshot.number });
    }
  });
  return [...saved.values()];
}

function watchCommits(scope, changed) {
  let held = "";
  let stops = [];
  let serial = 0;
  const stop = () => { serial++; stops.forEach(unwatch => unwatch()); };
  return {
    sync(snapshots) {
      const lists = commitLists(scope, snapshots);
      const key = JSON.stringify(lists.map(list => list.address.sub));
      if (key === held) return;
      held = key;
      stop();
      const reload = async () => {
        const current = ++serial;
        const records = await readCachedMany(lists.map(list => list.address));
        if (serial === current) changed(uniqueCommits(lists, records));
      };
      stops = lists.map(({ address }) => subscribeCache(address, reload));
      if (lists.length) void reload();
    },
    stop,
  };
}

function excerpt(rows, anchor) {
  const side = anchor.side === "old" ? "o" : "n";
  const at = rows.findIndex(row => row[side] === Number(anchor.line));
  if (at < 0) return [];
  let start = at;
  while (start > 0 && at - start < 2 && rows[start - 1].t !== "hunk") start--;
  return rows.slice(start, at + 1);
}

function sourceOf(scope, snapshots, anchor) {
  const snapshot = snapshots.find(item => item.id === anchor.snapshot_id);
  const directory = snapshot?.directories?.find(item => item.id === anchor.directory_id);
  if (directory?.status !== "git") return null;
  const comparison = anchor.commit ? { mode: "commit", commit: anchor.commit } : {};
  const source = { ...scope, snapshot, directory };
  return { scope: source, comparison, address: reviewDiffAddress(source, comparison, anchor.path) };
}

async function readPatch(source, { callRpc, active, support }, path) {
  const cached = (await readCached(source.address))?.value;
  if (cached?.patch || !active() || !canReviewRead(support, source.comparison)) return cached;
  const keyFor = () => `unlisted:${path}`;
  const bodies = createReviewPatchBodies({ ...source, callRpc, active, keyFor });
  try {
    await bodies.sync([{ path, contentKey: keyFor() }], new Set([path]));
    return bodies.bodyOf(path);
  } finally {
    bodies.dispose();
  }
}

// Coalesce nearby comments on the same patch. Leave the jump to the original
// anchor usable if a patch is absent, truncated or unreadable.
function watchSnippets({ host, scope, callRpc, onChange }) {
  const requests = new Map();
  const snippets = new Map();
  const waiting = new Map();
  function forget(key) {
    waiting.get(key)?.();
    waiting.delete(key);
    snippets.delete(key);
  }
  let current = new Map();
  let disposed = false;
  const active = () => !disposed;
  function watchMissing(key, source) {
    waiting.set(key, subscribeCache(source.address, () => {
      forget(key);
      queueMicrotask(observe);
    }));
  }
  const load = async (key, job) => {
    const { source, anchor, support } = job;
    const address = source.address.sub;
    if (!requests.has(address)) {
      const read = readPatch(source, { callRpc, active, support }, anchor.path)
        .then(body => parseDiff(body?.patch).find(file => file.path === anchor.path)?.rows || [])
        .catch(() => []).finally(() => requests.delete(address));
      requests.set(address, read);
    }
    const rows = await requests.get(address);
    if (disposed || current.get(key) !== job) return;
    const lines = excerpt(rows, anchor);
    snippets.set(key, lines);
    if (lines.length) onChange();
    else watchMissing(key, source);
  };
  const reveal = (element) => {
    const key = element.dataset.reviewSnippet;
    const job = current.get(key);
    if (!job || snippets.has(key)) return;
    snippets.set(key, []);
    void load(key, job);
  };
  const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      observer.unobserve(target);
      reveal(target);
    }
  }, { root: host, rootMargin: "400px" });
  function observe() {
    if (disposed) return;
    observer?.disconnect();
    for (const button of host.querySelectorAll("[data-review-snippet]")) {
      if (snippets.has(button.dataset.reviewSnippet)) continue;
      if (observer) observer.observe(button);
      else reveal(button);
    }
  }
  function jobsFor(snapshots, rows, support) {
    const jobs = new Map();
    for (const { key, anchor } of rows) {
      if (!anchor) continue;
      const source = sourceOf(scope, snapshots, anchor);
      if (!source) continue;
      const id = JSON.stringify([source.address.sub, anchor.line, anchor.side, canReviewRead(support, source.comparison)]);
      const job = current.get(key);
      jobs.set(key, job?.id === id ? job : { id, source, anchor, support });
    }
    return jobs;
  }
  return {
    read(snapshots, rows, support) {
      const jobs = jobsFor(snapshots, rows, support);
      for (const [key, job] of current) if (jobs.get(key) !== job) forget(key);
      if (jobs.size || current.size) queueMicrotask(observe);
      current = jobs;
      return snippets;
    },
    stop() {
      disposed = true;
      observer?.disconnect();
      waiting.forEach(unwatch => unwatch());
    },
  };
}

export function createReviewConversation({ host, deviceId, projectId, taskId, callRpc, onChange }) {
  const scope = { deviceId, projectId, taskId };
  let commits = [];
  const lists = watchCommits(scope, rows => { commits = rows; onChange(); });
  const snippets = watchSnippets({ host, scope, callRpc, onChange });
  return {
    read(review, rows, support) {
      const snapshots = review?.snapshots || [];
      lists.sync(snapshots);
      return { commits, snippets: snippets.read(snapshots, rows, support) };
    },
    dispose() { lists.stop(); snippets.stop(); },
  };
}
