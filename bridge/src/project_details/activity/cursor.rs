//! Where a page of commits ended, tied to the history and range it came from.

use super::history::Commit;
use super::Range;
use crate::api::ApiError;
use std::fmt;

const HISTORY_CHANGED: &str = "The project's history changed. Load the day again.";

pub(super) struct Cursor {
    revision: String,
    range: Range,
    last: Commit,
}

impl Cursor {
    pub fn after(last: Commit, revision: &str, range: Range) -> Self {
        Self {
            revision: revision.to_owned(),
            range,
            last,
        }
    }

    pub fn parse(cursor: &str) -> Result<Self, ApiError> {
        Self::fields(cursor)
            .ok_or_else(|| ApiError::invalid_params("cursor must come from an earlier page"))
    }

    fn fields(cursor: &str) -> Option<Self> {
        let mut fields = cursor.split('.');
        let parsed = Self {
            revision: fields.next()?.to_owned(),
            range: Range {
                from: fields.next()?.parse().ok()?,
                to: fields.next()?.parse().ok()?,
            },
            last: Commit {
                authored: fields.next()?.parse().ok()?,
                id: fields.next()?.parse().ok()?,
            },
        };
        fields.next().is_none().then_some(parsed)
    }

    /// The commit to continue after, refused if anything it depends on moved.
    pub fn position(self, revision: &str, range: Range) -> Result<Commit, ApiError> {
        if self.revision != revision || self.range != range {
            return Err(ApiError::conflict(HISTORY_CHANGED, None));
        }
        Ok(self.last)
    }
}

impl fmt::Display for Cursor {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        let Self {
            revision,
            range,
            last,
        } = self;
        write!(
            out,
            "{revision}.{}.{}.{}.{}",
            range.from, range.to, last.authored, last.id
        )
    }
}
