//! Keeping a project source's base branch in step with its remote (#267).
//!
//! A workspace is cut from the source's local base branch, so a base that
//! has fallen behind its remote hands every new workspace old code. One sync
//! fetches the base branch alone, then moves it forward only when that is a
//! fast-forward: never a merge, rebase, reset or force. A base that cannot be
//! moved without risking work (commits the remote lacks, uncommitted changes,
//! an operation in progress, the branch checked out in another worktree) is
//! left exactly as it is and the reason is reported.
//!
//! Where the base is checked out in the source's own checkout, git's
//! `merge --ff-only --no-overwrite-ignore` moves it with its files. Anywhere
//! else (another branch, a detached HEAD) only the ref moves, by a
//! compare-and-swap `update-ref`, and no working tree is touched. Neither
//! happens while a rebase or bisect of the base, or a merge, cherry-pick or
//! revert on it, is part-way through in any worktree ([`in_progress`]). The
//! checkout, once started, is let finish ([`checkout`]); a workspace cut
//! never starts one, and leaves it to the service, branching from the
//! fetched commit when the checkout would go through ([`sync_base_for_a_cut`]).
//!
//! Every git it starts runs as nobody's command ([`git`]): no prompt of any
//! kind, no hooks, no maintenance, killed at its deadline. The url the fetch
//! uses is the one git resolves, checked by [`usable_remote_url`] before git
//! sees it, and the branch fetched is the one the base follows
//! ([`upstream`]).

mod checkout;
mod git;
mod in_progress;
mod observation;
pub(crate) use observation::{GitSyncInputs, GitSyncObservation};
mod reason;
#[cfg(test)]
mod tests;
mod upstream;

use crate::git_process::said_before_deadline;
use crate::lifecycle::refuse_unusable_branch_name;
use crate::remote_url::usable_remote_url;
use crate::timing::workspace_review::{self as profile, Stage};
use git::{sync_git, sync_git_within};
pub use reason::without_credentials;
use reason::{fetch_failure, fetch_timeout};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// An unfinished Git operation on a named branch in any checkout of a source.
/// Review actions consult this before Git's branch placement checks, because
/// rebase and bisect can leave the branch temporarily detached.
pub(crate) fn unfinished_on_branch(repo: &git2::Repository, branch: &str) -> Option<String> {
    in_progress::unfinished_on(repo, branch)
}

/// How long a workspace cut waits on a source's fetch before it goes ahead
/// from the base as it stands.
pub const CUT_FETCH_DEADLINE: Duration = Duration::from_secs(10);

/// How long the service's and the Sync now button's fetch may run.
pub const SERVICE_FETCH_DEADLINE: Duration = Duration::from_secs(30);

/// Whether a sync may fast-forward the source's own checkout, files and all.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Checkout {
    /// Yes, killed at this cap.
    Within(Duration),
    /// No: a workspace cut, which waits on nothing but its fetch. A base
    /// checked out in the source's checkout and behind is left for the
    /// service ([`SyncOutcome::CheckoutLeft`]) when nothing would stop it,
    /// and skipped with the reason when something would.
    Leave,
}

/// Whether a sync asks the remote first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fetch {
    /// Fetch the base branch, killed at the deadline.
    Within(Duration),
    /// Move the base to what was fetched last, without the network.
    Skip,
}

/// A sync that could not reach or read the remote.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Failure {
    /// A sentence, with any credentials git echoed taken out.
    pub reason: String,
    /// The remote wanted something only a person can give, and git or ssh
    /// said so: a password, or a key whose passphrase nobody can type. The
    /// service stops asking until someone syncs the source by hand. A
    /// security key waiting for a touch says nothing Build can read (ssh
    /// shows that notice only on a terminal), so it reads as a timeout.
    pub needs_you: bool,
    /// The fetch did not finish within its deadline. Not a person's problem
    /// by itself: the service tries again.
    pub timed_out: bool,
}

/// What one sync did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SyncOutcome {
    UpToDate,
    FastForwarded {
        commits: usize,
    },
    /// Left as it was, and why.
    Skipped(String),
    Failed(Failure),
    NoRemote,
    /// A cut's sync found the base checked out in the source's checkout and
    /// behind, with nothing in the way of fast-forwarding it. Moving its
    /// files can take minutes, so the cut left that to the service and
    /// branches from `cut_from`, the commit the base is moving to (#271).
    CheckoutLeft {
        cut_from: String,
    },
}

