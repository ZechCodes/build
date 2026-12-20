export const gitStat = { files_changed: 0, insertions: 0, deletions: 0 };
export const oldHead = "a".repeat(40);
export const pushedHead = "b".repeat(40);
export const gitStatus = (head, path = "/repo/a") => ({
  head, path, status_key: head, branch: "dev", repo_state: "clean", upstream: null,
  ahead: null, behind: null, stash_count: 0, files: [], files_truncated: false, stat: gitStat,
});
export const gitLog = (head) => ({
  branch: "dev", newest: head, more: false, reset: false,
  commits: [{ hash: head, short: head.slice(0, 7), subject: "Synthetic commit", time: 100, author: "Author", email: "" }],
});
export const gitFact = (head) => ({
  head, status_key: head, status: gitStatus(head), log: gitLog(head),
  unpushed: { base: { kind: "empty" }, published: false, commits: [], diff_key: "summary" },
  diff: null, diff_bytes: 0,
});
