//! PR opinions and terminal state, independent of board organization.

use super::model::PullRequestStatus;
use crate::tracker::{
    Actor, Assignee, ReviewVerdict, TaskComment, DONE_STATUS, IN_PROGRESS_STATUS, IN_REVIEW_STATUS,
};
mod reopen;
pub use reopen::{reopen, ReopenHooks, ReopenRequest};

pub fn column(status: PullRequestStatus) -> &'static str {
    match status {
        PullRequestStatus::Open | PullRequestStatus::Approved => IN_REVIEW_STATUS,
        PullRequestStatus::ChangesRequested => IN_PROGRESS_STATUS,
        PullRequestStatus::Merged => DONE_STATUS,
        PullRequestStatus::Closed | PullRequestStatus::Rejected => crate::tracker::CLOSED_STATUS,
    }
}

#[cfg(test)]
mod tests;

/// The user always decides; an agent decides only while assigned the review.
/// Other agents' saved opinions remain advisory.
pub fn is_deciding_reviewer(actor: &Actor, assignee: Option<&Assignee>) -> bool {
    match actor {
        Actor::User => true,
        Actor::Agent { agent_id } => {
            assignee.and_then(Assignee::agent_id) == Some(agent_id.as_str())
        }
        Actor::Build => false,
    }
}

pub(crate) fn agent_merge_approval_message(status: Option<PullRequestStatus>) -> String {
    let guidance = match status {
        Some(PullRequestStatus::Open) => {
            "The review is Open and needs approval. Only the review task's assignee and the user decide, \
             and other agents' opinions are advisory. Use assign_task to assign the review task to yourself \
             or another reviewer agent. Once assigned, that agent's latest verdict on the current revision counts. \
             You can also ask the user for a verdict."
        }
        Some(PullRequestStatus::ChangesRequested) => {
            "The review status is Changes requested. Address the requested changes and push a new revision, \
             or ask the user how to proceed."
        }
        Some(PullRequestStatus::Closed) => "The review is Closed and must be reopened first.",
        Some(PullRequestStatus::Rejected) => "The review is Rejected and must be reopened first.",
        Some(PullRequestStatus::Merged) => "The review is already merged.",
        Some(PullRequestStatus::Approved) | None => "Read get_review for the current review state.",
    };
    format!("agent merge_review requires the current PR status to be Approved. {guidance}")
}

/// Only each deciding reviewer's latest opinion on the current immutable
/// snapshot contributes. Historical and advisory opinions remain readable.
pub fn opinion_status(
    snapshot_id: &str,
    comments: &[TaskComment],
    assignee: Option<&Assignee>,
) -> PullRequestStatus {
    let mut ordered: Vec<_> = comments.iter().collect();
    ordered
        .sort_by(|left, right| (&left.created_at, &left.id).cmp(&(&right.created_at, &right.id)));
    let mut latest: Vec<(&Actor, ReviewVerdict)> = Vec::new();
    for comment in ordered
        .into_iter()
        .filter(|comment| is_deciding_reviewer(&comment.author, assignee))
    {
        let Some(opinion) = comment
            .opinion
            .as_ref()
            .filter(|opinion| opinion.snapshot_id == snapshot_id)
        else {
            continue;
        };
        if let Some((_, verdict)) = latest
            .iter_mut()
            .find(|(actor, _)| *actor == &comment.author)
        {
            *verdict = opinion.verdict;
        } else {
            latest.push((&comment.author, opinion.verdict));
        }
    }
    if latest
        .iter()
        .any(|(_, verdict)| *verdict == ReviewVerdict::Reject)
    {
        PullRequestStatus::Rejected
    } else if latest
        .iter()
        .any(|(_, verdict)| *verdict == ReviewVerdict::RequestChanges)
    {
        PullRequestStatus::ChangesRequested
    } else if latest.is_empty() {
        PullRequestStatus::Open
    } else {
        PullRequestStatus::Approved
    }
}
