//! Review action planning and outcome recording shared by the merge lifecycle.
//! The legacy `act` runner, which held a source sync lock around store writes
//! and callbacks, is retired; merges run through `reviews::merge`.
mod model;
pub use model::*;

pub(crate) mod plan;
use super::{git_actions, records::Review};
use plan::PreparedSource;

pub(crate) fn record_outcome(
    source: &mut PreparedSource,
    index: usize,
    outcome: Result<git_actions::GitStepOutcome, git_actions::GitActionError>,
) {
    let step = &mut source.action.steps[index];
    match outcome {
        Ok(outcome) => {
            source.head = Some(outcome.head.clone());
            source.merged |= step.kind == StepKind::Merge;
            step.result_head = Some(outcome.head);
            step.warning = outcome.warning;
            step.status = StepStatus::Succeeded;
        }
        Err(error) => {
            step.error = Some(crate::source_sync::without_credentials(&error.to_string()));
            step.status = if matches!(error, git_actions::GitActionError::OutcomeUnknown(_)) {
                StepStatus::Interrupted
            } else {
                StepStatus::Failed
            };
        }
    }
}

/// Destination reads run off the app mutex. Live facts are returned alongside
/// the saved commit identities; they never rewrite those identities.
/// Only the latest snapshot needs live destinations, regardless of history size.
pub fn with_destinations(mut review: Review, sources: &[ActionSource]) -> Review {
    review.destinations = review
        .snapshots
        .last()
        .into_iter()
        .flat_map(|snapshot| {
            snapshot.directories.iter().map(|directory| {
                let source = sources
                    .iter()
                    .find(|source| source.directory.id == directory.id);
                let source_path = source
                    .map(|source| source.source_path.clone())
                    .unwrap_or_else(|| directory.source_path.clone());
                let mut destination = ReviewDestination {
                    snapshot_id: snapshot.id.clone(),
                    directory_id: directory.id.clone(),
                    source_path: source_path.clone(),
                    branches: vec![],
                    remotes: vec![],
                    live_head: None,
                    error: None,
                };
                let result = source
                    .ok_or_else(|| "Source unavailable".to_string())
                    .and_then(|source| {
                        if let Some(error) = &source.error {
                            return Err(error.clone());
                        }
                        git_actions::destinations(directory, &source_path)
                    });
                match result {
                    Ok(found) => {
                        destination.branches = found.branches;
                        destination.remotes = found.remotes;
                        destination.live_head = found.live_head;
                    }
                    Err(error) => {
                        destination.error = Some(crate::source_sync::without_credentials(&error))
                    }
                }
                destination
            })
        })
        .collect();
    review
}

#[cfg(test)]
mod tests;
