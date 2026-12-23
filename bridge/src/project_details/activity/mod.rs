//! Commits across every local branch of a project's Git sources, each counted
//! once by commit ID and dated by its author.
//!
//! Remote and review refs are left out. A rebased commit has a new ID, so both
//! copies count for as long as a local branch still reaches the old one.

mod cursor;
mod history;
#[cfg(test)]
mod tests;

use super::rfc3339;
use super::wire::{
    Activity, ActivityBucket, ActivityCommit, ActivityCommits, ActivityCommitsParams,
    ActivityParams, ActivitySource, ActivityStatus,
};
use crate::api::ApiError;
use cursor::Cursor;
use history::{Commit, Histories, History};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

const BUCKET_MINUTES: u32 = 15;
const BUCKET_SECONDS: i64 = BUCKET_MINUTES as i64 * 60;
const LONGEST_RANGE_SECONDS: i64 = 400 * 24 * 60 * 60;
const DEFAULT_PAGE: u64 = 50;
const LARGEST_PAGE: u64 = 200;
const SUBJECT_CHARS: usize = 200;
/// How long one read may walk history before it answers with what it has.
const WALK_TIME: Duration = Duration::from_secs(15);

/// One project source, as captured under the app mutex.
#[derive(Clone, Debug)]
pub struct Source {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
    pub is_git: bool,
}

pub struct ActivityService {
    histories: Histories,
    walk_time: Duration,
}

impl Default for ActivityService {
    fn default() -> Self {
        Self {
            histories: Histories::default(),
            walk_time: WALK_TIME,
        }
    }
}

impl ActivityService {
    /// Opens repositories, so never call it holding the app mutex.
    pub fn activity(
        &self,
        sources: &[Source],
        params: &ActivityParams,
    ) -> Result<Activity, ApiError> {
        let range = Range::parse(&params.from, &params.to)?;
        let read = self.read(sources);
        let commits = read.distinct(range);
        let mut buckets = BTreeMap::<i64, u64>::new();
        for (commit, _) in &commits {
            let bucket = commit.authored.div_euclid(BUCKET_SECONDS) * BUCKET_SECONDS;
            *buckets.entry(bucket).or_default() += 1;
        }
        Ok(Activity {
            now: crate::store::now_rfc3339(),
            from: params.from.clone(),
            to: params.to.clone(),
            revision: read.revision(),
            bucket_minutes: BUCKET_MINUTES,
            buckets: buckets
                .into_iter()
                .filter_map(|(at, commits)| {
                    Some(ActivityBucket {
                        at: rfc3339(at)?,
                        commits,
                    })
                })
                .collect(),
            total: commits.len() as u64,
            partial: read.partial(),
            sources: read
                .sources
                .iter()
                .map(|source| source.row(range))
                .collect(),
        })
    }

    /// One page of the commits [`ActivityService::activity`] counted.
    pub fn commits(
        &self,
        sources: &[Source],
        params: &ActivityCommitsParams,
    ) -> Result<ActivityCommits, ApiError> {
        let range = Range::parse(&params.from, &params.to)?;
        let read = self.read(sources);
        let revision = read.revision();
        let after = params
            .cursor
            .as_deref()
            .map(|cursor| Cursor::parse(cursor)?.position(&revision, range))
            .transpose()?;
        let mut commits = read.distinct(range);
        commits.retain(|(commit, _)| after.is_none_or(|after| *commit < after));
        commits.sort_unstable_by_key(|(commit, _)| std::cmp::Reverse(*commit));
        let limit = params.limit.unwrap_or(DEFAULT_PAGE).clamp(1, LARGEST_PAGE) as usize;
        let more = commits.len() > limit;
        commits.truncate(limit);
        let next_cursor = commits
            .last()
            .filter(|_| more)
            .map(|(commit, _)| Cursor::after(*commit, &revision, range).to_string());
        Ok(ActivityCommits {
            commits: describe(&commits)?,
            revision,
            next_cursor,
            partial: read.partial(),
        })
    }

    fn read<'a>(&self, sources: &'a [Source]) -> ProjectHistory<'a> {
        let deadline = Instant::now() + self.walk_time;
        let sources = sources
            .iter()
            .map(|source| SourceHistory {
                source,
                history: source
                    .is_git
                    .then(|| self.histories.read(&source.path, deadline).ok()),
            })
            .collect();
        ProjectHistory { sources }
    }
}

struct ProjectHistory<'a> {
    sources: Vec<SourceHistory<'a>>,
}

