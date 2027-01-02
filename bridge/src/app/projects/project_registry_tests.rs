//! Project registry ownership and publication invariants.

use super::project_registry::{ProjectCandidate, ProjectId};
use super::{Project, ProjectRegistry};
use crate::orchestrator::{Agent, Orchestrator};
use crate::pty::HarnessSpec;
use crate::templates::Templates;
use std::path::{Path, PathBuf};

#[test]
fn source_path_preserves_exact_checkout_root_for_git_directory_and_file_markers() {
    for marker_is_file in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let checkout = root
            .path()
            .join(if marker_is_file { "worktree" } else { "repo" });
        let nested = checkout.join("packages/app");
        std::fs::create_dir_all(&nested).unwrap();
        if marker_is_file {
            std::fs::write(checkout.join(".git"), "gitdir: ../metadata\n").unwrap();
        } else {
            std::fs::create_dir(checkout.join(".git")).unwrap();
        }
        assert_eq!(super::canonical_source_path(&checkout).unwrap(), checkout);
        assert_eq!(super::canonical_source_path(&nested).unwrap(), nested);
    }
}

#[test]
fn mount_names_are_safe_segments() {
    assert_eq!(super::safe_mount_name("API service"), "API-service");
    assert_eq!(super::safe_mount_name("../"), "source");
}

#[test]
fn source_topology_revision_detects_repoint_aba_without_invalidating_sibling() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let away = root.path().join("away");
    let source = root.path().join("shared");
    for path in [&home, &away, &source] {
        std::fs::create_dir(path).unwrap();
    }
    let mut registry = ProjectRegistry::new();
    let sources = super::configured_sources(&[
        serde_json::json!({"id":"source-1","path":home}),
        serde_json::json!({"id":"source-2","path":source}),
    ]);
    let project = candidate(&registry, home, |id, path, base| {
        let mut project = project_fixture(id, path, base);
        project.sources = sources;
        project
    });
    let id = registry.publish(project).into_string();
    let original = registry.get(&id).unwrap().sources.clone();
    let captured = registry.source_topology_revision(&id, "source-2").unwrap();
    let inherited = registry
        .environment_source_topology_revision("env-1", "source-2")
        .unwrap();
    let sibling = registry.source_topology_revision(&id, "source-1").unwrap();

    let mut changed = original.clone();
    changed[1].path = away.clone();
    assert!(registry.set_sources(&id, changed));
    assert_eq!(registry.get(&id).unwrap().sources[1].path, away);
    let repointed = registry.source_topology_revision(&id, "source-2").unwrap();
    assert!(registry.set_sources(&id, original.clone()));

    assert_eq!(registry.get(&id).unwrap().sources, original);
    assert!(!captured.is_current());
    assert!(!inherited.is_current());
    assert!(!repointed.is_current());
    assert!(sibling.is_current());
}

#[test]
fn bind_retained_entities_ignores_sibling_path() {
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().to_path_buf();
    let mut registry = ProjectRegistry::new();
    let migrated = registry
        .publish(candidate(&registry, repo.clone(), project_fixture))
        .into_string();
    let key = format!("project:{}", uuid::Uuid::new_v4());
    let mut sibling = candidate(&registry, repo.clone(), project_fixture);
    sibling.set_test_identity(
        registry.get(&migrated).unwrap().environment_id.clone(),
        key.clone(),
    );
    let sibling = registry.publish(sibling).into_string();
    registry.retain_entity_path("legacy".into(), repo.display().to_string());
    registry.retain_entity_path("sibling".into(), key.clone());
    registry.bind_retained_entities(&sibling);
    assert_eq!(registry.project_id_of("legacy"), None);
    assert_eq!(registry.project_id_of("sibling"), Some(sibling.as_str()));
    registry.bind_retained_entities(&migrated);
    assert_eq!(registry.project_id_of("legacy"), Some(migrated.as_str()));
    assert_eq!(registry.project_id_of("sibling"), Some(sibling.as_str()));
    assert_eq!(
        registry.project_path_for("sibling"),
        repo.display().to_string()
    );
}

#[test]
fn canonical_path_lookup_prefers_project_key_match() {
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().to_path_buf();
    let mut registry = ProjectRegistry::new();
    let mut sibling = candidate(&registry, repo.clone(), project_fixture);
    sibling.set_test_identity("env-1".into(), "project:sibling".into());
    let sibling = registry.publish(sibling).into_string();
    assert_eq!(registry.find_by_canonical_path(&repo).unwrap().id, sibling);
    let migrated = registry
        .publish(candidate(&registry, repo.clone(), project_fixture))
        .into_string();
    assert_eq!(registry.find_by_canonical_path(&repo).unwrap().id, migrated);
    assert!(registry
        .find_by_canonical_path(&repo.join("absent"))
        .is_none());
}

fn candidate(
    registry: &ProjectRegistry,
    path: PathBuf,
    build: impl FnOnce(ProjectId, &Path, &str) -> Project,
) -> ProjectCandidate {
    registry.candidate(path, "main".to_string(), build)
}

