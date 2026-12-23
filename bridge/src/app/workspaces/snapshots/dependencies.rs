//! Index the detail keys and dependencies owned by one accepted read view.
use super::fields::Cursor;
use crate::app::read_view::SharedJson;
use imbl::{OrdMap, OrdSet};
use std::collections::BTreeSet;

type ReverseIndex = OrdMap<String, OrdSet<String>>;

#[derive(Clone, Default)]
pub(in crate::app) struct WorkspaceDetailIndex {
    keys_by_workspace: ReverseIndex,
    keys_by_owner: ReverseIndex,
    bases_by_conversation: ReverseIndex,
}

impl WorkspaceDetailIndex {
    /// Every subset producer uses the same reducer. An accepted detail update
    /// and its index changes share the same root swap.
    pub(in crate::app) fn update(
        &mut self,
        key: &str,
        before: Option<&SharedJson>,
        after: Option<&SharedJson>,
    ) {
        let workspace = key.split_once('/').map_or(key, |(workspace, _)| workspace);
        if before.is_some() != after.is_some() {
            edit(&mut self.keys_by_workspace, workspace, key, after.is_some());
        }
        let old_owner = before.and_then(|row| owner(Cursor::shared(row)));
        let new_owner = after.and_then(|row| owner(Cursor::shared(row)));
        if old_owner != new_owner {
            if let Some(owner) = old_owner {
                edit(&mut self.keys_by_owner, owner, key, false);
            }
            if let Some(owner) = new_owner {
                edit(&mut self.keys_by_owner, owner, key, true);
            }
        }
        if workspace == key {
            self.update_conversations(key, before, after);
        }
    }

    fn update_conversations(
        &mut self,
        workspace: &str,
        before: Option<&SharedJson>,
        after: Option<&SharedJson>,
    ) {
        if row_conversations(before).eq(row_conversations(after)) {
            return;
        }
        let before = row_conversations(before).collect::<BTreeSet<_>>();
        let after = row_conversations(after).collect::<BTreeSet<_>>();
        for id in before.difference(&after) {
            edit(&mut self.bases_by_conversation, id, workspace, false);
        }
        for id in after.difference(&before) {
            edit(&mut self.bases_by_conversation, id, workspace, true);
        }
    }

    pub(super) fn workspaces(&self) -> impl Iterator<Item = &str> {
        self.keys_by_workspace
            .iter()
            .filter(|(workspace, keys)| keys.contains(workspace.as_str()))
            .map(|(workspace, _)| workspace.as_str())
    }

    pub(super) fn workspace_keys(&self, workspace: &str) -> impl Iterator<Item = &str> {
        keys(&self.keys_by_workspace, workspace)
    }

    #[cfg(test)]
    pub(in crate::app) fn contains_workspace_for_test(&self, workspace: &str) -> bool {
        self.keys_by_workspace.contains_key(workspace)
            || self
                .keys_by_owner
                .values()
                .flatten()
                .any(|key| key.split_once('/').map_or(key.as_str(), |(base, _)| base) == workspace)
            || self
                .bases_by_conversation
                .values()
                .any(|bases| bases.contains(workspace))
    }

    pub(super) fn owner_keys<'a>(
        &'a self,
        owners: &'a BTreeSet<String>,
    ) -> impl Iterator<Item = &'a str> {
        owners.iter().flat_map(|id| keys(&self.keys_by_owner, id))
    }

    pub(super) fn affected_bases<'a>(
        &'a self,
        owners: &'a BTreeSet<String>,
        changed: &'a BTreeSet<String>,
    ) -> impl Iterator<Item = &'a str> {
        self.owner_keys(owners)
            .filter(|key| !key.contains('/'))
            .chain(
                changed
                    .iter()
                    .flat_map(|id| keys(&self.bases_by_conversation, id)),
            )
    }
}

pub(super) fn owner(row: Cursor<'_>) -> Option<&str> {
    row.field("entity_id").and_then(Cursor::as_str)
}

pub(super) fn conversations(row: Cursor<'_>) -> impl Iterator<Item = &str> {
    let thread = row
        .field("thread")
        .and_then(|thread| thread.field("agent"))
        .and_then(|agent| agent.field("id"))
        .and_then(Cursor::as_str);
    let agents = row
        .field("agents")
        .into_iter()
        .flat_map(Cursor::array)
        .filter_map(|agent| agent.field("conversation_id").and_then(Cursor::as_str));
    thread.into_iter().chain(agents)
}

fn row_conversations(row: Option<&SharedJson>) -> impl Iterator<Item = &str> {
    row.into_iter()
        .flat_map(|row| conversations(Cursor::shared(row)))
}

fn keys<'a>(index: &'a ReverseIndex, scope: &str) -> impl Iterator<Item = &'a str> {
    index.get(scope).into_iter().flatten().map(String::as_str)
}

fn edit(index: &mut ReverseIndex, scope: &str, key: &str, add: bool) {
    if add {
        index
            .entry(scope.to_owned())
            .or_default()
            .insert(key.to_owned());
    } else if let Some(keys) = index.get_mut(scope) {
        keys.remove(key);
        if keys.is_empty() {
            index.remove(scope);
        }
    }
}
