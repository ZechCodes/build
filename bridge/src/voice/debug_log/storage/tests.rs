use super::*;
use crate::test_support::private_tempdir;
use std::fs::{self as disk, Permissions};
use std::os::unix::fs::{symlink, DirBuilderExt, MetadataExt, PermissionsExt};

use files::{Refused, FILE_LIMIT, NAMES};

const SAMPLE: &[u8] = b"{\"event\":\"tool\",\"text\":\"synthetic dictated words\"}\n";

fn append(state: &Path, sample: &[u8], limit: u64) -> Result<(), Refused> {
    files::append(state, sample, limit, || true)
}

#[test]
fn generated_records_rotate_into_exactly_three_private_files() {
    let state = private_tempdir();
    let limit = 96;
    let records: Vec<_> = (0..17)
        .map(|id| format!("{{\"i\":{id},\"text\":\"synthetic dictated words\"}}\n"))
        .collect();
    for record in &records {
        append(state.path(), record.as_bytes(), limit).unwrap();
    }
    let root = state.path().join(DIRECTORY);
    assert_eq!(disk::metadata(&root).unwrap().mode() & 0o7777, 0o700);
    assert_eq!(disk::read_dir(&root).unwrap().count(), 3);
    for (index, name) in NAMES.iter().enumerate() {
        let file = root.join(name);
        let metadata = disk::metadata(&file).unwrap();
        assert_eq!(metadata.mode() & 0o7777, 0o600);
        assert_eq!(metadata.nlink(), 1);
        assert!(metadata.len() <= limit);
        let text = disk::read_to_string(file).unwrap();
        let range = match index {
            0 => 16..17,
            1 => 14..16,
            _ => 12..14,
        };
        assert_eq!(text, records[range].concat());
    }
    assert_eq!(FILE_LIMIT, 20_000_000);
}

#[test]
fn rotated_snapshots_keep_only_safe_argument_fields() {
    use super::super::filter;
    use serde_json::json;

    let state = private_tempdir();
    let given = json!({
        "title":"Tune the garden timer",
        "body":"password=credentialmark",
        "screen":"screenwren",
        "prompt":"promptcrane",
        "result":{"content":"resultfinch"},
    });
    let args = filter::arguments("create_task", given.as_object().unwrap());
    for index in 0..24 {
        let record = json!({"call":index, "arguments":args});
        append(state.path(), format!("{record}\n").as_bytes(), 125).unwrap();
    }
    let root = state.path().join(DIRECTORY);
    let mut snapshot = String::new();
    for file in NAMES.iter().rev() {
        snapshot.push_str(&disk::read_to_string(root.join(file)).unwrap());
    }
    assert_eq!(snapshot.matches("Tune the garden timer").count(), 6);
    for marker in ["screenwren", "promptcrane", "resultfinch", "credentialmark"] {
        assert!(!snapshot.contains(marker));
    }
}

#[test]
fn refuses_links_in_each_directory_and_file_position() {
    let state = private_tempdir();
    let outside = private_tempdir();
    let logs = state.path().join(DIRECTORY);
    symlink(outside.path(), &logs).unwrap();
    assert!(append(state.path(), SAMPLE, FILE_LIMIT).is_err());
    assert_eq!(disk::read_dir(outside.path()).unwrap().count(), 0);
    disk::remove_file(&logs).unwrap();

    let parent_link = state.path().join("linked-parent");
    symlink(outside.path(), &parent_link).unwrap();
    let nested = outside.path().join("state");
    disk::DirBuilder::new().mode(0o700).create(&nested).unwrap();
    let refusal = append(&parent_link.join("state"), SAMPLE, FILE_LIMIT).unwrap_err();
    let Refused::System {
        directory: Some(directory),
        error,
    } = &refusal
    else {
        panic!("expected a system error for the symlink: {refusal:?}");
    };
    assert_eq!(directory, &parent_link);
    assert!(matches!(
        error.raw_os_error(),
        Some(libc::ENOTDIR | libc::ELOOP)
    ));
    assert_eq!(disk::read_dir(&nested).unwrap().count(), 0);

    append(state.path(), SAMPLE, FILE_LIMIT).unwrap();
    disk::remove_file(logs.join(NAMES[0])).unwrap();
    let sentinel = outside.path().join("untouched");
    disk::write(&sentinel, b"synthetic outside marker\n").unwrap();
    disk::set_permissions(&sentinel, Permissions::from_mode(0o600)).unwrap();
    for name in NAMES {
        let entry = logs.join(name);
        symlink(&sentinel, &entry).unwrap();
        assert!(append(state.path(), SAMPLE, FILE_LIMIT).is_err());
        assert!(entry.is_symlink());
        disk::remove_file(&entry).unwrap();
        disk::hard_link(&sentinel, &entry).unwrap();
        assert!(append(state.path(), SAMPLE, FILE_LIMIT).is_err());
        assert_eq!(disk::metadata(&entry).unwrap().nlink(), 2);
        disk::remove_file(&entry).unwrap();
    }
    assert_eq!(
        disk::read(&sentinel).unwrap(),
        b"synthetic outside marker\n"
    );
}

