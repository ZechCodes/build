use super::*;
use crate::git_fixture::{git_in, init_repo_named};
use crate::project_details::wire::{DiskKind, DiskProject};
use std::collections::HashSet;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::mpsc;
use std::time::Duration;

const MIB: usize = 1024 * 1024;

fn budget_of(entries: u64) -> Budget {
    Budget::new(entries, Duration::from_secs(60), Arc::default())
}

fn place(project: &str, kind: DiskKind, path: &Path) -> Place {
    let name = path.file_name().unwrap().to_string_lossy().into_owned();
    Place {
        project: DiskProject {
            id: project.into(),
            name: project.to_uppercase(),
        },
        id: format!("{kind:?}:{name}"),
        kind,
        name,
        path: path.to_owned(),
        is_git: false,
        drive_away: false,
        may_be_absent: false,
    }
}

fn source(project: &str, path: &Path) -> Place {
    place(project, DiskKind::Source, path)
}

fn request(places: &[Place]) -> DiskRequest {
    DiskRequest {
        project_id: "a".into(),
        places: places.to_vec(),
        receiver_root: "/nonexistent/receivers".into(),
        drive_unavailable: false,
        budget: Box::new(|| budget_of(100_000)),
    }
}

fn folder(parent: &Path, name: &str, mib: usize) -> PathBuf {
    let path = parent.join(name);
    std::fs::create_dir_all(&path).unwrap();
    if mib > 0 {
        std::fs::write(path.join("data"), vec![7u8; mib * MIB]).unwrap();
    }
    path
}

/// Whole mebibytes, which folders' own blocks never add up to here.
fn mib(bytes: u64) -> u64 {
    bytes / MIB as u64
}

fn sizes(items: &[DiskItem]) -> Vec<(&str, Option<u64>)> {
    items
        .iter()
        .map(|item| (item.name.as_str(), item.bytes.map(mib)))
        .collect()
}

#[test]
fn a_hardlinked_file_counts_once_within_and_across_places() {
    let dir = tempfile::tempdir().unwrap();
    let source_dir = folder(dir.path(), "source", 2);
    let workspace = folder(dir.path(), "workspace", 1);
    std::fs::hard_link(source_dir.join("data"), source_dir.join("again")).unwrap();
    std::fs::hard_link(source_dir.join("data"), workspace.join("linked")).unwrap();
    let measured = measure(
        request(&[
            source("a", &source_dir),
            place("a", DiskKind::Workspace, &workspace),
        ]),
        None,
    );
    assert_eq!(
        sizes(&measured.items),
        [("source", Some(2)), ("workspace", Some(1))]
    );
    assert_eq!(mib(measured.total_bytes), 3);
    assert!(!measured.partial);
}

#[test]
fn a_nested_place_belongs_to_its_deepest_owner_whichever_project_that_is() {
    let dir = tempfile::tempdir().unwrap();
    let outer = folder(dir.path(), "outer", 1);
    let own = folder(&outer, "own", 2);
    let theirs = folder(&outer, "theirs", 4);
    let measured = measure(
        request(&[source("a", &outer), source("a", &own), source("b", &theirs)]),
        None,
    );
    assert_eq!(
        sizes(&measured.items),
        [("outer", Some(1)), ("own", Some(2))]
    );
}

#[test]
fn a_folder_two_projects_use_is_named_apart_from_the_total() {
    let dir = tempfile::tempdir().unwrap();
    let own = folder(dir.path(), "own", 1);
    let common = folder(dir.path(), "common", 2);
    let alias = dir.path().join("alias");
    symlink(&common, &alias).unwrap();
    std::fs::hard_link(common.join("data"), own.join("linked")).unwrap();
    let measured = measure(
        request(&[source("a", &own), source("a", &common), source("b", &alias)]),
        None,
    );
    assert_eq!(sizes(&measured.items), [("own", Some(1))]);
    assert_eq!(mib(measured.total_bytes), 1);
    let [shared] = measured.shared.as_slice() else {
        panic!("{measured:?}");
    };
    assert_eq!(shared.item.name, "common");
    assert_eq!(shared.item.bytes.map(mib), Some(2));
    let users: Vec<_> = shared.projects.iter().map(|user| &user.name).collect();
    assert_eq!(users, ["A", "B"]);
}

#[test]
fn a_workspace_that_is_the_source_folder_is_listed_once() {
    let dir = tempfile::tempdir().unwrap();
    let checkout = folder(dir.path(), "checkout", 1);
    let measured = measure(
        request(&[
            source("a", &checkout),
            place("a", DiskKind::Workspace, &checkout),
        ]),
        None,
    );
    assert_eq!(measured.items.len(), 1);
    assert_eq!(measured.items[0].kind, DiskKind::Source);
    assert!(measured.shared.is_empty());
}

