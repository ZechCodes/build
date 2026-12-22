# Work Isolation — Primitives

Companion to the binding `planning/v2/Work Isolation Spec.md`, which absorbed every decision here; where the two
disagree the spec wins. **The rule:** two ways to materialize a checkout, one caller — everyone keeps talking to
`WorktreeManager` and the variation lives behind `IsolationBackend`, so no `match Isolation` is written outside
`bridge/src/isolation/`, save the carve-outs §0.1 pins.

## `bridge/src/isolation/mod.rs` — the types, the markers, the trait
- **`Isolation`**: the choice as a value — `ALL`, `wire`, `from_wire`, `of(&Path)`. `of` is the one authority on what
  an existing checkout is (two `stat`s, no git, no record) and never consults a setting, a record, or a caller's
  memory.
- **`checkout_name(path: &Path) -> Option<String>`**, beside `of`: §4.1's one rule — a checkout is called by its
  directory basename, whatever made it — owned once, in the shape of `of` (a path with no basename is no checkout
  either). `WorktreeBackend` reads git's registry name through it and `summarize_checkout` names `ExternalWorktree`
  through it, so no backend writes the rule again.
- **`local_branch_ref(branch: &str) -> String`** — `refs/heads/<branch>`, spelled here because both sides of the
  seam use it (the façade finds, cuts and deletes branches by it in the project repo; a backend checks one out by
  it), so no caller writes the prefix again.
