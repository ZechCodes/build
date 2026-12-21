use super::storage::{ACTIVE_LOCATIONS_FILE, LOCATION_MARKER_FILE, REQUESTED_LOCATIONS_FILE};
use super::*;
use crate::reclaim::containment::WorkspaceBoundary;
use serde_json::json;

/// Both roots live in temporary directories; "drive" stands in for a mount.
struct Fixture {
    temp: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        let fixture = Self {
            temp: tempfile::tempdir().unwrap(),
        };
        fs::create_dir_all(fixture.primary()).unwrap();
        fs::create_dir_all(fixture.location()).unwrap();
        fs::write(fixture.location().join(LOCATION_MARKER_FILE), "drive-id\n").unwrap();
        fixture
    }

    fn base(&self) -> PathBuf {
        fs::canonicalize(self.temp.path()).unwrap()
    }

    fn primary(&self) -> PathBuf {
        self.base().join("worktrees/workspaces")
    }

    fn location(&self) -> PathBuf {
        self.base().join("drive/build-workspaces")
    }

    fn request(&self, settings: serde_json::Value) {
        fs::write(
            self.primary().join(REQUESTED_LOCATIONS_FILE),
            settings.to_string(),
        )
        .unwrap();
    }

    fn place(&self, active: Option<PathBuf>) {
        self.request(json!({"version": 1, "projects": {"proj-1": {
            "active": active,
            "locations": [{"path": self.location(), "id": "drive-id"}],
        }}}));
    }

    fn placed(self) -> Self {
        self.place(Some(self.location()));
        self
    }

    fn unplug(&self) {
        fs::rename(self.base().join("drive"), self.base().join("unplugged")).unwrap();
    }

    fn replug(&self) {
        fs::rename(self.base().join("unplugged"), self.base().join("drive")).unwrap();
    }

    fn start(&self) -> WorkspaceRegistry {
        WorkspaceRegistry::recover(self.primary()).unwrap()
    }
}

fn sources() -> Vec<WorkspaceSource> {
    vec![WorkspaceSource {
        id: "source".into(),
        name: "source".into(),
        mount: "source".into(),
        path: PathBuf::from("/source"),
        is_git: false,
        base_branch: String::new(),
    }]
}

fn begin(registry: &mut WorkspaceRegistry, project: &str, name: &str) -> Workspace {
    registry.begin(project, name, &sources()).unwrap()
}

fn reserve(registry: &WorkspaceRegistry, project: &str) -> Result<Workspace, String> {
    registry.reserve_delivery_workspace(project, "reserved", &sources(), Isolation::Worktree)
}

fn boundary(registry: &WorkspaceRegistry, workspace: &Workspace) -> Option<WorkspaceBoundary> {
    WorkspaceBoundary::new(
        registry.storage_anchor_for(&workspace.root),
        &workspace.root,
        Vec::new(),
    )
}

#[test]
fn unset_projects_keep_the_primary_root() {
    let fixture = Fixture::new();
    let mut registry = fixture.start();
    let workspace = begin(&mut registry, "proj-1", "plain");
    assert_eq!(workspace.root, fixture.primary().join("proj-1/plain"));
    assert!(!fixture.primary().join(ACTIVE_LOCATIONS_FILE).exists());
}

#[test]
fn only_the_configured_project_moves_and_both_roots_survive_a_restart() {
    let fixture = Fixture::new();
    let old = begin(&mut fixture.start(), "proj-1", "old");
    let manifest = fs::read(old.root.join(MANIFEST_FILE)).unwrap();
    fixture.place(Some(fixture.location()));

    let mut registry = fixture.start();
    let new = begin(&mut registry, "proj-1", "new");
    let other = begin(&mut registry, "proj-2", "other");
    assert_eq!(new.root, fixture.location().join("proj-1/new"));
    assert_eq!(other.root, fixture.primary().join("proj-2/other"));

    let restarted = fixture.start();
    for workspace in [&old, &new, &other] {
        assert_eq!(restarted.get(&workspace.id).unwrap().root, workspace.root);
    }
    // Already marked interrupted by the second start, and untouched by the setting.
    let rewritten: Workspace =
        serde_json::from_slice(&fs::read(old.root.join(MANIFEST_FILE)).unwrap()).unwrap();
    let original: Workspace = serde_json::from_slice(&manifest).unwrap();
    assert_eq!(rewritten.root, original.root);
    assert_eq!(rewritten.id, original.id);
}

#[test]
fn another_projects_directory_in_the_location_is_ignored() {
    let fixture = Fixture::new().placed();
    let mut registry = fixture.start();
    let stray = begin(&mut registry, "proj-2", "stray");
    let foreign = fixture.location().join("proj-2/stray");
    fs::create_dir_all(foreign.parent().unwrap()).unwrap();
    fs::rename(&stray.root, &foreign).unwrap();
    assert!(fixture.start().get(&stray.id).is_none());
}

