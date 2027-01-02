//! Audited effects of every RPC entry. Migrated immutable snapshots execute
//! at intake; SQL reads use dedicated workers, and filesystem/Git observations
//! use an independent bounded I/O lane.

use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Effect {
    SqlRead,
    Control,
    SnapshotRead,
    ExternalRead,
    LegacyRead,
    Write,
}

pub const SQL_READ_METHODS: &[&str] = &[
    "icon.list",
    "icon.read",
    "secrets.list",
    "secrets.audit",
    "secrets.inventory",
    "sync.head",
    "sync.snapshot",
    "sync.changes",
    "writes.status",
    "writes.subscribe",
    "thread.page",
    "thread.activity",
    "thread.operation",
    "thread.revision",
    "thread.user_messages",
    "alerts.list",
    "tasks.list",
    "tasks.counts",
    "tasks.lookup",
    "tasks.filterChoices",
    "tasks.get",
    "tasks.secretDetail",
    "tasks.waiting_on.blocks",
];

/// Families whose hidden observation work is owned by publication producers.
pub const INTAKE_SNAPSHOT_METHODS: &[&str] = &[
    "board.list",
    "project.list",
    "environment.list",
    "workspace.list",
    "workspace.get",
    "agent.list",
    "settings.get",
    "models.list",
    "harnesses.list",
    "bridge.update_status",
    "capture.get",
    "task.get",
    "task.stages",
    "tasks.columns",
    "stream.events",
    "stream.state",
];

pub(crate) fn is_snapshot_read(payload: &Value) -> bool {
    payload
        .get("method")
        .and_then(Value::as_str)
        .is_some_and(|method| INTAKE_SNAPSHOT_METHODS.contains(&method))
}

const CONTROL_METHODS: &[&str] = &["ping", "bridge.stats", "rtc.offer", "rtc.ice", "rtc.close"];

const SNAPSHOT_METHODS: &[&str] = &[
    "agent.list",
    "board.list",
    "project.list",
    "environment.list",
    "settings.get",
    "workspace.list",
    "workspace.get",
    "capture.get",
    "models.list",
    "harnesses.list",
    "bridge.update_status",
    "task.get",
    "task.stages",
    "tasks.columns",
    "stream.events",
    "stream.state",
];

const EXTERNAL_READ_METHODS: &[&str] = &[
    "git.log",
    "git.show",
    "git.status",
    "git.diff",
    "git.changeset_diff",
    "git.refs",
    "git.unpushed",
    "worktree.diff",
    "run.diff",
    "task.stage_diff",
    "fs.list",
    "fs.tree",
    "fs.read",
    "github.repos",
    "device.metrics",
    "device.metrics_history",
    "project.activity",
    "project.activity_commits",
    "project.disk",
    "project.library",
    "project.page",
    "project.asset_read",
    "bridge.rift_install_status",
    "transcription.engine_status",
    "transcription.settings",
    "transcription.status",
    "task.doc",
    "task.stage_doc",
    "tasks.review.get",
    "tasks.review.diff",
    "tasks.attachment",
    "thread.attachment",
    "workspace.git_init_options",
    "term.list",
];

/// External reads the ordinary route answers: they need the verified caller,
/// and leave their network work to be done off the app's lock.
const CALLER_READ_METHODS: &[&str] = &["webhooks.list", "webhooks.calls", "project.delete_preview"];

const LEGACY_READ_METHODS: &[&str] = &["archived.list", super::v1::voice_services::METHOD];

