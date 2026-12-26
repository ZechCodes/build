//! Reply and review context attached to task comments.

use super::TaskWrite;
use crate::app::AppState;
use crate::thread::{reply_excerpt, TaskNotice};
use crate::tracker::{
    Actor, ReviewCommentAnchor, ReviewOpinion, Task, TaskComment, TaskReplyQuote,
};
use serde_json::Value;
use std::path::{Component, Path};

// The same four-KiB path bound used for a thread's viewing context.
const MAX_ANCHOR_PATH_BYTES: usize = 4 * 1024;

mod deferred;
pub(super) use deferred::DeferredCommentWrite;

#[derive(Clone, PartialEq, Eq)]
pub(super) struct AnchorCommitCheck {
    directory: crate::reviews::model::ReviewDirectory,
    commit: String,
}

pub(super) struct CommentMetadata {
    pub anchor: Option<ReviewCommentAnchor>,
    pub reply_to: Option<String>,
    pub reply_quote: Option<Box<TaskReplyQuote>>,
    pub opinion: Option<ReviewOpinion>,
    pub expected_review_version: Option<u64>,
    pub commit_check: Option<AnchorCommitCheck>,
}

pub(super) fn comment_write(
    task: Task,
    comment: TaskComment,
    expected_review_version: Option<u64>,
) -> TaskWrite {
    let mut write = TaskWrite::by(comment.author.clone(), task);
    write.expected_review_version = expected_review_version;
    write.comments.push(comment);
    write
}

impl CommentMetadata {
    pub fn from_params(app: &AppState, task_id: &str, params: &Value) -> Result<Self, String> {
        let anchor: Option<ReviewCommentAnchor> = parse_optional(params, "anchor")?;
        let reply_to: Option<String> = parse_optional(params, "reply_to")?;
        let opinion: Option<ReviewOpinion> = parse_optional(params, "opinion")?;
        let reply_quote = reply_to
            .as_deref()
            .map(|id| checked_reply_source(app, task_id, id).map(|source| make_quote(app, &source)))
            .transpose()?;
        let mut expected_review_version = None;
        let mut commit_check = None;
        if anchor.is_some() || opinion.is_some() {
            let review = app
                .tracker_store()?
                .load_review(task_id)
                .map_err(|error| error.to_string())?
                .ok_or_else(|| format!("unknown review for task_id: {task_id}"))?;
            if let Some(anchor) = &anchor {
                commit_check = validate_anchor(anchor, &review)?;
            }
            if let Some(opinion) = &opinion {
                expected_review_version = Some(review.version);
                if !review
                    .snapshots
                    .iter()
                    .any(|snapshot| snapshot.id == opinion.snapshot_id)
                {
                    return Err(format!("unknown snapshot_id: {}", opinion.snapshot_id));
                }
                if anchor
                    .as_ref()
                    .is_some_and(|anchor| anchor.snapshot_id != opinion.snapshot_id)
                {
                    return Err(
                        "invalid review comment: anchor and opinion name different snapshots"
                            .into(),
                    );
                }
            }
        }
        Ok(Self {
            anchor,
            reply_to,
            reply_quote: reply_quote.map(Box::new),
            opinion,
            expected_review_version,
            commit_check,
        })
    }
}

fn checked_reply_source(app: &AppState, task_id: &str, id: &str) -> Result<TaskComment, String> {
    if id.trim().is_empty() {
        return Err("invalid review reply_to: comment id is empty".into());
    }
    let source = app
        .tracker_store()?
        .load_tracker_comment(id)
        .map_err(|error| error.to_string())?
        .ok_or_else(|| format!("unknown reply_to: {id}"))?;
    if source.task_id != task_id {
        return Err(format!(
            "invalid review reply_to: comment belongs to another task: {id}"
        ));
    }
    Ok(source)
}

fn make_quote(app: &AppState, source: &TaskComment) -> TaskReplyQuote {
    let author = match source.author {
        Actor::User => "You".into(),
        _ => app.actor_words(&source.author).to_agent,
    };
    let excerpt = reply_excerpt(&source.body);
    let excerpt = if excerpt.is_empty() {
        blank_comment_excerpt(source).into()
    } else {
        excerpt
    };
    TaskReplyQuote { author, excerpt }
}

fn blank_comment_excerpt(comment: &TaskComment) -> &'static str {
    if comment.author == Actor::User
        && comment
            .attachments
            .iter()
            .any(crate::voice_message::is_voice_message)
    {
        "Voice message"
    } else if !comment.attachments.is_empty() {
        "Attachment"
    } else {
        "Comment"
    }
}

pub(super) fn noticed_comment<'a>(
    write: &'a TaskWrite,
    notice: &TaskNotice,
) -> Option<&'a TaskComment> {
    let id = notice.comment_id.as_deref()?;
    write.comments.iter().find(|comment| comment.id == id)
}

pub(super) fn reply_source(app: &AppState, comment: &TaskComment) -> Option<TaskComment> {
    let id = comment.reply_to.as_deref()?;
    match checked_reply_source(app, &comment.task_id, id) {
        Ok(source) => Some(source),
        Err(error) => {
            eprintln!("read replied-to comment {id}: {error}");
            None
        }
    }
}

fn validate_anchor(
    anchor: &ReviewCommentAnchor,
    review: &crate::reviews::records::Review,
) -> Result<Option<AnchorCommitCheck>, String> {
    let snapshot = review
        .snapshots
        .iter()
        .find(|snapshot| snapshot.id == anchor.snapshot_id)
        .ok_or_else(|| format!("unknown snapshot_id: {}", anchor.snapshot_id))?;
    let directory = snapshot
        .directories
        .iter()
        .find(|directory| directory.id == anchor.directory_id)
        .ok_or_else(|| {
            format!(
                "invalid review anchor: directory_id is not in snapshot: {}",
                anchor.directory_id
            )
        })?;
    if anchor.line == 0
        || anchor.path.len() > MAX_ANCHOR_PATH_BYTES
        || !safe_relative_path(&anchor.path)
    {
        return Err(format!("invalid review anchor: path must be relative and at most {MAX_ANCHOR_PATH_BYTES} bytes; line must be positive"));
    }
    Ok(anchor.commit.as_ref().map(|commit| AnchorCommitCheck {
        directory: directory.clone(),
        commit: commit.clone(),
    }))
}

fn parse_optional<T: serde::de::DeserializeOwned>(
    params: &Value,
    key: &str,
) -> Result<Option<T>, String> {
    params
        .get(key)
        .filter(|value| !value.is_null())
        .map(|value| {
            serde_json::from_value(value.clone()).map_err(|error| format!("invalid {key}: {error}"))
        })
        .transpose()
}

fn safe_relative_path(path: &str) -> bool {
    !path.is_empty()
        && !path.contains('\\')
        && Path::new(path)
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
        && !path
            .split('/')
            .any(|part| part == "." || part == ".." || part.is_empty())
}