#[test]
fn a_changed_setting_waits_for_the_next_start() {
    let fixture = Fixture::new();
    let running = fixture.start();
    fixture.place(Some(fixture.location()));
    let off_lock = WorkspaceRegistry::load(fixture.primary()).unwrap();
    for registry in [&running, &off_lock] {
        assert!(reserve(registry, "proj-1")
            .unwrap()
            .root
            .starts_with(fixture.primary()));
    }
    assert!(reserve(&fixture.start(), "proj-1")
        .unwrap()
        .root
        .starts_with(fixture.location()));
}

#[test]
fn returning_to_the_default_keeps_placed_workspaces() {
    let fixture = Fixture::new().placed();
    let placed = begin(&mut fixture.start(), "proj-1", "placed");
    fixture.place(None);
    let mut registry = fixture.start();
    assert_eq!(registry.get(&placed.id).unwrap().root, placed.root);
    let next = begin(&mut registry, "proj-1", "next");
    assert!(next.root.starts_with(fixture.primary()));
}

#[test]
fn a_missing_drive_refuses_new_work_and_keeps_old_workspaces() {
    let fixture = Fixture::new();
    let old = begin(&mut fixture.start(), "proj-1", "old");
    fixture.place(Some(fixture.location()));
    let placed = begin(&mut fixture.start(), "proj-1", "placed");
    fixture.unplug();

    let mut registry = fixture.start();
    assert!(registry.get(&old.id).is_some());
    let error = registry.begin("proj-1", "refused", &sources()).unwrap_err();
    assert!(error.contains("unavailable"), "{error}");
    assert!(reserve(&registry, "proj-1").is_err());
    let unloaded = WorkspaceRegistry::empty(fixture.primary());
    assert!(reserve(&unloaded, "proj-1").is_err());
    assert!(!fixture.base().join("drive").exists());
    assert!(!fixture.primary().join("proj-1/refused").exists());
    begin(&mut registry, "proj-2", "unaffected");

    fixture.replug();
    assert_eq!(
        fixture.start().get(&placed.id).unwrap().root,
        placed.root,
        "the workspace returns with its drive"
    );
}

#[test]
fn a_stray_directory_does_not_stand_in_for_the_drive() {
    let fixture = Fixture::new().placed();
    fixture.unplug();
    fs::create_dir_all(fixture.location()).unwrap();
    assert!(reserve(&fixture.start(), "proj-1").is_err());
    fs::write(fixture.location().join(LOCATION_MARKER_FILE), "another-id").unwrap();
    assert!(reserve(&fixture.start(), "proj-1").is_err());
    assert!(!fixture.location().join("proj-1").exists());
}

#[test]
fn a_drive_lost_while_running_keeps_its_rows() {
    let fixture = Fixture::new().placed();
    let mut registry = fixture.start();
    let placed = begin(&mut registry, "proj-1", "placed");
    fixture.unplug();
    registry.reload().unwrap();
    assert!(registry.get(&placed.id).is_some());
    assert!(registry.reload_workspace(&placed.id, &placed.root).is_err());
    assert!(registry.get(&placed.id).is_some());
}

#[test]
fn a_damaged_location_costs_only_its_own_workspaces() {
    let fixture = Fixture::new().placed();
    let mut registry = fixture.start();
    let placed = begin(&mut registry, "proj-1", "placed");
    let other = begin(&mut registry, "proj-2", "other");
    fs::write(placed.root.join(MANIFEST_FILE), b"not json").unwrap();
    let restarted = fixture.start();
    assert!(restarted.get(&placed.id).is_none());
    assert!(restarted.get(&other.id).is_some());
}

#[test]
fn reservations_journal_in_the_primary_root_and_resume_in_their_own() {
    let fixture = Fixture::new();
    let old = reserve(&fixture.start(), "proj-1").unwrap();
    fixture.start().claim_delivery_workspace(&old).unwrap();
    fixture.place(Some(fixture.location()));

    let mut registry = fixture.start();
    let new = reserve(&registry, "proj-1").unwrap();
    registry.claim_delivery_workspace(&new).unwrap();
    let private = reserve(&registry, "proj-1").unwrap();
    registry.claim_creation_workspace(&private).unwrap();
    for (journal, workspace) in [
        (".delivery-reservations", &new),
        (".creation-reservations", &private),
    ] {
        assert!(workspace.root.starts_with(fixture.location()));
        let path = Path::new(journal).join(&workspace.id);
        assert!(fixture.primary().join(&path).is_file());
        assert!(!fixture.location().join(&path).exists());
    }

    // Even after the setting is cleared, each resumes where it was reserved.
    fixture.place(None);
    let mut restarted = fixture.start();
    for reserved in [&old, &new] {
        let resumed = restarted.claim_delivery_workspace(reserved).unwrap();
        assert_eq!(resumed.root, reserved.root);
    }
    restarted.claim_creation_workspace(&private).unwrap();
    restarted.validate_creation_cleanup(&private).unwrap();
}