/// One sync's outcome, and where the base stands against its remote after it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyncReport {
    pub outcome: SyncOutcome,
    /// Commits the base has that the remote does not.
    pub ahead: usize,
    /// Commits the remote has that the base does not.
    pub behind: usize,
    /// The remote answered a fetch in this sync.
    pub fetched: bool,
}

/// Sync the base branch `base_branch` of the checkout at `path` with its
/// remote. Never fails: what went wrong is the outcome.
pub fn sync_base(path: &Path, base_branch: &str, fetch: Fetch) -> SyncReport {
    sync_base_with(
        path,
        base_branch,
        fetch,
        Checkout::Within(checkout::CHECKOUT_CAP),
    )
}

/// Record mutations and Git projection inputs while the caller holds the
/// common Git directory lock.
pub(crate) fn sync_base_observing_git(
    path: &Path,
    base_branch: &str,
    fetch: Fetch,
    baseline: Option<Arc<GitSyncInputs>>,
) -> (SyncReport, GitSyncObservation) {
    let before = GitSyncInputs::read(path).ok();
    let mut checkout_attempted = false;
    let report = run_base_sync(
        path,
        base_branch,
        Checkout::Within(checkout::CHECKOUT_CAP),
        |sync, report| sync.run(fetch, report, &mut checkout_attempted),
    );
    (
        report,
        GitSyncObservation::new(path, before, baseline, checkout_attempted),
    )
}

/// [`sync_base`] for a workspace cut: the fetch and a move of the ref alone,
/// never the source's own checkout, so the cut waits on nothing but the
/// fetch's deadline. A base checked out there and behind answers
/// [`SyncOutcome::CheckoutLeft`] with the commit to cut from, when the
/// checkout's fast-forward would go through.
pub fn sync_base_for_a_cut(path: &Path, base_branch: &str, fetch: Fetch) -> SyncReport {
    sync_base_with(path, base_branch, fetch, Checkout::Leave)
}

/// [`sync_base`], with the checkout's own cap named.
#[cfg(test)]
fn sync_base_capped(
    path: &Path,
    base_branch: &str,
    fetch: Fetch,
    checkout_cap: Duration,
) -> SyncReport {
    sync_base_with(path, base_branch, fetch, Checkout::Within(checkout_cap))
}

fn sync_base_with(path: &Path, base_branch: &str, fetch: Fetch, checkout: Checkout) -> SyncReport {
    run_base_sync(path, base_branch, checkout, |sync, report| {
        sync.run(fetch, report, &mut false)
    })
}

fn run_base_sync(
    path: &Path,
    base_branch: &str,
    checkout: Checkout,
    run: impl FnOnce(BaseSync<'_>, &mut SyncReport) -> Step<SyncOutcome>,
) -> SyncReport {
    let mut report = SyncReport {
        outcome: SyncOutcome::UpToDate,
        ahead: 0,
        behind: 0,
        fetched: false,
    };
    report.outcome = match BaseSync::prepare(path, base_branch, checkout)
        .and_then(|sync| run(sync, &mut report))
    {
        Ok(outcome) | Err(outcome) => outcome,
    };
    report
}

/// A step of a sync: the next thing it needs, or the outcome it ends on.
type Step<T> = Result<T, SyncOutcome>;

fn failed(reason: impl Into<String>) -> SyncOutcome {
    SyncOutcome::Failed(Failure {
        reason: reason.into(),
        needs_you: false,
        timed_out: false,
    })
}

fn open(path: &Path) -> Step<git2::Repository> {
    git2::Repository::open(path)
        .map_err(|error| failed(format!("Build cannot open {}: {error}", path.display())))
}

/// A sync whose branch, remote, remote branch and url have all been
/// checked.
struct BaseSync<'a> {
    path: &'a Path,
    base: &'a str,
    remote: String,
    /// The branch on `remote` the base follows.
    followed: String,
    /// Whether, and for how long, the source checkout's fast-forward may run.
    checkout: Checkout,
}

#[derive(PartialEq, Eq)]
enum RefTip {
    Object(git2::Oid),
    Symbolic(Vec<u8>),
}