- **`checkout_git_dir(checkout: &Path) -> Result<PathBuf, WorktreeError>`** (main's `admin_dir_of` renamed): where a
  checkout keeps its git directory — `<checkout>/.git` for a clone or a main checkout, and whatever the `gitdir:`
  pointer names for a linked worktree, a relative one resolved against the directory holding it. Both markers below sit
  in that directory, so it is spelled once and no backend spells a marker path.
- **The markers**, both found through `checkout_git_dir`: `COW_MARKER` (the file name under `.git`) with
  `write_cow_marker(checkout, project)` and `cow_marker_names(checkout, project) -> bool`, and `BranchTeardown`
  (`deletes-branch` | `keeps-branch`) in `BRANCH_TEARDOWN_MARKER`, with `record_branch_teardown(checkout, teardown)`,
  `branch_teardown(checkout)` and `teardown_in_git_dir(git_dir)` for a caller that already holds the directory. §4.6's
  name and format are one fact with one owner, here because `Isolation::of` reads it in stage 1 before `cow.rs` exists;
  the three places that touch it — `Isolation::of`, `materialize`, `verify`/`discover` — spell none. Writing the
  teardown marker and reading it off a standing checkout are isolation-blind for the same reason: a clone's lands in its
  own `.git` beside `COW_MARKER`, a linked worktree's in the entry git keeps for it in the project.
- **`ResolvedIsolation`** `{ isolation: Isolation, downgrade: Option<String> }` (§5.2): what a checkout is being made
  as, and the sentence saying why it is not what was asked for — one answer, decided once by
  `AppState::resolved_isolation` and carried whole through the verb that asked. `honoured(isolation)` and
  `downgraded(reason)` are its constructors, so the fact that a downgrade lands on the isolation every volume can make
  is spelled here rather than at the resolver.
- **`IsolationAvailability`** `{ cow: Result<(), String> }` (§1.3): can a clone be made here, and if not, the sentence
  a control shows. One constructor, `of(project, worktrees_root)`, wraps `cow_availability`; a hand-written `impl
  Serialize` emits §5.4's `{"cow": bool, "reason": string|null}`. Its one behavioral method, `lock_reason(&self,
  isolation) -> Option<&str>` (`Worktree` never locked, `Cow` locked by `cow.as_ref().err()`), owns the fact that `cow`
  is the one isolation a volume can lock — the ownership that keeps the variant out of `app.rs`, where the resolver and
  the refusal ask it.
- **`IsolationBackend`**: `kind`, `materialize`, `verify`, `publish`, `sync_base`, `remove`, `discover`, `prune`,
  `holds_record`, `teardown_record`, each answering `Result<_, WorktreeError>`. Each is whole — no caller sequences
  two for one outcome — and none knows of runs, plans, threads, settings or naming. Branch cutting and deletion are
  absent by design: project-repo work, identical for both, so the façade owns them.
- **`prune(&self, project: &Path) -> Result<(), WorktreeError>`** is the eighth primitive: stale-record cleanup is a
  per-isolation variation — a linked worktree leaves a record in `.git/worktrees`, a clone leaves none — so it takes
  the shape of `publish`/`sync_base`: real work in `WorktreeBackend`, `Ok(())` in `CowBackend`. §3's "best effort" is
  the façade's policy; no backend logs or swallows.
- **`holds_record(&self, project: &Path, name: &str) -> Result<bool, WorktreeError>`** is the ninth: `prune`'s question
  asked of one name. `WorktreeBackend` answers `repo.find_worktree(name).is_ok()`, `CowBackend` `false` — a clone's
  only trace is its directory, which the façade already tests. Without it the uniqueness check would query git's
  registry itself, leaving that variation outside the trait.
- **`teardown_record(&self, project: &Path, name: &str) -> Result<Option<BranchTeardown>, WorktreeError>`** is the
  tenth: what teardown of a checkout called `name` owns, read from the backend's own record of it — the one
  per-isolation fact about the teardown marker, because a checkout whose directory is gone can no longer be asked
  itself. `WorktreeBackend` answers from `<commondir>/worktrees/<name>/` (`Some`, an unmarked registration included,
  and `Ok(None)` when git holds no registration); `CowBackend` answers `Ok(None)`, because a clone leaves no trace the
  project can vouch for.
- `WorktreeError` moves here (§2) — the trait's signatures are its most public use — and `worktree.rs` re-exports it,
  so `isolation/` imports nothing from the façade. It gains three variants for the failures where no git command ran,
  so none of them may render as one: `NotABuildCheckout(PathBuf)`, `"not a Build checkout: {0}"`;
  `IsolationUnavailable(String)`, `"{0}"`, `lock_reason`'s sentence carried as an error; and `Refused(String)`,
  `"{0}"`, everything the façade itself will not do. `Command(String)`, `"git command failed: {0}"`, is left to
  `From<GitError>` alone.

## `run_git` / `run_git_with_deadline` — `bridge/src/git_process.rs`
The owner of "one git child, both streams in the failure", spawning a child in one place. Stage 1 introduces
`fn run_git(dir: &Path, args: &[&str]) -> Result<String, GitError>`: stdout on success, and on failure the command
plus everything git said on both streams (a conflicting merge reports "CONFLICT …" on stdout). `From<GitError>`
carries it into `WorktreeError` and `OrchestratorError`, so no caller writes a git-failure sentence of its own.
Stage 3 adds `fn run_git_with_deadline(dir: &Path, args: &[&OsStr]) -> std::io::Result<Output>`: the same child, no
terminal prompt (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=Never`), pipes drained, killed at a 30s deadline as
`ErrorKind::TimedOut`. `run_git` delegates to it, and `bounded_git_fetch` and the clone backend's two fetches call it
directly for the raw `Output` (§2).

## The two backends
**`WorktreeBackend`** (`bridge/src/isolation/worktree.rs`). Stage 1, moved code. Owns every `git worktree` invocation
and every `find_worktree` in the tree, `git worktree prune` included (§8.2) as its `prune`, the registry lookup the
façade used to make as its `holds_record`, and the registry entry the façade used to address by hand — main's
`admin_dir_for` — as its `teardown_record`. `publish`/`sync_base` are `Ok(())` — the project repo already holds the
refs. Those no-ops, and `CowBackend`'s `Ok(())` `prune`, make both isolations one call site.

**`CowBackend`** (`bridge/src/isolation/cow.rs`). `clone_tree(src, dst)` is the one platform call (`clonefile` on
macOS, a `FICLONE` walk on Linux); the probe runs it on a file, so cloning is written once. `materialize` runs §4.5's
steps in order and unwinds the directory on any failure; `verify`/`discover` ask `cow_marker_names`.
`publish`/`sync_base` are one fetch each in opposite directions, **by path**: a clone has no configured remote, so
`configured_remote_for_branch` stays in `worktree.rs`.

## `cow_availability` — `bridge/src/isolation/probe.rs`
`fn cow_availability(project, worktrees_root) -> Result<(), String>`: four ordered checks, first failure wins, each
carrying the exact sentence the controls show. The `Err` is user copy, not a log line: the probe writes every volume
reason so neither app nor SPA writes one, and it never caches. Whether a project is registered is no fact of a volume,
so that sentence is `app.rs`'s.

