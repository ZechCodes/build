//! The Rift CLI help probes are remembered per executable identity, so the
//! periodic projection stops forking four children per project per pass.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use super::*;
use crate::git_fixture::{init_repo, init_repo_named};
use crate::isolation::test_fixture::write_executable;

const COMPLETE_HELP: &str = "init create remove list gc --here --name --into --copy-all --no-hooks";
const PROBE_CACHE_CHILD: &str = "isolation::probe::cache_tests::probe_cache_child";
const CHILD_SCENARIO: &str = "BUILD_TEST_RIFT_SCENARIO";
const RELATIVE_PROJECTS: &str = "relative-projects";
const MIXED_SEARCH_PATH: &str = "mixed-search-path";
const CHILD_ABSOLUTE_BIN: &str = "BUILD_TEST_RIFT_ABSOLUTE_BIN";
const CHILD_COMPLETE: &str = "BUILD_TEST_RIFT_COMPLETE_PROJECT";
const CHILD_INCOMPLETE: &str = "BUILD_TEST_RIFT_INCOMPLETE_PROJECT";
const CHILD_ROOT: &str = "BUILD_TEST_RIFT_WORKTREES";

/// A fake Rift that appends one byte to `calls` per invocation, runs
/// `before_help`, then prints `help`.
fn counting_rift(path: &Path, calls: &Path, before_help: &str, help: &str) {
    write_executable(
        path,
        &format!(
            "#!/bin/sh\nprintf x >> '{}'\n{before_help}printf '%s\\n' '{help}'\n",
            calls.display()
        ),
    );
}

fn call_count(calls: &Path) -> usize {
    std::fs::read(calls).map_or(0, |bytes| bytes.len())
}

struct Fixture {
    _dir: tempfile::TempDir,
    project: PathBuf,
    root: PathBuf,
    rift: PathBuf,
    calls: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let (dir, project) = init_repo();
        let root = dir.path().join("worktrees");
        let rift = dir.path().join("rift");
        let calls = dir.path().join("calls");
        Self {
            _dir: dir,
            project,
            root,
            rift,
            calls,
        }
    }

    fn install(&self, before_help: &str) {
        counting_rift(&self.rift, &self.calls, before_help, COMPLETE_HELP);
    }

    fn availability(&self) -> Result<(), String> {
        rift_availability_with(self.rift.as_os_str(), &self.project, &self.root)
    }
}

#[test]
fn availability_probes_an_unchanged_executable_once() {
    let fixture = Fixture::new();
    fixture.install("");

    fixture.availability().unwrap();
    fixture.availability().unwrap();

    assert_eq!(call_count(&fixture.calls), 4);
}

#[test]
fn availability_probes_again_after_the_executable_is_replaced() {
    let fixture = Fixture::new();
    fixture.install("");
    fixture.availability().unwrap();

    std::fs::remove_file(&fixture.rift).unwrap();
    fixture.install(": replaced\n");
    fixture.availability().unwrap();

    assert_eq!(call_count(&fixture.calls), 8);
}

#[test]
fn availability_retries_a_failed_probe() {
    let fixture = Fixture::new();
    let broken = fixture.project.parent().unwrap().join("broken");
    std::fs::write(&broken, "").unwrap();
    fixture.install(&format!("[ -e '{}' ] && exit 1\n", broken.display()));

    let reason = fixture.availability().unwrap_err();
    assert!(reason.contains("cannot run"), "{reason}");
    std::fs::remove_file(&broken).unwrap();
    fixture.availability().unwrap();
    fixture.availability().unwrap();

    assert_eq!(call_count(&fixture.calls), 1 + 4);
}

#[test]
fn availability_finds_an_executable_installed_after_it_was_missing() {
    let fixture = Fixture::new();

    let reason = fixture.availability().unwrap_err();
    assert!(reason.contains("unavailable"), "{reason}");
    fixture.install("");
    fixture.availability().unwrap();

    assert_eq!(call_count(&fixture.calls), 4);
}

#[test]
fn availability_validates_paths_before_using_a_remembered_probe() {
    let fixture = Fixture::new();
    fixture.install("");
    fixture.availability().unwrap();

    let reason = rift_availability_with(
        fixture.rift.as_os_str(),
        &fixture.project,
        &fixture.project.join("worktrees"),
    )
    .unwrap_err();

    assert!(reason.contains("outside the project"), "{reason}");
}