#[test]
fn disk_errors_refuse_unsafe_storage_and_never_append_to_a_torn_line() {
    let state = private_tempdir();
    let logs = state.path().join(DIRECTORY);
    disk::set_permissions(state.path(), Permissions::from_mode(0o770)).unwrap();
    let refusal = append(state.path(), SAMPLE, FILE_LIMIT)
        .unwrap_err()
        .to_string();
    assert!(refusal.contains(&*state.path().to_string_lossy()));
    assert!(refusal.contains("remove group and other write"));
    assert!(!logs.exists());
    disk::set_permissions(state.path(), Permissions::from_mode(0o700)).unwrap();

    disk::write(&logs, b"synthetic unexpected entry\n").unwrap();
    let refusal = append(state.path(), SAMPLE, FILE_LIMIT)
        .unwrap_err()
        .to_string();
    let system_error = std::io::Error::from_raw_os_error(libc::ENOTDIR);
    assert!(refusal.contains(&format!("{logs:?}")));
    assert!(refusal.contains(&system_error.to_string()));
    assert_eq!(disk::read(&logs).unwrap(), b"synthetic unexpected entry\n");
    disk::remove_file(&logs).unwrap();
    append(state.path(), SAMPLE, FILE_LIMIT).unwrap();

    let active = logs.join(NAMES[0]);
    disk::set_permissions(&active, Permissions::from_mode(0o644)).unwrap();
    assert!(append(state.path(), SAMPLE, FILE_LIMIT).is_err());
    assert_eq!(disk::read(&active).unwrap(), SAMPLE);
    disk::set_permissions(&active, Permissions::from_mode(0o600)).unwrap();
    disk::write(&active, b"{\"incomplete\":").unwrap();
    assert!(append(state.path(), SAMPLE, FILE_LIMIT).is_err());
    assert!(append(state.path(), SAMPLE, SAMPLE.len() as u64).is_err());
    assert_eq!(disk::read(&active).unwrap(), b"{\"incomplete\":");
    assert!(!logs.join(NAMES[1]).exists());
}

#[tokio::test]
async fn revocation_discards_queued_and_already_dequeued_records() {
    let state = private_tempdir();
    let queue = Arc::new(Queue::default());
    let session = SessionWriter::new(Some(queue.clone()), Box::new(|| true));
    let fence = session.lifetime.writing.lock().await;
    for id in 0..QUEUE_LIMIT {
        assert!(session.record(format!("{{\"discard\":{id}}}").into_bytes()));
    }
    assert!(!session.record(b"{\"overflow\":true}".to_vec()));
    let in_flight = queue.take().unwrap();
    let root = state.path().to_owned();
    let writer = std::thread::spawn(move || write_record(&root, in_flight));

    session.cancel();
    assert!(!session.record(b"{\"late\":true}".to_vec()));
    let next = SessionWriter::new(Some(queue.clone()), Box::new(|| true));
    assert!(next.record(SAMPLE[..SAMPLE.len() - 1].to_vec()));
    queue.close();
    let new_record = queue.take().unwrap();
    assert!(queue.take().is_none());
    drop(fence);
    session.revoke().await;
    writer.join().unwrap().unwrap();
    assert!(!state.path().join(DIRECTORY).exists());

    let root = state.path().to_owned();
    std::thread::spawn(move || write_record(&root, new_record))
        .join()
        .unwrap()
        .unwrap();
    assert_eq!(
        disk::read(state.path().join(DIRECTORY).join(NAMES[0])).unwrap(),
        SAMPLE
    );
}

#[test]
fn a_queued_record_loses_its_registration_authority_before_disk() {
    let state = private_tempdir();
    let queue = Arc::new(Queue::default());
    let current = Arc::new(AtomicBool::new(true));
    let held = current.clone();
    let session = SessionWriter::new(
        Some(queue.clone()),
        Box::new(move || held.load(Ordering::Acquire)),
    );
    assert!(session.record(b"{\"old_registration\":true}".to_vec()));
    let record = queue.take().unwrap();
    current.store(false, Ordering::Release);
    write_record(state.path(), record).unwrap();
    assert!(!state.path().join(DIRECTORY).exists());
}

#[test]
fn opted_out_writer_creates_nothing_and_accepted_records_reach_disk() {
    let state = private_tempdir();
    let writer = Writer::new(state.path());
    let root = state.path().join(DIRECTORY);
    assert!(!root.exists());
    let session = writer.session();
    assert!(!session.record(vec![b'a'; MAX_RECORD_BYTES]));
    assert!(!session.record(b"two\nlines".to_vec()));
    assert!(!root.exists());
    let active = root.join(NAMES[0]);
    let started = Instant::now();
    while !session.record(SAMPLE[..SAMPLE.len() - 1].to_vec()) {
        assert!(started.elapsed() < Duration::from_secs(3));
        std::thread::yield_now();
    }
    while disk::read(&active).ok().as_deref() != Some(SAMPLE) {
        assert!(started.elapsed() < Duration::from_secs(3));
        std::thread::sleep(Duration::from_millis(1));
    }
}