## `bridge/src/worktree.rs` — the façade
**`describe_checkout(path, base_branch, now)`** summarizes a checkout **from the checkout alone**, so a clone and a
linked worktree are one function and no project repository is passed; `parse_worktree_block` shrinks to a path-only
porcelain parser feeding the worktree backend's `discover`. `Isolation::of` is the whole of its gate, which the
project's own checkout cannot pass, so the summary itself is one function down —
`summarize_checkout(path, isolation, base_branch, now)` — which `describe_checkout` calls through the gate and
`WorktreeManager::describe_primary` calls with the default isolation (spec §4.1). "Alone" holds because
`ExternalWorktree.name` is the checkout's directory basename in both isolations, so `resolve_worktree_name`'s registry
walk (worktree.rs:901) is deleted and no per-isolation name resolution is left unnamed in the façade: Build's own
checkouts have the two equal by construction and `git worktree add <dir>` names a hand-made one after its directory;
where they part — a directory renamed after registration — `remove` finds no record, already success, and `prune`
clears the stale one. That is the one behavior change stage 1 carries (spec §0.6, §4.1). `ExternalWorktree` gains
`pub isolation: Isolation` from `Isolation::of(path)?` — the function already answers an `Option`, so a path that is
no Build checkout is described by nobody rather than as a `Worktree`: one condition with `backend_of`'s one answer.
`external_worktrees_json` emits it as `"isolation"` (§4.1).
**`WorktreeManager`** is the one seam, same name and callers as today, holding `repo_path`, `worktrees_root` and both
backends. `create*`/`restore` take the resolved `Isolation`; everything else reads `Isolation::of(path)`. It owns
naming and uniqueness — `name_taken` keeps its answer and its isolation-blindness but not its body. "Does some backend
hold a record of this name" is one question the façade asks twice today (worktree.rs:249 and :204's collision loop), so
one private `record_held(&self, name) -> Result<bool, WorktreeError>` owns that walk, both callers ask it, and being
fallible it makes `name_taken` fallible too. It owns branch cutting and deletion, the common `restore` checks,
publish-before-read ordering, the union `discover`, `availability()` from `IsolationAvailability::of`, and
`merge_into_base`, which absorbs `Orchestrator::merge_into_base` and `app::merge_external_branch`. It owns one rule
about the teardown marker too: a checkout still on disk is asked directly through `branch_teardown`, a vanished one
through the backends' `teardown_record`, and `None` — nothing in the project able to vouch for the branch — is
`remove`'s refusal, which leaves the branch standing, and the point where `restore` falls back to the caller's
`UnregisteredRestore`. No setting or record
is read here. `backend(Isolation)`, keyed on a resolved isolation, and `backend_of(&Path)`, keyed on `Isolation::of`,
are the whole of keyed dispatch — nowhere else is a `match Isolation` written or a backend field reached for. Both
resolve through `backends()`, the one list of backends: an array with one slot per `Isolation::ALL` entry, keyed to the
enum by length, so a new isolation cannot be added without declaring its slot (`None` until its backend exists). Four
primitives have nothing to key on, and each owns one walk over `every_backend()` — the backends this build has, that
array with the empty slots dropped — that no caller repeats: `record_held` walks `holds_record` (a name carries no
isolation), `teardown_record` walks `teardown_record` (nor does a vanished checkout), `remove_checkout(path)` (§3)
walks `remove` (a gone checkout carries none), `prune` walks `prune`. Walking
the array rather than `Isolation::ALL` keeps `backend()` from being asked for an absent backend mid-walk. So `remove_checkout` is `record_held`'s fallible sibling and never asks
`backend_of`: absence is success for every backend's `remove`, so present and gone are one unconditional path. `prune`
alone returns nothing, being the one place turning a backend's `Err` into a log line; the record clearing `restore`
does before recreating a vanished checkout (worktree.rs:285) is that `prune`, and a record whose directory still stands
is not stale, so `materialize`'s own error is then the honest answer. `backend_of` on a path whose `Isolation::of` is
`None` is `WorktreeError::NotABuildCheckout(path)`: no git command ran, so the variant rendering "git command failed"
would name the wrong cause.