#[test]
fn directory_availability_probes_an_unchanged_executable_once() {
    let fixture = Fixture::new();
    fixture.install("");

    for _ in 0..2 {
        rift_directory_availability_with(fixture.rift.as_os_str(), &fixture.project, &fixture.root)
            .unwrap();
    }

    assert_eq!(call_count(&fixture.calls), 4);
}

/// Each project resolves `PATH=bin` to its own `bin/rift`, so a relative
/// search path is never remembered across projects.
#[test]
fn availability_answers_each_project_on_a_relative_search_path() {
    let dir = tempfile::tempdir().unwrap();
    let complete = init_repo_named(dir.path(), "complete");
    let incomplete = init_repo_named(dir.path(), "incomplete");
    for (project, help) in [
        (&complete, COMPLETE_HELP),
        (&incomplete, "init create remove list gc"),
    ] {
        std::fs::create_dir(project.join("bin")).unwrap();
        counting_rift(
            &project.join("bin").join("rift"),
            &project.join("calls"),
            "",
            help,
        );
    }

    run_child(
        OsStr::new("bin"),
        &[
            (CHILD_SCENARIO, OsStr::new(RELATIVE_PROJECTS)),
            (CHILD_COMPLETE, complete.as_os_str()),
            (CHILD_INCOMPLETE, incomplete.as_os_str()),
            (CHILD_ROOT, dir.path().join("worktrees").as_os_str()),
        ],
    );
}

#[test]
fn availability_ignores_a_remembered_probe_on_a_relative_search_path() {
    availability_bypass_for(|bin| format!("{}:bin", bin.display()));
}

#[test]
fn availability_ignores_a_remembered_probe_on_an_empty_search_entry() {
    availability_bypass_for(|bin| format!("{}:", bin.display()));
}

/// One process alternates between `mixed` and the absolute `bin` alone: only
/// the absolute search path may use or fill the remembered probe.
fn availability_bypass_for(mixed: impl Fn(&Path) -> String) {
    let (dir, project) = init_repo();
    let bin = dir.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    counting_rift(
        &bin.join("rift"),
        &dir.path().join("calls"),
        "",
        COMPLETE_HELP,
    );
    let mixed = mixed(&bin);

    run_child(
        OsStr::new(&mixed),
        &[
            (CHILD_SCENARIO, OsStr::new(MIXED_SEARCH_PATH)),
            (CHILD_COMPLETE, project.as_os_str()),
            (CHILD_ROOT, dir.path().join("worktrees").as_os_str()),
            (CHILD_ABSOLUTE_BIN, bin.as_os_str()),
        ],
    );
}

fn run_child(search_path: &OsStr, envs: &[(&str, &OsStr)]) {
    let output = crate::core_dump::command(std::env::current_exe().unwrap())
        .args(["--exact", PROBE_CACHE_CHILD, "--nocapture"])
        .env("PATH", search_path)
        .envs(envs.iter().copied())
        .output()
        .unwrap();
    let report = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.status.success(), "{report}");
    assert!(report.contains("1 passed"), "{report}");
}

fn child_path(name: &str) -> PathBuf {
    PathBuf::from(std::env::var_os(name).unwrap())
}

#[test]
fn probe_cache_child() {
    let Some(scenario) = std::env::var_os(CHILD_SCENARIO) else {
        return;
    };
    let project = child_path(CHILD_COMPLETE);
    let root = child_path(CHILD_ROOT);
    if scenario == RELATIVE_PROJECTS {
        relative_projects_child(&project, &root);
    } else {
        mixed_search_path_child(&project, &root);
    }
}

fn relative_projects_child(complete: &Path, root: &Path) {
    let incomplete = child_path(CHILD_INCOMPLETE);

    rift_availability(complete, root).unwrap();
    let reason = rift_availability(&incomplete, root).unwrap_err();
    rift_availability(complete, root).unwrap();

    assert!(reason.contains("lacks required capabilities"), "{reason}");
    assert_eq!(call_count(&complete.join("calls")), 8);
}

fn mixed_search_path_child(project: &Path, root: &Path) {
    let mixed = std::env::var_os("PATH").unwrap();
    let absolute = std::env::var_os(CHILD_ABSOLUTE_BIN).unwrap();
    let calls = child_path(CHILD_ABSOLUTE_BIN)
        .parent()
        .unwrap()
        .join("calls");
    let mut counts = Vec::new();
    for search_path in [&mixed, &absolute, &mixed, &absolute] {
        std::env::set_var("PATH", search_path);
        rift_availability(project, root).unwrap();
        counts.push(call_count(&calls));
    }

    assert_eq!(counts, [4, 8, 12, 12]);
}