const WRITE_METHODS: &[&str] = &[
    "environment.delete",
    // A key export grants future access to settings. Require write authority.
    "space.key_get",
    "space.key_install",
    "project.set_space",
    "icon.set",
    "project.rename",
    "environment.rename",
    "environment.add_source",
    "environment.remove_source",
    "environment.update_source",
    "environment.sync_source",
    "environment.set_isolation",
    "environment.create",
    "environment.discard_unused",
    "project.archive",
    "project.restore",
    "environment.create_project",
    "project.discard_unused",
    "secrets.create",
    "secrets.edit",
    "secrets.revoke",
    "webhooks.delete",
    "webhooks.rotate",
    "agent.add",
    "agent.attach",
    "agent.choose",
    "agent.interrupt",
    "agent.remove",
    "agent.rename",
    "agent.start",
    "alerts.answer",
    "alerts.clear",
    "alerts.snooze",
    "alerts.unsnooze",
    "branch.dispatch",
    "branch.finish",
    "bridge.check_update",
    "bridge.install_update",
    "bridge.install_rift",
    "transcription.cancel",
    "transcription.configure",
    "transcription.engine_cancel",
    "transcription.engine_install",
    "transcription.engine_remove",
    "transcription.live_append",
    "transcription.live_cancel",
    "transcription.live_start",
    "transcription.live_status",
    "transcription.start",
    "capture.answer",
    "capture.cancel",
    "capture.create",
    "capture.reroute",
    "changes.subscribe",
    "changes.unsubscribe",
    "connections.setup",
    "conversation.complete",
    "conversation.reset",
    "conversation.set_inbox_pin",
    "conversation.set_level",
    "conversation.settings",
    "conversation.snooze",
    "conversation.unsnooze",
    "conversation.unwatch",
    "conversation.watch",
    "entity.dismiss",
    "entity.mute",
    "entity.seen",
    "fs.createDirectory",
    "fs.createFile",
    "fs.mkdir",
    "fs.uploadAbort",
    "fs.uploadBegin",
    "fs.uploadChunk",
    "fs.uploadFinish",
    "fs.write",
    "git.checkout_ref",
    "git.commit",
    "git.discard",
    "git.fetch",
    "git.merge_abort",
    "git.pull",
    "git.push",
    "git.stage",
    "git.stash",
    "git.stash_pop",
    "harnesses.refresh",
    "project.add_source",
    "project.create",
    "project.delete",
    "project.ensure_conversation",
    "project.init_git",
    "project.remove_source",
    "project.set_compaction",
    "project.set_isolation",
    "project.set_remote",
    "project.set_task_stall_thresholds",
    "project.sync_source",
    "project.update_source",
    "push.registerKey",
    "push.revokeKey",
    "run.abandon",
    "run.adopt",
    "run.git_action",
    "run.message",
    "run.request_changes",
    "session.hello",
    "settings.set",
    "stream.start",
    "tasks.assign",
    "tasks.attach",
    "tasks.close",
    "tasks.comment",
    "tasks.create",
    "tasks.dismiss_ask",
    "tasks.file",
    "tasks.read_through",
    "tasks.reopen",
    "tasks.review.act",
    "tasks.review.close",
    "tasks.review.complete",
    "tasks.review.merge",
    "tasks.review.open",
    "tasks.review.push",
    "tasks.review.refresh",
    "tasks.review.reopen",
    "tasks.review.retryDelivery",
    "tasks.review.snapshot",
    "tasks.review.update",
    "tasks.set_inbox_pin",
    "tasks.set_level",
    "tasks.snooze",
    "tasks.unsnooze",
    "tasks.unwatch",
    "tasks.update",
    "tasks.waiting_on.add",
    "tasks.waiting_on.remove",
    "tasks.watch",
    "term.ack",
    "term.attach",
    "term.close",
    "term.create",
    "term.input",
    "term.resize",
    "thread.attach",
    "thread.dismiss_failed",
    "thread.post",
    "user.present",
    "workspace.add_directory",
    "workspace.create",
    "workspace.delete",
    "workspace.ensure_conversation",
    "workspace.finish",
    "workspace.init_git",
    "workspace.measure_sizes",
    "project.measure_disk",
    "workspace.reclaim",
    "workspace.resume",
    "workspace.suspend",
    "workspace.remove_directory",
    "workspace.rename",
    "workspace.retry",
    "workspace.set_compaction",
    "workspace.set_locked",
    "workspace.set_auto_suspend",
];

