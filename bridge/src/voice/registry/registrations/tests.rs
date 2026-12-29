use super::*;
use serde_json::Value;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{symlink, OpenOptionsExt, PermissionsExt};
use tempfile::{tempdir, TempDir};

fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../fixtures/api/voice/registrations.json"
    ))
    .unwrap()
}

fn directory() -> (TempDir, PathBuf) {
    let root = tempdir().unwrap();
    let directory = root.path().join("voice.d");
    fs::create_dir(&directory).unwrap();
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
    (root, directory)
}

fn write(directory: &Path, name: &str, text: &str) -> PathBuf {
    let path = directory.join(name);
    OpenOptions::new()
        .mode(0o600)
        .create_new(true)
        .write(true)
        .open(&path)
        .unwrap()
        .write_all(text.as_bytes())
        .unwrap();
    path
}

#[test]
fn loads_both_fixture_services_and_ignores_temporary_files() {
    let (root, directory) = directory();
    let fixture = fixture();
    assert!(scan(root.path()).entries.is_empty());
    write(
        &directory,
        "desk.json",
        &fixture["valid"]["desk"].to_string(),
    );
    let lab = write(&directory, "lab.json", &fixture["valid"]["lab"].to_string());
    fs::set_permissions(lab, fs::Permissions::from_mode(0o400)).unwrap();
    write(&directory, ".desk.tmp", "not a registration");
    write(&directory, "desk.json.tmp", "not a registration");
    let snapshot = scan(root.path());
    assert!(!snapshot.registration_error);
    assert_eq!(
        snapshot
            .entries
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        ["desk", "lab"]
    );
    assert_eq!(
        snapshot.entries["desk"].model,
        snapshot.entries["lab"].model
    );
    fs::remove_dir_all(directory).unwrap();
    let snapshot = scan(root.path());
    assert!(!snapshot.registration_error);
    assert!(snapshot.entries.is_empty());
}

#[test]
fn hidden_json_is_an_invalid_id_not_a_temporary_file() {
    let (root, directory) = directory();
    let lab = fixture()["valid"]["lab"].to_string();
    write(&directory, ".bad.json", &lab);
    write(&directory, "lab.json", &lab);
    assert_only_lab(root.path(), "hidden JSON filename");
}

#[test]
fn fixture_name_and_schema_refusals_isolate_the_bad_file() {
    let fixture = fixture();
    let desk = fixture["valid"]["desk"].to_string();
    let lab = fixture["valid"]["lab"].to_string();
    for case in fixture["invalid"].as_array().unwrap() {
        if case.get("metadata").is_some() {
            continue;
        }
        let (root, directory) = directory();
        let name = case["filename"].as_str().unwrap_or("desk.json");
        let contents = case
            .get("file")
            .map(Value::to_string)
            .or_else(|| case["text"].as_str().map(str::to_owned));
        write(&directory, name, contents.as_deref().unwrap_or(&desk));
        write(&directory, "lab.json", &lab);
        assert_only_lab(root.path(), case["reason"].as_str().unwrap());
    }
}

#[test]
fn the_v1_examples_are_strict_voice_directory_registrations() {
    for registration in fixture()["valid_v1"].as_object().unwrap().values() {
        let text = registration.to_string();
        assert!(parse_registration(text.as_bytes()).is_ok());
        for bad in [
            text.replace("\"build\"", "\"Build\""),
            text.replace("\"version\":1", "\"version\":2"),
            text.replace(
                "\"adapter\":\"build\"",
                "\"adapter\":\"edgeinstant\",\"adapter\":\"build\"",
            ),
            text.replace("\"adapter\":\"build\",", ""),
        ] {
            assert_ne!(text, bad);
            assert!(parse_registration(bad.as_bytes()).is_err());
        }
    }
}

#[test]
fn refuses_positional_records_null_extra_endpoint_and_non_utf8() {
    for bytes in [
        br#"[1,"Desk","edgeinstant",18741]"#.as_slice(),
        br#"{"version":1,"name":"Desk","adapter":"edgeinstant","port":18741,"socket":null}"#,
        b"{\"version\":1,\"name\":\"\xff\",\"adapter\":\"edgeinstant\",\"port\":18741}",
    ] {
        assert!(parse_registration(bytes).is_err());
    }
}

fn assert_only_lab(root: &Path, reason: &str) {
    let snapshot = scan(root);
    assert!(snapshot.registration_error, "{reason}");
    assert_eq!(snapshot.entries.len(), 1, "{reason}");
    assert!(snapshot.entries.contains_key("lab"), "{reason}");
}

#[test]
fn fixture_files_with_unsafe_metadata_are_individually_refused() {
    let fixture = fixture();
    let desk_text = fixture["valid"]["desk"].to_string();
    for reason in [
        "file_too_large",
        "unsafe_mode",
        "unsafe_type",
        "linked_file",
    ] {
        let (root, directory) = directory();
        write(&directory, "lab.json", &fixture["valid"]["lab"].to_string());
        let desk = write(&directory, "desk.json", &desk_text);
        match reason {
            "file_too_large" => fs::write(&desk, format!("{desk_text:4097}")).unwrap(),
            "unsafe_mode" => fs::set_permissions(desk, fs::Permissions::from_mode(0o640)).unwrap(),
            "unsafe_type" => {
                fs::remove_file(&desk).unwrap();
                symlink("lab.json", desk).unwrap();
            }
            "linked_file" => fs::hard_link(desk, directory.join(".desk.link")).unwrap(),
            _ => unreachable!(),
        }
        assert_only_lab(root.path(), reason);
    }
}

#[test]
fn owner_checks_use_effective_uid() {
    let (_root, directory) = directory();
    let path = write(&directory, "desk.json", "{}");
    let file = fs::metadata(path).unwrap();
    let folder = fs::metadata(directory).unwrap();
    let owner = rustix::process::geteuid().as_raw();
    assert!(private_file(&file, owner));
    assert!(private_directory(&folder, owner));
    assert!(!private_file(&file, owner.wrapping_add(1)));
    assert!(!private_directory(&folder, owner.wrapping_add(1)));
}

#[test]
fn unsafe_directory_mode_and_symlink_refuse_the_whole_directory() {
    let (root, directory) = directory();
    write(
        &directory,
        "lab.json",
        &fixture()["valid"]["lab"].to_string(),
    );
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o755)).unwrap();
    assert_whole_directory_refused(root.path());
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
    let moved = root.path().join("moved");
    fs::rename(&directory, &moved).unwrap();
    symlink(moved, directory).unwrap();
    assert_whole_directory_refused(root.path());
}

#[test]
fn both_directory_limits_allow_the_exact_bound_and_refuse_the_next_entry() {
    let text = fixture()["valid"]["lab"].to_string();
    for (limit, suffix, expected_rows) in [(32, ".json", 32), (128, ".tmp", 1)] {
        let (root, directory) = directory();
        write(&directory, "lab.json", &text);
        for index in 1..limit {
            write(&directory, &format!("entry{index}{suffix}"), &text);
        }
        let snapshot = scan(root.path());
        assert!(!snapshot.registration_error);
        assert_eq!(snapshot.entries.len(), expected_rows);
        write(&directory, &format!("next{suffix}"), "not a registration");
        assert_whole_directory_refused(root.path());
    }
}

fn assert_whole_directory_refused(root: &Path) {
    let snapshot = scan(root);
    assert!(snapshot.registration_error);
    assert!(snapshot.entries.is_empty());
}