#[test]
fn publication_is_monotonic_in_registration_order() {
    let root = tempfile::tempdir().unwrap();
    let mut registry = ProjectRegistry::new();
    let ids = ["one", "two", "three"].map(|name| {
        let path = root.path().join(name);
        std::fs::create_dir(&path).unwrap();
        let prospective = candidate(&registry, path, project_fixture);
        registry.publish(prospective).into_string()
    });
    assert_eq!(ids, ["proj-1", "proj-2", "proj-3"]);
    assert_eq!(registry.ids().collect::<Vec<_>>(), ids);
}

#[test]
fn dropping_a_candidate_leaves_every_published_view_unchanged() {
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    let registry = ProjectRegistry::new();

    let failed_write = candidate(&registry, repo.clone(), project_fixture);
    drop(failed_write);
    assert_eq!(registry.iter().count(), 0);
    assert!(registry.find_by_canonical_path(&repo).is_none());
    assert_eq!(
        candidate(&registry, repo, project_fixture).project().id,
        "proj-1"
    );
}

#[test]
fn retry_after_failed_persistence_publishes_once() {
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    let other = root.path().join("other");
    std::fs::create_dir(&repo).unwrap();
    std::fs::create_dir(&other).unwrap();
    let mut registry = ProjectRegistry::new();

    drop(candidate(&registry, repo.clone(), project_fixture));
    let retry = candidate(&registry, repo, project_fixture);
    assert_eq!(registry.publish(retry).as_str(), "proj-1");
    let later = candidate(&registry, other, project_fixture);
    assert_eq!(registry.publish(later).as_str(), "proj-2");
}

#[test]
fn path_prefers_live_project_then_retained_text_then_empty() {
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    let mut registry = ProjectRegistry::new();
    let id = registry
        .publish(candidate(&registry, repo.clone(), project_fixture))
        .into_string();
    registry.retain_entity_path("entity".into(), "stored/../verbatim".into());
    registry.bind_entity("entity".into(), id);
    assert_eq!(
        registry.project_path_for("entity"),
        repo.display().to_string()
    );

    registry.bind_entity("entity".into(), "missing-project".into());
    assert_eq!(registry.project_path_for("entity"), "stored/../verbatim");
    assert_eq!(registry.project_path_for("unknown"), "");
}

#[test]
fn unbind_removes_both_live_binding_and_retained_path() {
    let mut registry = ProjectRegistry::new();
    registry.bind_entity("entity".into(), "proj-1".into());
    registry.retain_entity_path("entity".into(), "/missing/repo".into());
    registry.unbind_entity("entity");
    assert_eq!(registry.project_id_of("entity"), None);
    assert_eq!(registry.project_path_for("entity"), "");
}

#[test]
fn missing_repository_recovery_keeps_verbatim_path_without_a_live_binding() {
    let mut registry = ProjectRegistry::new();
    registry.retain_entity_path("run-1".into(), "~/gone/../repo".into());
    assert_eq!(registry.project_id_of("run-1"), None);
    assert_eq!(registry.project_path_for("run-1"), "~/gone/../repo");
}

/// Construct the real capability-owned Project without starting a session.
fn project_fixture(id: ProjectId, path: &Path, base: &str) -> Project {
    let id = id.into_string();
    Project {
        registration_generation: 0,
        environment_id: String::new(),
        project_key: path.display().to_string(),
        home_path: path.to_path_buf(),
        added_sources: Vec::new(),
        archived_at: None,
        space_id: "default".into(),
        task_stall_thresholds: Default::default(),
        name: path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("project")
            .to_string(),
        repo_path: path.to_path_buf(),
        base_branch: base.to_string(),
        is_git: true,
        sources: vec![],
        next_source: 1,
        orch: Orchestrator::new(
            path,
            path.join(".registry-test-worktrees").join(&id),
            Agent::Warm(Box::new(HarnessSpec::new("true"))),
            Templates::default(),
            PathBuf::from("/bin/true"),
        ),
        id,
        isolation: None,
    }
}

#[test]
fn configured_source_keeps_a_filesystem_root_reference() {
    let source = super::configured_source(
        0,
        &serde_json::json!({
            "id":"source-1", "path":"/", "name":"root", "mount":"root"
        }),
    )
    .expect("a root directory remains a source reference");
    assert_eq!(source.path, PathBuf::from("/"));
    assert_eq!(source.name, "root");
}

#[test]
fn environments_referencing_reads_owners_instead_of_home_identity() {
    let root = tempfile::tempdir().unwrap();
    let shared = root.path().join("shared");
    let home = root.path().join("home");
    std::fs::create_dir(&shared).unwrap();
    std::fs::create_dir(&home).unwrap();
    let mut registry = ProjectRegistry::new();
    registry.restore_environments(&serde_json::json!({"environments":[
        {"id":"env-1","sources":[{"id":"source-1","path":shared}]},
        {"id":"env-2","sources":[{"id":"source-1","path":home}]},
        {"id":"env-3","sources":[]}
    ]}));
    let mut project = candidate(&registry, home.clone(), project_fixture);
    project.set_environment("env-2");
    registry.publish(project);
    registry.at_mut(0).added_sources =
        super::configured_sources(&[serde_json::json!({"id":"source-2","path":shared})]);
    registry.park(serde_json::json!({
        "id":"proj-2", "environment_id":"env-3", "path":root.path().join("away"),
        "added_sources":[{"id":"source-7","path":shared}]
    }));
    assert_eq!(
        registry
            .environments_referencing(&shared.join("."))
            .iter()
            .map(|environment| environment.id.as_str())
            .collect::<Vec<_>>(),
        ["env-1", "env-2", "env-3"]
    );
    assert!(registry
        .environments_referencing(&root.path().join("absent"))
        .is_empty());
}