impl RefTip {
    fn of(reference: &git2::Reference<'_>) -> Result<Self, git2::Error> {
        reference
            .target()
            .map(Self::Object)
            .or_else(|| {
                reference
                    .symbolic_target_bytes()
                    .map(|name| Self::Symbolic(name.to_vec()))
            })
            .ok_or_else(|| git2::Error::from_str("ref has no target"))
    }
}

impl<'a> BaseSync<'a> {
    fn prepare(path: &'a Path, base: &'a str, checkout: Checkout) -> Step<Self> {
        refuse_unusable_branch_name(base).map_err(failed)?;
        let repo = open(path)?;
        let upstream = upstream::upstream_of(&repo, base).ok_or(SyncOutcome::NoRemote)?;
        let remote = upstream.remote;
        if remote.starts_with('-') || !git2::Remote::is_valid_name(&remote) {
            return Err(failed(format!(
                "{remote} is not a remote name Git accepts."
            )));
        }
        refuse_unusable_branch_name(&upstream.branch).map_err(failed)?;
        let sync = Self {
            path,
            base,
            remote,
            followed: upstream.branch,
            checkout,
        };
        sync.refuse_unusable_url()?;
        Ok(sync)
    }

    /// The url git will fetch from, rewrites applied, held to the check every
    /// remote a client names is held to.
    fn refuse_unusable_url(&self) -> Step<()> {
        let url = sync_git(self.path, &["remote", "get-url", "--", &self.remote])
            .map_err(|error| failed(without_credentials(&error)))?;
        usable_remote_url(url.trim()).map(drop).map_err(|why| {
            failed(format!(
                "{} is not a location Build will fetch from. {}",
                self.remote,
                without_credentials(&why)
            ))
        })
    }

    fn run(
        &self,
        fetch: Fetch,
        report: &mut SyncReport,
        checkout_attempted: &mut bool,
    ) -> Step<SyncOutcome> {
        if let Fetch::Within(deadline) = fetch {
            self.fetch(deadline)?;
            report.fetched = true;
        }
        let repo = open(self.path)?;
        let local = oid(
            &repo,
            &self.local_ref(),
            format!("This checkout has no branch {}.", self.base),
        )?;
        let upstream = oid(&repo, &self.tracking_ref(), self.no_followed_branch())?;
        let (ahead, behind) = repo.graph_ahead_behind(local, upstream).map_err(|error| {
            failed(format!(
                "Build cannot compare {} with {}: {error}",
                self.base, self.remote
            ))
        })?;
        (report.ahead, report.behind) = (ahead, behind);
        if behind == 0 {
            return Ok(SyncOutcome::UpToDate);
        }
        if ahead > 0 {
            let commits = if ahead == 1 { "commit" } else { "commits" };
            return Err(SyncOutcome::Skipped(format!(
                "{} has {ahead} {commits} {} does not.",
                self.base, self.remote
            )));
        }
        self.fast_forward(&repo, local, upstream, checkout_attempted)?;
        report.behind = 0;
        Ok(SyncOutcome::FastForwarded { commits: behind })
    }

    fn local_ref(&self) -> String {
        format!("refs/heads/{}", self.base)
    }

    /// Where the fetch keeps the followed branch: the remote-tracking ref
    /// `git fetch` would write for it.
    fn tracking_ref(&self) -> String {
        format!("refs/remotes/{}/{}", self.remote, self.followed)
    }

    fn no_followed_branch(&self) -> String {
        format!("{} has no branch {}.", self.remote, self.followed)
    }

    /// Fetch the followed branch alone into its remote-tracking ref, and
    /// nothing else: no tags, no submodules. No `+`: a remote whose branch
    /// was rewritten is refused by git, not followed.
    fn fetch(&self, deadline: Duration) -> Step<()> {
        let _fetch = profile::stage(Stage::Fetch);
        let refspec = format!("refs/heads/{}:{}", self.followed, self.tracking_ref());
        let args = [
            "fetch",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--",
            &self.remote,
            &refspec,
        ];
        match sync_git_within(self.path, &args, deadline) {
            Ok(output) if output.status.success() => Ok(()),
            Ok(output) => Err(fetch_failure(
                &String::from_utf8_lossy(&output.stderr),
                &self.remote,
                self.no_followed_branch(),
            )),
            Err(error) if error.kind() == std::io::ErrorKind::TimedOut => Err(fetch_timeout(
                &String::from_utf8_lossy(said_before_deadline(&error).unwrap_or_default()),
                &self.remote,
                deadline,
            )),
            Err(error) => Err(failed(format!("Build could not run git: {error}"))),
        }
    }