#[test]
fn a_reservation_cannot_resume_without_its_drive() {
    let fixture = Fixture::new().placed();
    let mut registry = fixture.start();
    let reserved = reserve(&registry, "proj-1").unwrap();
    fixture.unplug();
    assert!(registry.claim_delivery_workspace(&reserved).is_err());
    assert!(registry.claim_creation_workspace(&reserved).is_err());
    assert!(!reserved.root.exists());
    assert!(!fixture.base().join("drive").exists());
}

#[test]
fn a_reservation_in_another_projects_location_is_refused() {
    let fixture = Fixture::new().placed();
    let mut registry = fixture.start();
    let mut reserved = reserve(&registry, "proj-2").unwrap();
    let name = reserved.root.file_name().unwrap().to_owned();
    reserved.root = fixture.location().join("proj-2").join(name);
    for directory in &mut reserved.directories {
        directory.path = reserved.root.join("source");
    }
    assert!(registry.claim_delivery_workspace(&reserved).is_err());
    assert!(!reserved.root.exists());
}

#[test]
fn a_redirected_project_directory_is_refused() {
    let fixture = Fixture::new().placed();
    let foreign = fixture.base().join("foreign");
    fs::create_dir(&foreign).unwrap();
    std::os::unix::fs::symlink(&foreign, fixture.location().join("proj-1")).unwrap();
    let mut registry = fixture.start();
    assert!(registry.begin("proj-1", "redirected", &sources()).is_err());
    let reserved = reserve(&registry, "proj-1").unwrap();
    assert!(registry.claim_delivery_workspace(&reserved).is_err());
    assert_eq!(fs::read_dir(foreign).unwrap().count(), 0);
}

#[test]
fn retry_and_removal_are_contained_in_each_root() {
    let fixture = Fixture::new();
    let old = begin(&mut fixture.start(), "proj-1", "old");
    fixture.place(Some(fixture.location()));
    begin(&mut fixture.start(), "proj-1", "new");

    let mut registry = fixture.start();
    let rows: Vec<Workspace> = registry.list(Some("proj-1")).into_iter().cloned().collect();
    assert_eq!(rows.len(), 2);
    for workspace in &rows {
        registry.claim_retry(&workspace.id).unwrap();
        let guard = boundary(&registry, workspace)
            .unwrap()
            .validate_removal()
            .unwrap();
        guard.mark_cleanup_started().unwrap();
        assert!(registry
            .storage_anchor_for(&workspace.root)
            .checkout_cleanup_started(&workspace.root)
            .unwrap());
    }
    // One root's anchor never vouches for a workspace in the other.
    let placed = rows.iter().find(|row| row.id != old.id).unwrap();
    assert!(WorkspaceBoundary::new(
        registry.storage_anchor_for(&old.root),
        &placed.root,
        Vec::new()
    )
    .is_none());
}

#[test]
fn a_replaced_location_is_not_trusted_for_removal() {
    let fixture = Fixture::new().placed();
    let mut registry = fixture.start();
    let placed = begin(&mut registry, "proj-1", "placed");
    let boundary = boundary(&registry, &placed).unwrap();
    fixture.unplug();
    fs::create_dir_all(&placed.root).unwrap();
    assert!(boundary.validate_removal().is_err());
}

#[test]
fn invalid_settings_refuse_only_the_projects_they_name() {
    let fixture = Fixture::new();
    let old = begin(&mut fixture.start(), "proj-1", "old");
    let inside = fixture.primary().join("nested");
    for (active, path) in [
        (json!("relative"), json!("relative")),
        (json!("/"), json!("/")),
        (json!("/a/../b"), json!("/a/../b")),
        (json!(inside), json!(inside)),
        (json!(fixture.base()), json!(fixture.base())),
        (json!("/unlisted"), json!(fixture.location())),
    ] {
        fixture.request(json!({"version": 1, "projects": {"proj-1": {
            "active": active, "locations": [{"path": path, "id": "drive-id"}],
        }}}));
        let registry = fixture.start();
        assert!(reserve(&registry, "proj-1").is_err(), "{active}");
        assert!(reserve(&registry, "proj-2").is_ok(), "{active}");
        assert!(registry.get(&old.id).is_some(), "{active}");
    }
}

#[test]
fn unreadable_settings_refuse_new_work_and_keep_old_workspaces() {
    let fixture = Fixture::new();
    let old = begin(&mut fixture.start(), "proj-1", "old");
    for contents in ["not json", r#"{"version": 2, "projects": {}}"#] {
        fs::write(fixture.primary().join(REQUESTED_LOCATIONS_FILE), contents).unwrap();
        let registry = fixture.start();
        assert!(registry.get(&old.id).is_some());
        assert!(reserve(&registry, "proj-1").is_err());
    }
}