## `AppState::resolved_isolation` — `bridge/src/app.rs`
`fn resolved_isolation(&self, project_id) -> ResolvedIsolation` (§5.2) puts
`project.isolation.unwrap_or(self.isolation)` to `availability.lock_reason`: `None` is
`ResolvedIsolation::honoured(requested)`, `Some(reason)` is `ResolvedIsolation::downgraded(reason)`. One function
decides the downgrade and hands back the sentence announcing it, as one value rather than a pair every verb has to
carry in two fields. The refusal `settings.set` and `project.set_isolation` share is that question asked before the setting is stored:
one private `accept_isolation` parses the wire word and is `availability.lock_reason(parsed).map_or(Ok(()), refuse)`.
Neither spells a variant — which isolation a volume can lock is `IsolationAvailability`'s fact — so
`Isolation::from_wire` is all §0.1 still carves out. `settings.get` owns the one availability sentence about a registry
rather than a volume: with no project registered the device itself answers, from the Rift CLI capability check
plus the worktrees-root path check (§5.4). The orchestrator holds no isolation state: creation entry points take the isolation as an
argument, and the reason, when present, joins the events a create already writes.

Every lifecycle verb that cuts or restores a checkout asks the resolver in its decide phase, under the lock, and
carries the `ResolvedIsolation` from there: its `isolation` into the job's own `perform`, where it is the last argument
of the façade creator, and its `downgrade` into the epilogue, where the apply phase says it — on the run's conversation
(`note_isolation_downgrade`), or in the answer for a bare worktree, which has no conversation to say it on. The board
row the verb reserves carries the same resolved answer (`PendingRow::isolated_as`, `"isolation"` on the wire beside the
row's state), so the row a create stands behind says how the checkout is being made before there is a checkout to ask;
a verb that makes none — a discard, an adoption of one already on disk — names no isolation, because what is on disk
describes itself.

## `spa/src/core/isolation.js`
Mirrors `core/defaultHarness.js`: `ISOLATIONS` (the client's only naming table), `isolationLabel`, `isolationOf`,
`isolationLockReason`, `isolationOptionsHtml`, `isolationFieldHtml`, `isolationPanelHtml`, `mountIsolation`, plus
`ACCOUNT_ISOLATION` and `projectIsolationTarget` (§7). `isolationLabel(name)` is the table's answer for one wire word,
defaulted to a git worktree for a word this client cannot read, so the Settings projects list names a row's effective
isolation without spelling either name itself. `isolationFieldHtml` is the control alone — the select and the lock,
saved and error lines `mountIsolation` reaches for by `data-isolation` hook — and both views paint it, which is what
lets "neither view learns a locked look" hold; `isolationPanelHtml` is that field wrapped in the account's own heading
and hint, so the project sheet takes the field without the account's copy. Pure except `mountIsolation`, which owns the
one save/refuse/repaint cycle — save, then repaint from the payload the bridge answered with, so the control lands on
what the bridge holds. It is written once because `mountIsolation(host, {callRpc, target, settings})` takes a target —
an RPC name, its fixed params, and whether that target can inherit — and calls
`callRpc(target.rpc, {...target.params, isolation})`, the wire word or `null` for inherit. `target.inherits`, not the
presence of a label, is what decides whether "no choice" is a choice or the default; the label is copy and decides
nothing. `settings` is the payload the caller already holds: a project surface hands over its row, the settings page
hands over nothing and the control reads `settings.get` itself, so a bridge that refuses costs that panel its select
and nothing else on the page. `ACCOUNT_ISOLATION` (`settings.set`, no params, no inherit).
`projectIsolationTarget(project)` keys `project.set_isolation` on the `project.list` row's `project_id` and builds
`inheritLabel` from its `isolation_default` through `isolationLabel`, so §7's "Account default (Git worktree)" is
composed once from a fact the bridge owns. Neither view learns a variant name, a label, an RPC shape or a locked look.

## Boundaries and test seams
Dependencies run one way: `app`/`orchestrator` → `worktree.rs` (façade) → `isolation/` → `git_process.rs` → nothing.
`cow` tests need a cloning filesystem, so a helper in `cow.rs`'s tests returns the reason and skips aloud, the probe
test asserts that negative, and `git_process.rs` is tested on a git that never returns.
