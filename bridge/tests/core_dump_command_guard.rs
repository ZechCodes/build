//! Ordinary bridge spawns must install the core-policy restoration hook.
use std::fs;
use std::path::Path;

fn rust_sources(root: &Path, files: &mut Vec<std::path::PathBuf>) {
    for entry in fs::read_dir(root).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            rust_sources(&path, files);
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            files.push(path);
        }
    }
}

fn test_only_source(path: &Path) -> bool {
    path.components().any(|part| {
        let name = part.as_os_str().to_string_lossy();
        name == "tests"
            || name == "tests.rs"
            || name.ends_with("_tests.rs")
            || name == "test_fixture.rs"
    }) || path.starts_with("git_fixture")
        || path == Path::new("git_fixture.rs")
        || path == Path::new("harness/claude_compaction/children.rs")
}

fn raw_constructors(source: &str) -> usize {
    let compact: String = source
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect();
    compact.matches("Command::new(").count()
}

#[test]
fn bridge_commands_cannot_bypass_core_policy_restoration() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    rust_sources(&root, &mut files);
    let mut violations = Vec::new();
    for path in files {
        let relative = path.strip_prefix(&root).unwrap();
        if test_only_source(relative) {
            continue;
        }
        let count = raw_constructors(&fs::read_to_string(&path).unwrap());
        if relative == Path::new("core_dump.rs") {
            assert_eq!(count, 1, "only core_dump::command constructs a raw command");
        } else if count != 0 {
            violations.push(format!("{}: {count}", relative.display()));
        }
    }
    violations.sort();
    assert!(
        violations.is_empty(),
        "use core_dump::command, including Command::from for tokio: {violations:?}"
    );
}

#[test]
fn command_guard_detects_qualified_and_split_constructors() {
    assert_eq!(raw_constructors("std::process::Command::new(program)"), 1);
    assert_eq!(raw_constructors("Command \n :: new (program)"), 1);
    assert_eq!(raw_constructors("crate::core_dump::command(program)"), 0);
}