#[test]
fn a_link_out_of_a_place_is_not_followed() {
    let dir = tempfile::tempdir().unwrap();
    let outside = folder(dir.path(), "outside", 4);
    let inside = folder(dir.path(), "inside", 1);
    symlink(&outside, inside.join("link")).unwrap();
    let measured = measure(request(&[source("a", &inside)]), None);
    assert_eq!(mib(measured.total_bytes), 1);
}

#[test]
fn an_unreadable_folder_makes_the_size_partial() {
    let dir = tempfile::tempdir().unwrap();
    let root = folder(dir.path(), "root", 1);
    let closed = folder(&root, "closed", 2);
    std::fs::set_permissions(&closed, PermissionsExt::from_mode(0o000)).unwrap();
    let readable_anyway = std::fs::read_dir(&closed).is_ok();
    let measured = measure(request(&[source("a", &root)]), None);
    std::fs::set_permissions(&closed, PermissionsExt::from_mode(0o755)).unwrap();
    if readable_anyway {
        return; // Running as root, whom no mode refuses.
    }
    assert_eq!(measured.items[0].status, DiskStatus::Partial);
    assert_eq!(measured.items[0].unreadable, 1);
    assert_eq!(measured.items[0].bytes.map(mib), Some(1));
    assert!(measured.partial);
}

#[test]
fn a_missing_source_is_unavailable_and_a_missing_archive_is_left_out() {
    let dir = tempfile::tempdir().unwrap();
    let mut archived = place("a", DiskKind::Workspace, &dir.path().join("archived"));
    archived.may_be_absent = true;
    let missing = source("a", &dir.path().join("missing"));
    let measured = measure(request(&[missing, archived]), None);
    assert_eq!(sizes(&measured.items), [("missing", None)]);
    assert_eq!(measured.items[0].status, DiskStatus::Unavailable);
    assert!(measured.partial);
}

#[test]
fn a_disconnected_drive_keeps_the_last_size_and_its_date() {
    let dir = tempfile::tempdir().unwrap();
    let here = folder(dir.path(), "here", 1);
    let drive = folder(dir.path(), "drive", 2);
    let mut places = [source("a", &here), source("a", &drive)];
    let before = measure(request(&places), None);
    std::fs::remove_dir_all(&drive).unwrap();
    places[1].drive_away = true;
    places[1].may_be_absent = true;
    let after = measure(request(&places), Some(&before));
    assert_eq!(after.items[1].status, DiskStatus::DriveUnavailable);
    assert_eq!(after.items[1].bytes, before.items[1].bytes);
    assert_eq!(after.items[1].measured_at, before.items[1].measured_at);
    assert_ne!(after.items[0].measured_at, before.items[0].measured_at);
    assert_eq!(mib(after.total_bytes), 3);
    assert!(after.partial);
}

#[test]
fn workspaces_a_missing_drive_hides_make_the_total_partial() {
    let dir = tempfile::tempdir().unwrap();
    let mut asked = request(&[source("a", &folder(dir.path(), "source", 1))]);
    asked.drive_unavailable = true;
    let measured = measure(asked, None);
    assert_eq!(measured.items[0].status, DiskStatus::Ok);
    assert!(measured.partial && measured.drive_unavailable);
}

#[test]
fn an_unfinished_walk_keeps_the_last_size_and_counts_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let root = folder(dir.path(), "root", 1);
    let places = [source("a", &root)];
    let mut cut = request(&places);
    cut.budget = Box::new(|| budget_of(1));
    let never = measure(cut, None);
    assert_eq!(never.items[0].status, DiskStatus::Unfinished);
    assert_eq!((never.items[0].bytes, never.total_bytes), (None, 0));

    let before = measure(request(&places), None);
    std::fs::write(root.join("more"), vec![7u8; 4 * MIB]).unwrap();
    let mut cut = request(&places);
    cut.budget = Box::new(|| budget_of(1));
    let after = measure(cut, Some(&before));
    assert_eq!(after.items[0].status, DiskStatus::Unfinished);
    assert_eq!(after.items[0].bytes, before.items[0].bytes);
    assert_eq!(after.items[0].measured_at, before.items[0].measured_at);
    assert!(after.partial);
}