struct SourceHistory<'a> {
    source: &'a Source,
    /// `None` is not Git, `Some(None)` a repository that did not open.
    history: Option<Option<Arc<History>>>,
}

impl<'a> ProjectHistory<'a> {
    /// Each commit in range once, with the first source that has it.
    fn distinct(&self, range: Range) -> Vec<(Commit, &'a Source)> {
        let mut seen = HashSet::new();
        self.sources
            .iter()
            .flat_map(|read| read.within(range).map(|commit| (commit, read.source)))
            .filter(|(commit, _)| seen.insert(commit.id))
            .collect()
    }

    fn partial(&self) -> bool {
        self.sources.iter().any(|read| {
            matches!(
                read.status(),
                ActivityStatus::Partial | ActivityStatus::Unavailable
            )
        })
    }

    fn revision(&self) -> String {
        let mut revision = Sha256::new();
        for read in &self.sources {
            let tips = match &read.history {
                None => "not_tracked",
                Some(None) => "unavailable",
                Some(Some(history)) => &history.tips,
            };
            for part in [
                read.source.id.as_bytes(),
                read.source.path.as_os_str().as_encoded_bytes(),
                tips.as_bytes(),
            ] {
                revision.update(part);
                revision.update([0]);
            }
        }
        format!("{:x}", revision.finalize())[..32].to_string()
    }
}

impl SourceHistory<'_> {
    fn within(&self, range: Range) -> impl Iterator<Item = Commit> + '_ {
        self.history
            .iter()
            .flatten()
            .flat_map(|history| &history.commits)
            .filter(move |commit| range.contains(commit.authored))
            .copied()
    }

    fn status(&self) -> ActivityStatus {
        match &self.history {
            None => ActivityStatus::NotTracked,
            Some(None) => ActivityStatus::Unavailable,
            Some(Some(history)) if history.complete => ActivityStatus::Ok,
            Some(Some(_)) => ActivityStatus::Partial,
        }
    }

    fn row(&self, range: Range) -> ActivitySource {
        ActivitySource {
            id: self.source.id.clone(),
            name: self.source.name.clone(),
            path: self.source.path.to_string_lossy().into_owned(),
            status: self.status(),
            branches: self
                .history
                .iter()
                .flatten()
                .map(|history| history.branches)
                .sum(),
            commits: self.within(range).count() as u64,
        }
    }
}

/// `from` included, `to` not, in Unix seconds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Range {
    from: i64,
    to: i64,
}

impl Range {
    fn parse(from: &str, to: &str) -> Result<Self, ApiError> {
        let instant = |name: &str, value: &str| {
            OffsetDateTime::parse(value, &Rfc3339)
                .map(OffsetDateTime::unix_timestamp)
                .map_err(|_| ApiError::invalid_params(format!("{name} must be an RFC 3339 time")))
        };
        let range = Self {
            from: instant("from", from)?,
            to: instant("to", to)?,
        };
        if range.from >= range.to {
            return Err(ApiError::invalid_params("from must be before to"));
        }
        if range.to - range.from > LONGEST_RANGE_SECONDS {
            return Err(ApiError::invalid_params(
                "from and to must be at most 400 days apart",
            ));
        }
        Ok(range)
    }

    fn contains(self, seconds: i64) -> bool {
        (self.from..self.to).contains(&seconds)
    }
}

fn describe(commits: &[(Commit, &Source)]) -> Result<Vec<ActivityCommit>, ApiError> {
    let mut open: BTreeMap<&str, git2::Repository> = BTreeMap::new();
    commits
        .iter()
        .map(|(commit, source)| {
            if !open.contains_key(source.id.as_str()) {
                open.insert(&source.id, git2::Repository::open(&source.path)?);
            }
            let found = open[source.id.as_str()].find_commit(commit.id)?;
            let author = String::from_utf8_lossy(found.author().name_bytes()).into_owned();
            let hash = commit.id.to_string();
            Ok(ActivityCommit {
                short: hash[..7].to_string(),
                hash,
                subject: String::from_utf8_lossy(found.summary_bytes().unwrap_or_default())
                    .chars()
                    .take(SUBJECT_CHARS)
                    .collect(),
                author,
                authored_at: rfc3339(commit.authored).unwrap_or_default(),
                source_id: source.id.clone(),
                source_path: source.path.to_string_lossy().into_owned(),
            })
        })
        .collect::<Result<_, git2::Error>>()
        .map_err(|error| ApiError::unavailable(format!("Commits could not be read: {error}")))
}
