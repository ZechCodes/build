use super::*;
use crate::git_fixture::{git_in, init_repo};
use crate::worktree::{describe_checkout, ExternalWorktree};

const PROJECT: &str = "project-1";

fn checkout() -> (tempfile::TempDir, ExternalWorktree) {
    let (dir, repo) = init_repo();
    let path = dir.path().join("linked");
    git_in(
        &repo,
        &["worktree", "add", path.to_str().unwrap(), "-b", "topic"],
    );
    (
        dir,
        describe_checkout(&path, "main", crate::worktree::unix_now()).unwrap(),
    )
}

fn publish(cache: &mut DiffCache, rows: Vec<ExternalWorktree>, now: Instant) -> CachePublication {
    let claim = cache
        .claim_refresh(DiffCacheKey::ExternalScan(PROJECT.into()))
        .unwrap();
    cache.publish_refresh(
        claim,
        Some(DiffCacheEntry::ExternalScan {
            project_id: PROJECT.into(),
            worktrees: rows,
        }),
        now,
    )
}

#[test]
fn edits_head_moves_and_membership_changes_still_publish() {
    let (_dir, clean) = checkout();
    let mut cache = DiffCache::default();
    cache.register_project(PROJECT.into());
    let start = Instant::now();
    let mut changed = |rows, tick| {
        let now = start + Duration::from_secs(tick);
        assert_eq!(
            publish(&mut cache, rows, now),
            vec![CacheEffect::BoardChanged]
        );
        assert_eq!(cache.external_scan_cache(PROJECT).unwrap().changed_at, now);
    };
    changed(vec![], 0);
    changed(vec![clean.clone()], 1);
    let path = &clean.path;
    std::fs::write(path.join("README.md"), "edited\n").unwrap();
    let describe = || describe_checkout(path, "main", crate::worktree::unix_now()).unwrap();
    let dirty = describe();
    assert_eq!(dirty.head_sha, clean.head_sha);
    assert_eq!(dirty.dirty_files, 1);
    changed(vec![dirty], 2);
    // An empty commit moves HEAD without touching the dirty file.
    git_in(path, &["commit", "--allow-empty", "-m", "move HEAD"]);
    let moved = describe();
    assert_ne!(moved.head_sha, clean.head_sha);
    assert_eq!(moved.dirty_files, 1);
    changed(vec![moved], 3);
    changed(vec![], 4);
}

#[test]
fn age_only_upsert_refreshes_the_sample_without_superseding_a_scan() {
    let (_dir, mut row) = checkout();
    let mut cache = DiffCache::default();
    cache.register_project(PROJECT.into());
    let start = Instant::now();
    publish(&mut cache, vec![row.clone()], start);
    let key = DiffCacheKey::ExternalScan(PROJECT.into());
    let claim = cache.claim_refresh(key.clone()).unwrap();
    row.head_age_seconds += 1;
    assert!(cache
        .note_worktree_appeared(PROJECT, row.clone())
        .is_empty());
    assert!(!cache.refresh_is_superseded(&key));
    let current = cache.external_scan_cache(PROJECT).unwrap();
    assert_eq!(current.worktrees, [row.clone()]);
    assert_eq!((current.scanned_at, current.changed_at), (start, start));

    row.behind = Some(33);
    assert_eq!(
        cache.note_worktree_appeared(PROJECT, row.clone()),
        vec![CacheEffect::BoardChanged]
    );
    assert!(cache.refresh_is_superseded(&key));
    let stale = DiffCacheEntry::ExternalScan {
        project_id: PROJECT.into(),
        worktrees: vec![],
    };
    assert!(cache
        .publish_refresh(claim, Some(stale), Instant::now())
        .is_empty());
    assert_eq!(cache.external_scan(PROJECT).worktrees, [row]);
}

#[test]
fn a_material_change_after_an_aging_row_wins() {
    let (_dir, mut first) = checkout();
    let mut other = first.clone();
    other.path.set_file_name("second");
    let mut cache = DiffCache::default();
    cache.register_project(PROJECT.into());
    let start = Instant::now();
    publish(&mut cache, vec![first.clone(), other.clone()], start);
    first.head_age_seconds += 1;
    other.uncommitted.insertions += 1;
    assert_eq!(
        publish(
            &mut cache,
            vec![first, other],
            start + Duration::from_secs(1)
        ),
        vec![CacheEffect::BoardChanged]
    );
}

#[test]
fn upserts_sort_dated_rows_first_by_commit_then_path_across_mixed_samples() {
    let (_dir, row) = checkout();
    let mut cache = DiffCache::default();
    cache.register_project(PROJECT.into());
    publish(&mut cache, vec![], Instant::now());
    for (path, stamp, age) in [
        ("unknown", None, 0),
        ("old", Some("2026-01-01T00:00:00Z"), 10),
        ("b", Some("2026-01-02T00:00:00Z"), 1),
        ("a", Some("2026-01-02T00:00:00Z"), 50),
    ] {
        let mut next = row.clone();
        next.path = path.into();
        next.head_committed_at = stamp.map(String::from);
        next.head_age_seconds = age;
        cache.note_worktree_appeared(PROJECT, next);
    }
    let paths: Vec<_> = cache
        .external_scan(PROJECT)
        .worktrees
        .iter()
        .map(|row| row.path.to_str().unwrap())
        .collect();
    assert_eq!(paths, ["a", "b", "old", "unknown"]);
}

#[test]
fn recovery_with_only_a_new_age_refreshes_the_sample_and_clears_the_retry_clock() {
    let (_dir, mut row) = checkout();
    let mut cache = DiffCache::default();
    cache.register_project(PROJECT.into());
    let start = Instant::now();
    let fail = |cache: &mut DiffCache, tick| {
        let entry = DiffCacheEntry::ExternalScanUnreadable {
            project_id: PROJECT.into(),
        };
        cache.store_entry_for_adapter(entry, start + Duration::from_secs(tick))
    };
    publish(&mut cache, vec![row.clone()], start);
    assert_eq!(fail(&mut cache, 1), vec![CacheEffect::BoardChanged]);
    assert!(fail(&mut cache, 2).is_empty());
    row.head_age_seconds += 3;
    let recovery = start + Duration::from_secs(3);
    assert!(publish(&mut cache, vec![row.clone()], recovery).is_empty());
    let scan = cache.external_scan_cache(PROJECT).unwrap();
    assert_eq!(scan.worktrees, [row]);
    assert_eq!((scan.scanned_at, scan.changed_at), (recovery, start));
    assert_eq!(fail(&mut cache, 4), vec![CacheEffect::BoardChanged]);
}