    fn fast_forward(
        &self,
        repo: &git2::Repository,
        old: git2::Oid,
        new: git2::Oid,
        checkout_attempted: &mut bool,
    ) -> Step<()> {
        if let Some(unfinished) = in_progress::unfinished_on(repo, self.base) {
            return Err(SyncOutcome::Skipped(unfinished));
        }
        match Placement::of(self.path, &self.local_ref())? {
            Placement::Here => match self.checkout {
                Checkout::Within(cap) => checkout::fast_forward_checkout(
                    repo,
                    self.path,
                    &self.tracking_ref(),
                    cap,
                    checkout_attempted,
                ),
                Checkout::Leave => {
                    checkout::refuse_what_would_stop(repo, old, new)?;
                    Err(SyncOutcome::CheckoutLeft {
                        cut_from: new.to_string(),
                    })
                }
            },
            Placement::Elsewhere(path) => Err(SyncOutcome::Skipped(format!(
                "{} is checked out in {}.",
                self.base,
                path.display()
            ))),
            Placement::Nowhere => {
                fast_forward_ref(self.path, self.base, &old.to_string(), &new.to_string())
                    .map_err(SyncOutcome::Skipped)
            }
        }
    }
}

fn oid(repo: &git2::Repository, name: &str, missing: String) -> Step<git2::Oid> {
    repo.refname_to_id(name)
        .map_err(|_| SyncOutcome::Skipped(missing))
}

/// Move `refs/heads/<branch>` from `old` to `new` only if it still reads
/// `old`: git's compare-and-swap. A ref that moved in between keeps whatever
/// it moved to.
fn fast_forward_ref(path: &Path, branch: &str, old: &str, new: &str) -> Result<(), String> {
    let name = format!("refs/heads/{branch}");
    let message = format!("Build: fast-forward {branch} to its remote");
    sync_git(path, &["update-ref", "-m", &message, "--", &name, new, old])
        .map(drop)
        .map_err(|_| {
            format!("{branch} moved while Build was fast-forwarding it, so it was left as it is.")
        })
}

/// Where the base branch is checked out, if anywhere.
enum Placement {
    /// In the checkout being synced.
    Here,
    /// In another worktree of the same repository.
    Elsewhere(PathBuf),
    Nowhere,
}

impl Placement {
    fn of(path: &Path, local_ref: &str) -> Step<Self> {
        let listed = sync_git(path, &["worktree", "list", "--porcelain"])
            .map_err(|error| failed(format!("Build cannot list the worktrees: {error}")))?;
        let Some(holder) = worktree_holding(&listed, local_ref) else {
            return Ok(Self::Nowhere);
        };
        if same_directory(&holder, path) {
            Ok(Self::Here)
        } else {
            Ok(Self::Elsewhere(holder))
        }
    }
}

/// The worktree `git worktree list --porcelain` says has `local_ref` checked
/// out.
fn worktree_holding(listed: &str, local_ref: &str) -> Option<PathBuf> {
    listed.split("\n\n").find_map(|entry| {
        let mut path = None;
        let mut holds = false;
        for line in entry.lines() {
            if let Some(worktree) = line.strip_prefix("worktree ") {
                path = Some(PathBuf::from(worktree));
            }
            holds |= line.strip_prefix("branch ") == Some(local_ref);
        }
        path.filter(|_| holds)
    })
}

fn same_directory(left: &Path, right: &Path) -> bool {
    match (left.canonicalize(), right.canonicalize()) {
        (Ok(left), Ok(right)) => left == right,
        _ => left == right,
    }
}

/// One sync at a time per repository: linked checkouts share refs, so the
/// service, cuts and review merges hold the same canonical Git directory.
///
/// Taken only after any reservation (#11 S9): while one is held, this thread
/// may not reserve, and the hold is pinned to the thread that counted it.
pub struct SyncLock {
    path: PathBuf,
    _hold: crate::app::scopes::GitHold,
}