pub(crate) fn effect(method: &str) -> Option<Effect> {
    [
        (SQL_READ_METHODS, Effect::SqlRead),
        (CONTROL_METHODS, Effect::Control),
        (SNAPSHOT_METHODS, Effect::SnapshotRead),
        (EXTERNAL_READ_METHODS, Effect::ExternalRead),
        (CALLER_READ_METHODS, Effect::ExternalRead),
        (LEGACY_READ_METHODS, Effect::LegacyRead),
        (WRITE_METHODS, Effect::Write),
    ]
    .into_iter()
    .find_map(|(methods, effect)| methods.contains(&method).then_some(effect))
}

/// Whether a known RPC needs write authority. `None` is deliberately distinct
/// from a read: adding a route without classifying its effect must fail closed.
pub(crate) fn requires_write_scope(method: &str) -> Option<bool> {
    effect(method).map(|effect| effect == Effect::Write)
}

/// External observations use an independent bounded I/O lane, which answers
/// only what `app/observation_reads.rs` prepares. Archive reads
/// also observe checkout existence despite their legacy classification.
pub(crate) fn is_observation_read(payload: &Value) -> bool {
    payload
        .get("method")
        .and_then(Value::as_str)
        .is_some_and(|method| EXTERNAL_READ_METHODS.contains(&method) || method == "archived.list")
}

pub(crate) fn observation_needs_sql(payload: &Value) -> bool {
    matches!(
        payload.get("method").and_then(Value::as_str),
        Some("tasks.review.get" | "tasks.review.diff" | "tasks.attachment")
    )
}

pub(crate) fn is_sql_read(payload: &Value) -> bool {
    payload
        .get("method")
        .and_then(Value::as_str)
        .and_then(effect)
        == Some(Effect::SqlRead)
}

/// Every read answered outside the snapshot and SQL lanes, for the test that
/// sends each one the way a client does.
#[cfg(test)]
pub(crate) fn external_reads() -> impl Iterator<Item = &'static str> {
    [
        EXTERNAL_READ_METHODS,
        CALLER_READ_METHODS,
        LEGACY_READ_METHODS,
    ]
    .into_iter()
    .flatten()
    .copied()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn secret_management_inventory_is_sql_read_and_edit_requires_writer() {
        assert_eq!(effect("secrets.inventory"), Some(Effect::SqlRead));
        assert_eq!(requires_write_scope("secrets.inventory"), Some(false));
        assert_eq!(effect("secrets.edit"), Some(Effect::Write));
        assert_eq!(requires_write_scope("secrets.edit"), Some(true));
        assert!(!crate::api::writes::ACK_CONFIRM_METHODS.contains(&"secrets.edit"));
    }

    #[test]
    fn every_registered_legacy_and_qa_entry_has_one_effect() {
        let registered: BTreeSet<_> = crate::api::v1::methods()
            .iter()
            .map(|(name, _)| *name)
            .chain(crate::api::LEGACY_METHODS.iter().copied())
            .chain(crate::api::QA_METHODS.iter().copied())
            .collect();
        let entries: Vec<_> = [
            SQL_READ_METHODS,
            CONTROL_METHODS,
            SNAPSHOT_METHODS,
            EXTERNAL_READ_METHODS,
            CALLER_READ_METHODS,
            LEGACY_READ_METHODS,
            WRITE_METHODS,
        ]
        .into_iter()
        .flatten()
        .copied()
        .collect();
        let classified: BTreeSet<_> = entries.iter().copied().collect();
        assert_eq!(entries.len(), classified.len(), "duplicate effects");
        assert_eq!(registered, classified, "audit new or removed RPC entries");
        assert_eq!(effect("made.up"), None);
        assert_eq!(requires_write_scope("tasks.lookup"), Some(false));
        assert_eq!(effect("tasks.secretDetail"), Some(Effect::SqlRead));
        assert_eq!(requires_write_scope("tasks.secretDetail"), Some(false));
        assert_eq!(requires_write_scope("settings.set"), Some(true));
        assert_eq!(requires_write_scope("made.up"), None);
    }
}