#[test]
fn registered_sources_include_hidden_and_parked_references() {
    let root = tempfile::tempdir().unwrap();
    let hidden = root.path().join("hidden");
    let parked_added = root.path().join("parked-added");
    let parked_legacy = root.path().join("parked-legacy");
    let unknown_owner = root.path().join("unknown-owner");
    let mut registry = ProjectRegistry::new();
    registry.restore_environments(&serde_json::json!({"environments":[
        {"id":"env-1","sources":[{"id":"source-1","path":hidden}]}
    ]}));
    registry.park(serde_json::json!({
        "id":"proj-1", "environment_id":"env-1", "path":root.path().join("away"),
        "added_sources":[{"id":"source-2","path":parked_added}],
        "sources":[{"id":"source-3","path":parked_legacy}]
    }));
    registry.park(serde_json::json!({
        "id":"proj-2", "environment_id":"env-missing", "path":root.path().join("away-2"),
        "sources":[{"id":"source-4","path":unknown_owner}]
    }));
    let paths = registry
        .registered_sources()
        .into_iter()
        .map(|source| source.path)
        .collect::<Vec<_>>();
    assert!(paths.contains(&hidden));
    assert!(paths.contains(&parked_added));
    assert!(
        !paths.contains(&parked_legacy),
        "a known environment owns the current references"
    );
    assert!(
        paths.contains(&unknown_owner),
        "a parked unknown owner keeps its legacy references reserved"
    );
}

#[test]
fn source_repoint_excludes_only_owning_record_from_containment_checks() {
    let root = tempfile::tempdir().unwrap();
    let shared = root.path().join("shared");
    let home = root.path().join("home");
    std::fs::create_dir(&shared).unwrap();
    std::fs::create_dir(&home).unwrap();
    let mut registry = ProjectRegistry::new();
    registry.restore_environments(&serde_json::json!({"environments":[
        {"id":"env-1","sources":[{"id":"source-1","path":shared}]},
        {"id":"env-2","sources":[{"id":"source-1","path":shared}]},
        {"id":"env-3","sources":[{"id":"source-1","path":home}]}
    ]}));
    for environment in ["env-1", "env-3"] {
        let mut project = candidate(&registry, home.clone(), project_fixture);
        project.set_environment(environment);
        registry.publish(project);
    }
    registry.at_mut(0).sources =
        super::configured_sources(&[serde_json::json!({"id":"source-1","path":shared})]);
    registry.at_mut(1).added_sources =
        super::configured_sources(&[serde_json::json!({"id":"source-2","path":shared})]);
    assert_eq!(
        registry
            .registered_sources_except("proj-1", "source-1")
            .iter()
            .filter(|source| source.path == shared)
            .count(),
        2,
        "a sibling environment and project addition still reference the old folder"
    );
    assert_eq!(
        registry
            .registered_sources_except("proj-2", "source-2")
            .iter()
            .filter(|source| source.path == shared)
            .count(),
        2,
        "removing a project addition must retain both environment references"
    );
}

#[test]
fn new_sibling_projection_does_not_copy_environment_sync_status() {
    let root = tempfile::tempdir().unwrap();
    let shared = root.path().join("shared");
    std::fs::create_dir(&shared).unwrap();
    let mut registry = ProjectRegistry::new();
    let sources = super::configured_sources(&[serde_json::json!({"id":"source-1","path":shared})]);
    // The candidate publishes its own environment with these references.
    let first = candidate(&registry, shared.clone(), |id, path, base| {
        let mut project = project_fixture(id, path, base);
        project.sources = sources;
        project
    });
    registry.publish(first);
    let status = super::base_sync::SyncStatus {
        state: super::base_sync::SyncState::Synced,
        reason: None,
        ahead: 0,
        behind: 0,
        commits: 3,
        needs_you: false,
        last_attempt_ms: 100,
        last_synced_ms: Some(100),
        last_fetched_ms: Some(100),
        timeouts: 0,
    };
    registry
        .source_mut("proj-1", "source-1")
        .unwrap()
        .sync_status = Some(status.clone());
    registry.reconcile_project_sources("proj-1");
    let mut second = candidate(&registry, shared, project_fixture);
    second.set_environment("env-1");
    registry.publish(second);
    registry.reconcile_project_sources("proj-2");
    assert_eq!(
        registry.get("proj-1").unwrap().sources[0].sync_status,
        Some(status)
    );
    assert_eq!(registry.get("proj-2").unwrap().sources[0].sync_status, None,
        "a new reference has never synced even when its environment source carries another owner's runtime projection");
}