#[cfg(test)]
thread_local! {
    static TEST_WAIT_WITNESS: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(crate) fn install_test_sync_lock_wait_witness(witness: impl FnOnce() + 'static) {
    TEST_WAIT_WITNESS.with_borrow_mut(|slot| *slot = Some(Box::new(witness)));
}

fn held_checkouts() -> &'static (
    std::sync::Mutex<std::collections::HashSet<PathBuf>>,
    std::sync::Condvar,
) {
    static HELD: std::sync::OnceLock<(
        std::sync::Mutex<std::collections::HashSet<PathBuf>>,
        std::sync::Condvar,
    )> = std::sync::OnceLock::new();
    HELD.get_or_init(Default::default)
}

impl SyncLock {
    pub(crate) fn identity(&self) -> &Path {
        &self.path
    }

    /// Acquire a set in common-Git-dir order, with aliases deduplicated.
    /// The whole acquisition has one bounded deadline; partial holds drop on failure.
    pub(crate) fn acquire_many(paths: &[PathBuf], within: Duration) -> Result<Vec<Self>, String> {
        crate::app::scopes::assert_git_order();
        let mut identities: Vec<_> = paths.iter().map(|path| sync_lock_identity(path)).collect();
        identities.sort();
        identities.dedup();
        let deadline = std::time::Instant::now() + within;
        identities
            .iter()
            .map(|path| {
                Self::acquire(
                    path,
                    deadline.saturating_duration_since(std::time::Instant::now()),
                )
                .map(|(held, _)| held)
                .ok_or_else(|| "Another source operation is still running; try again.".to_string())
            })
            .collect()
    }

    /// The repository at `path`, once no other source operation holds it,
    /// waiting at most `within`. The flag reports contention only; the prior
    /// holder might have mutated Git without fetching.
    pub fn acquire(path: &Path, within: Duration) -> Option<(Self, bool)> {
        let _lock = profile::stage(Stage::SourceLock);
        crate::app::scopes::assert_git_order();
        let path = sync_lock_identity(path);
        let (held, released) = held_checkouts();
        let expiry = std::time::Instant::now() + within;
        let mut guard = held.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut waited = false;
        while guard.contains(&path) {
            #[cfg(test)]
            if let Some(witness) = TEST_WAIT_WITNESS.with_borrow_mut(Option::take) {
                witness();
            }
            waited = true;
            let left = expiry.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                return None;
            }
            guard = released
                .wait_timeout(guard, left)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
        guard.insert(path.clone());
        let hold = crate::app::scopes::GitHold::enter();
        Some((Self { path, _hold: hold }, waited))
    }
}

/// A SyncLock held by another thread until dropped: tests stand in for a
/// concurrent Git holder this way, because the thread that holds Git may not
/// then reserve (#11 S9).
#[cfg(test)]
pub(crate) struct ElsewhereSyncLock {
    release: Option<std::sync::mpsc::Sender<()>>,
    holder: Option<std::thread::JoinHandle<()>>,
}

#[cfg(test)]
impl SyncLock {
    pub(crate) fn acquire_elsewhere(
        path: &Path,
        within: Duration,
    ) -> Option<(ElsewhereSyncLock, bool)> {
        let path = path.to_owned();
        let (acquired, outcome) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let holder = std::thread::spawn(move || {
            let held = Self::acquire(&path, within);
            let _ = acquired.send(held.as_ref().map(|(_, waited)| *waited));
            if held.is_some() {
                let _ = released.recv();
            }
        });
        let waited = outcome.recv().expect("the Git holder thread must answer")?;
        Some((
            ElsewhereSyncLock {
                release: Some(release),
                holder: Some(holder),
            },
            waited,
        ))
    }
}

#[cfg(test)]
impl Drop for ElsewhereSyncLock {
    fn drop(&mut self) {
        drop(self.release.take());
        if let Some(holder) = self.holder.take() {
            let _ = holder.join();
        }
    }
}

pub(crate) fn sync_lock_identity(path: &Path) -> PathBuf {
    observed_git_common_dir(path)
        .unwrap_or_else(|| path.canonicalize().unwrap_or_else(|_| path.into()))
}

pub(crate) fn observed_git_common_dir(path: &Path) -> Option<PathBuf> {
    git2::Repository::open(path)
        .ok()
        .and_then(|repository| repository.commondir().canonicalize().ok())
}

impl Drop for SyncLock {
    fn drop(&mut self) {
        let (held, released) = held_checkouts();
        held.lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&self.path);
        released.notify_all();
    }
}