#[test]
fn a_walk_that_stops_leaves_its_links_for_the_next_place() {
    let dir = tempfile::tempdir().unwrap();
    let first = folder(dir.path(), "first", 1);
    std::fs::hard_link(first.join("data"), first.join("again")).unwrap();
    let mut counted = Counted::new();
    let stopped = walk::measure(&first, &HashSet::new(), &mut counted, &budget_of(2));
    assert_eq!(stopped, Err(Stopped::Unfinished));
    assert!(counted.is_empty());
}

#[test]
fn review_copies_and_outside_git_data_are_named_and_shared_by_repository() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let repo = init_repo_named(&root, "repo");
    for tree in ["one", "two"] {
        let path = root.join(tree);
        git_in(
            &repo,
            &["worktree", "add", "-q", "-b", tree, path.to_str().unwrap()],
        );
    }
    let receivers = root.join("receivers");
    std::fs::create_dir(&receivers).unwrap();
    let id = crate::reviews::receivers::repository_id(&repo).unwrap();
    folder(&receivers, &format!("{id}.git"), 1);
    let git = |project, name: &str| Place {
        is_git: true,
        ..source(project, &root.join(name))
    };
    let mut asked = request(&[git("a", "one"), git("b", "two")]);
    asked.receiver_root = receivers.clone();
    let measured = measure(asked, None);
    assert_eq!(measured.items.len(), 1);
    let kinds: Vec<_> = measured.shared.iter().map(|it| it.item.kind).collect();
    assert_eq!(kinds, [DiskKind::Reviews, DiskKind::GitData]);

    let mut alone = request(&[git("a", "repo")]);
    alone.receiver_root = receivers;
    let measured = measure(alone, None);
    let kinds: Vec<_> = measured.items.iter().map(|item| item.kind).collect();
    assert_eq!(kinds, [DiskKind::Source, DiskKind::Reviews]);
    assert!(measured.shared.is_empty());
}

fn wait_until_idle(service: &DiskService, project: &str) -> ProjectDisk {
    for _ in 0..500 {
        let read = service.read(project);
        if read.state == DiskState::Idle {
            return read;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    panic!("{project} never finished");
}

#[test]
fn reading_starts_nothing_and_requests_for_one_project_share_a_walk() {
    let dir = tempfile::tempdir().unwrap();
    let places = [source("a", &folder(dir.path(), "source", 1))];
    let service = Arc::new(DiskService::default());
    let untouched = service.read("a");
    assert_eq!(untouched.state, DiskState::Idle);
    assert_eq!(untouched.measurement, None);

    let (started, has_started) = mpsc::channel();
    let (release, released) = mpsc::channel::<()>();
    let released = Mutex::new(released);
    let mut held = request(&places);
    held.budget = Box::new(move || {
        started.send(()).unwrap();
        released.lock().unwrap().recv().unwrap();
        budget_of(1000)
    });
    service.request(held).unwrap();
    has_started
        .recv_timeout(Duration::from_secs(5))
        .expect("the walk starts");
    let joined = service.request(request(&places)).unwrap();
    assert_eq!(joined.state, DiskState::Measuring);

    let mut other = request(&[source("b", &places[0].path)]);
    other.project_id = "b".into();
    assert_eq!(service.request(other).unwrap().state, DiskState::Queued);
    release.send(()).unwrap();

    let done = wait_until_idle(&service, "a").measurement.unwrap();
    assert_eq!(mib(done.total_bytes), 1);
    assert!(wait_until_idle(&service, "b").measurement.is_some());
    assert!(has_started.try_recv().is_err(), "one walk served both");
}

#[test]
fn a_walk_that_panics_frees_the_project_and_keeps_the_last_measurement() {
    let dir = tempfile::tempdir().unwrap();
    let places = [source("a", &folder(dir.path(), "source", 1))];
    let service = Arc::new(DiskService::default());
    service.request(request(&places)).unwrap();
    let before = wait_until_idle(&service, "a").measurement;
    assert!(before.is_some());
    let mut broken = request(&places);
    broken.budget = Box::new(|| panic!("a broken walk"));
    service.request(broken).unwrap();
    assert_eq!(wait_until_idle(&service, "a").measurement, before);
}

#[test]
fn a_stopping_bridge_ends_the_walk() {
    let dir = tempfile::tempdir().unwrap();
    let mut asked = request(&[source("a", &folder(dir.path(), "source", 1))]);
    let stop = Arc::new(AtomicBool::new(true));
    asked.budget = Box::new(move || Budget::new(1000, Duration::from_secs(60), stop.clone()));
    let measured = measure(asked, None);
    assert_eq!(measured.items[0].status, DiskStatus::Unfinished);
}
