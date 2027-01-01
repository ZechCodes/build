use super::drives::DriveMonitor;
use super::mounts::{DeviceNames, MountTable};
use super::proc::{parse_cpu, parse_memory, MemoryUse};
use super::*;
use std::collections::{HashMap, HashSet};
use std::io;
use std::sync::Condvar;

const STAT: &str = include_str!("../../tests/fixtures/device_metrics/stat");
const MEMINFO: &str = include_str!("../../tests/fixtures/device_metrics/meminfo");
const MOUNTINFO: &str = include_str!("../../tests/fixtures/device_metrics/mountinfo");
const SHARED_UUID: &str = "cadaee24-0000-4000-8000-000000000001";
const PROJECTS_UUID: &str = "788f11ee-0000-4000-8000-000000000002";

fn names() -> DeviceNames {
    DeviceNames::new(
        [
            ("/dev/mapper/root", SHARED_UUID),
            ("/dev/mapper/vg-projects", PROJECTS_UUID),
        ],
        [("/dev/mapper/vg-projects", "Fast\\x20disk")],
    )
}

#[test]
fn cpu_is_the_busy_share_between_two_samples() {
    // user 100 nice 0 system 50 idle 800 iowait 50, then +20 busy, +60 idle, +20 iowait.
    let first = parse_cpu("cpu  100 0 50 800 50 0 0 0 0 0\n").unwrap();
    let second = parse_cpu("cpu  110 0 60 860 70 0 0 0 0 0\n").unwrap();
    assert_eq!(second.busy_percent_since(&first), Some(20.0));
}

#[test]
fn cpu_does_not_count_guest_time_twice() {
    // The kernel already includes guest time in user time.
    let first = parse_cpu("cpu  0 0 0 0 0 0 0 0 0 0\n").unwrap();
    let second = parse_cpu("cpu  50 0 0 50 0 0 0 0 50 0\n").unwrap();
    assert_eq!(second.busy_percent_since(&first), Some(50.0));
}

#[test]
fn cpu_has_no_value_across_a_counter_reset_or_without_elapsed_time() {
    let before = parse_cpu("cpu  1000 0 500 8000 50 0 0 0 0 0\n").unwrap();
    let after = parse_cpu("cpu  10 0 5 80 0 0 0 0 0 0\n").unwrap();
    assert_eq!(after.busy_percent_since(&before), None);
    assert_eq!(before.busy_percent_since(&before), None);
}

#[test]
fn cpu_tolerates_io_wait_running_backwards() {
    // The kernel documents iowait as able to decrease.
    let before = parse_cpu("cpu  100 0 0 100 50 0 0 0 0 0\n").unwrap();
    let after = parse_cpu("cpu  150 0 0 150 40 0 0 0 0 0\n").unwrap();
    assert_eq!(after.busy_percent_since(&before), Some(50.0));
}

#[test]
fn real_kernel_files_parse_and_malformed_ones_do_not() {
    assert!(parse_cpu(STAT).is_some());
    assert_eq!(
        parse_memory(MEMINFO),
        Some(MemoryUse {
            used: (65_536_000 - 40_960_000) * 1024,
            total: 65_536_000 * 1024
        })
    );
    for text in [
        "",
        "cpu0 1 2 3 4 5\n",
        "cpu  1 2\n",
        "cpu  a b c d e f g h\n",
    ] {
        assert!(parse_cpu(text).is_none(), "{text:?}");
    }
    for text in [
        "",
        "MemTotal: 10 kB\n",
        "MemTotal: x kB\nMemAvailable: 1 kB\n",
    ] {
        assert!(parse_memory(text).is_none(), "{text:?}");
    }
}

fn drive_id(table: &MountTable, path: &str) -> String {
    table.holding(Path::new(path)).unwrap().drive.id()
}

#[test]
fn btrfs_subvolumes_are_one_drive_and_other_filesystems_stay_apart() {
    let table = MountTable::parse(MOUNTINFO, &names());
    assert_eq!(drive_id(&table, "/srv"), drive_id(&table, "/home/dev"));
    assert_ne!(
        drive_id(&table, "/srv"),
        drive_id(&table, "/home/dev/Projects/app")
    );
}

#[test]
fn a_mount_without_a_uuid_is_known_by_its_source_without_the_subvolume() {
    let table = MountTable::parse(
        "1 0 0:40 /a /one rw - btrfs /dev/sdz[/a] rw\n\
         2 0 0:41 /b /two rw - btrfs /dev/sdz[/b] rw\n\
         3 0 0:42 / /three rw - ext4 /dev/sdy rw\n",
        &DeviceNames::default(),
    );
    assert_eq!(drive_id(&table, "/one"), drive_id(&table, "/two"));
    assert_ne!(drive_id(&table, "/one"), drive_id(&table, "/three"));
}

#[test]
fn memory_filesystems_sharing_a_placeholder_source_stay_apart() {
    let table = MountTable::parse(
        "1 0 0:40 / /one rw - tmpfs tmpfs rw\n2 0 0:41 / /two rw - tmpfs tmpfs rw\n",
        &DeviceNames::default(),
    );
    assert_ne!(drive_id(&table, "/one"), drive_id(&table, "/two"));
}

#[test]
fn a_path_belongs_to_the_deepest_and_latest_mount_that_holds_it() {
    let table = MountTable::parse(
        "1 0 8:1 / / rw shared:1 - ext4 /dev/a rw\n\
         2 1 8:2 / /my\\040data rw - ext4 /dev/b rw\n\
         3 1 8:3 / /my\\040data rw shared:2 master:1 - ext4 /dev/c rw\n",
        &DeviceNames::default(),
    );
    assert_eq!(table.holding(Path::new("/my data/app")).unwrap().id, 3);
    assert_eq!(table.holding(Path::new("/my database")).unwrap().id, 1);
}

#[test]
fn the_latest_mount_is_told_by_order_because_the_kernel_reuses_ids() {
    let table = MountTable::parse(
        "9 1 8:2 / /data rw - ext4 /dev/b rw\n4 1 8:3 / /data rw - ext4 /dev/c rw\n",
        &DeviceNames::default(),
    );
    assert_eq!(table.holding(Path::new("/data/app")).unwrap().id, 4);
}

#[test]
fn a_mount_over_a_parent_directory_hides_the_mounts_below_it() {
    let table = MountTable::parse(
        "1 0 8:1 / / rw - ext4 /dev/a rw\n\
         2 1 8:2 / /data/sub rw - ext4 /dev/b rw\n\
         3 1 8:3 / /data rw - ext4 /dev/c rw\n\
         4 3 8:4 / /data/new rw - ext4 /dev/d rw\n",
        &DeviceNames::default(),
    );
    assert_eq!(table.holding(Path::new("/data/sub/app")).unwrap().id, 3);
    assert_eq!(table.holding(Path::new("/data/new/app")).unwrap().id, 4);
}

#[test]
fn an_automount_trigger_is_no_drive_until_one_is_mounted_on_it() {
    let trigger = "1 0 8:1 / / rw - ext4 /dev/a rw\n2 1 0:50 / /auto rw - autofs systemd-1 rw\n";
    let holding = |mountinfo: &str| {
        let table = MountTable::parse(mountinfo, &DeviceNames::default());
        table.holding(Path::new("/auto/app")).map(|mount| mount.id)
    };
    assert_eq!(holding(trigger), None);
    let mounted = format!("{trigger}3 2 8:2 / /auto rw - ext4 /dev/b rw\n");
    assert_eq!(holding(&mounted), Some(3));
}

#[test]
fn labels_are_cleaned_and_never_look_like_paths() {
    let label = |raw: &str| {
        let names = DeviceNames::new([], [("/dev/a", raw)]);
        let table = MountTable::parse("1 0 8:1 / /x rw - ext4 /dev/a rw\n", &names);
        table.holding(Path::new("/x")).unwrap().label.clone()
    };
    assert_eq!(label("Fast\\x20disk").as_deref(), Some("Fast disk"));
    assert_eq!(label("a\\x07b\\xe2\\x80\\xaec").as_deref(), Some("abc"));
    assert_eq!(label("home\\x2fsecret"), None);
    assert_eq!(label("\\x20"), None);
    assert_eq!(label(&"x".repeat(200)).unwrap().len(), 64);
}

/// A machine whose drives can hang, fail and disappear.
#[derive(Default)]
struct Fake {
    state: Mutex<FakeState>,
    changed: Condvar,
}

#[derive(Default)]
struct FakeState {
    cpu: Vec<Option<&'static str>>,
    celsius: Option<f64>,
    processor_reads: usize,
    mountinfo: String,
    missing: HashSet<PathBuf>,
    unreadable: HashSet<PathBuf>,
    links: HashMap<PathBuf, PathBuf>,
    hung: HashSet<PathBuf>,
    failing: HashSet<PathBuf>,
    used: u64,
    /// What a mount point answers when it differs from `used`.
    used_at: HashMap<PathBuf, u64>,
    probes: Vec<PathBuf>,
    blocked: usize,
    most_blocked: usize,
}

impl Fake {
    fn new(mountinfo: &str) -> Arc<Self> {
        let fake = Self::default();
        fake.state.lock().unwrap().mountinfo = mountinfo.into();
        Arc::new(fake)
    }
    fn set(&self, change: impl FnOnce(&mut FakeState)) {
        change(&mut self.state.lock().unwrap());
        self.changed.notify_all();
    }
    fn probes(&self, path: &str) -> usize {
        let state = self.state.lock().unwrap();
        state
            .probes
            .iter()
            .filter(|seen| *seen == Path::new(path))
            .count()
    }
    fn wait_while_hung(&self, path: &Path) -> std::sync::MutexGuard<'_, FakeState> {
        let mut state = self.state.lock().unwrap();
        state.blocked += 1;
        state.most_blocked = state.most_blocked.max(state.blocked);
        let mut state = self
            .changed
            .wait_while(state, |state| {
                state.hung.iter().any(|hung| path.starts_with(hung))
            })
            .unwrap();
        state.blocked -= 1;
        state
    }
}

impl Machine for Fake {
    fn cpu(&self) -> Option<proc::CpuTimes> {
        let mut state = self.state.lock().unwrap();
        if state.cpu.is_empty() {
            return None;
        }
        state.cpu.remove(0).and_then(parse_cpu)
    }
    fn memory(&self) -> Option<MemoryUse> {
        parse_memory(MEMINFO)
    }
    fn temperature(&self, _now: Instant) -> Option<Temperature> {
        let mut state = self.state.lock().unwrap();
        state.processor_reads += 1;
        state.celsius.map(|celsius| Temperature {
            celsius,
            limit_celsius: None,
        })
    }
    fn clock_speed(&self) -> Option<ClockSpeed> {
        self.state.lock().unwrap().celsius.map(|_| ClockSpeed {
            fastest_mhz: 4000.0,
            average_mhz: 2750.0,
        })
    }
    fn mounts(&self) -> Option<MountTable> {
        Some(MountTable::parse(
            &self.state.lock().unwrap().mountinfo,
            &names(),
        ))
    }
    fn canonicalize(&self, path: &Path) -> io::Result<PathBuf> {
        let state = self.wait_while_hung(path);
        if state.missing.contains(path) {
            return Err(io::ErrorKind::NotFound.into());
        }
        if state.unreadable.contains(path) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(state
            .links
            .get(path)
            .cloned()
            .unwrap_or_else(|| path.into()))
    }
    fn space(&self, mount_point: &Path) -> io::Result<Space> {
        self.set(|state| state.probes.push(mount_point.into()));
        let state = self.wait_while_hung(mount_point);
        if state.failing.contains(mount_point) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(Space {
            used: *state.used_at.get(mount_point).unwrap_or(&state.used),
            available: 40,
            total: 100,
        })
    }
}

fn root(path: &str, holds: Holds) -> StorageRoot {
    StorageRoot {
        path: path.into(),
        holds,
        may_be_absent: false,
    }
}

fn roots() -> Vec<StorageRoot> {
    vec![
        root("/srv/build", Holds::BuildData),
        root("/home/dev/src", Holds::Projects),
        root("/home/dev/Projects/app", Holds::Projects),
    ]
}

const WORKER_TIMEOUT: Duration = Duration::from_secs(5);
const HUNG_WAIT: Duration = Duration::from_millis(60);

fn monitor(fake: &Arc<Fake>) -> DriveMonitor {
    DriveMonitor::with_waits(fake.clone(), WORKER_TIMEOUT, WORKER_TIMEOUT)
}

fn monitor_with_hang(fake: &Arc<Fake>) -> DriveMonitor {
    // A hung mount can block both path resolution and the drive probe.
    DriveMonitor::with_waits(fake.clone(), HUNG_WAIT, HUNG_WAIT)
}

/// Read the same refresh until its healthy workers publish their results.
fn wait_for_readings(
    monitor: &DriveMonitor,
    roots: &[StorageRoot],
    now: Instant,
    ready: impl Fn(&DiskReadings) -> bool,
) -> DiskReadings {
    let deadline = Instant::now() + WORKER_TIMEOUT;
    loop {
        let readings = monitor.read(roots, now);
        if ready(&readings) {
            return readings;
        }
        assert!(Instant::now() < deadline, "{readings:?}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn drive<'a>(readings: &'a DiskReadings, label: &str) -> &'a DriveReading {
    let found = readings.drives.iter().find(|drive| drive.label == label);
    found.unwrap_or_else(|| panic!("no {label} in {readings:?}"))
}

fn later(steps: u32) -> Instant {
    Instant::now() + REUSE_FOR * steps
}

#[test]
fn two_mounts_of_one_drive_are_listed_and_read_once() {
    let fake = Fake::new(MOUNTINFO);
    let readings = monitor(&fake).read(&roots(), Instant::now());
    let labels: Vec<_> = readings
        .drives
        .iter()
        .map(|drive| drive.label.as_str())
        .collect();
    assert_eq!(labels, ["Fast disk", "System drive"]);
    assert!(readings
        .drives
        .iter()
        .all(|drive| drive.status == DriveStatus::Ok));
    assert!(!readings.partial);
    assert_eq!(fake.state.lock().unwrap().probes.len(), 2);
}

#[test]
fn nothing_sent_names_a_path_device_or_uuid() {
    let fake = Fake::new(MOUNTINFO);
    let sent = serde_json::to_string(&monitor(&fake).read(&roots(), Instant::now())).unwrap();
    for secret in [
        "/",
        "mapper",
        "home",
        "Projects/",
        SHARED_UUID,
        PROJECTS_UUID,
    ] {
        assert!(!sent.contains(secret), "{secret} in {sent}");
    }
}

#[test]
fn a_recent_reading_is_reused_and_an_old_one_is_not() {
    let fake = Fake::new(MOUNTINFO);
    let monitor = monitor(&fake);
    let now = Instant::now();
    monitor.read(&roots(), now);
    monitor.read(&roots(), now + REUSE_FOR / 2);
    assert_eq!(fake.probes("/home/dev/Projects"), 1);
    monitor.read(&roots(), now + REUSE_FOR);
    assert_eq!(fake.probes("/home/dev/Projects"), 2);
}

#[test]
fn a_hung_drive_keeps_its_last_size_and_holds_one_thread_and_no_one_else() {
    let fake = Fake::new(MOUNTINFO);
    let monitor = monitor_with_hang(&fake);
    let roots = roots();
    fake.set(|state| state.used = 10);
    wait_for_readings(&monitor, &roots, Instant::now(), |readings| {
        drive(readings, "Fast disk").status == DriveStatus::Ok
            && drive(readings, "System drive").status == DriveStatus::Ok
    });
    fake.set(|state| {
        state.used = 20;
        state.hung.insert("/home/dev/Projects".into());
    });
    for step in 1..4 {
        let readings = wait_for_readings(&monitor, &roots, later(step), |readings| {
            drive(readings, "System drive").status == DriveStatus::Ok
        });
        assert_eq!(drive(&readings, "Fast disk").status, DriveStatus::Slow);
        assert_eq!(drive(&readings, "Fast disk").used_bytes, Some(10));
        assert_eq!(drive(&readings, "System drive").used_bytes, Some(20));
    }
    assert_eq!(
        fake.probes("/home/dev/Projects"),
        2,
        "one probe before, one stuck"
    );

    // Once it answers, the next read is ordinary again.
    fake.set(|state| state.hung.clear());
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut step = 4;
    loop {
        let readings = monitor.read(&roots, later(step));
        if drive(&readings, "Fast disk").status == DriveStatus::Ok {
            break assert_eq!(drive(&readings, "Fast disk").used_bytes, Some(20));
        }
        assert!(Instant::now() < deadline, "{readings:?}");
        step += 1;
    }
}

/// One thread may be stuck finding where the storage lives and one reading the
/// drive, however many requests come in.
#[test]
fn repeated_and_concurrent_requests_do_not_pile_up_on_a_hung_drive() {
    let fake = Fake::new(MOUNTINFO);
    let monitor = monitor_with_hang(&fake);
    fake.set(|state| {
        state.hung.insert("/".into());
    });
    std::thread::scope(|scope| {
        for client in 0..8 {
            let monitor = &monitor;
            scope.spawn(move || {
                for step in 0..5 {
                    monitor.read(&roots(), later(client * 5 + step));
                }
            });
        }
    });
    // Two drives, so one reader each, beside the one path resolver.
    let (state, _) = fake
        .changed
        .wait_timeout_while(fake.state.lock().unwrap(), WORKER_TIMEOUT, |state| {
            state.probes.len() < 2
        })
        .unwrap();
    assert!(state.most_blocked <= 3);
    assert_eq!(state.probes.len(), 2);
    assert_ne!(state.probes[0], state.probes[1]);
    drop(state);
    fake.set(|state| state.hung.clear());
}

#[test]
fn an_id_survives_a_restart_and_a_different_mount_point() {
    let id = |mountinfo: &str, path: &str| {
        let readings =
            monitor(&Fake::new(mountinfo)).read(&[root(path, Holds::Projects)], Instant::now());
        readings.drives[0].id.clone()
    };
    let moved = MOUNTINFO
        .replace("/home/dev/Projects", "/mnt/elsewhere")
        .replace("52 41 ", "52 23 ")
        .replace("253:1", "253:9");
    assert_eq!(
        id(MOUNTINFO, "/home/dev/Projects/app"),
        id(&moved, "/mnt/elsewhere/app")
    );
}

/// The replies the SPA tests its less common states against.
#[test]
fn the_state_fixtures_are_replies_this_bridge_can_send() {
    let fixture = |name: &str| -> DeviceMetrics {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../fixtures/api/device-metrics")
            .join(format!("{name}.json"));
        let sent: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let read: DeviceMetrics = serde_json::from_value(sent.clone()).unwrap();
        assert_eq!(serde_json::to_value(&read).unwrap(), sent, "{name}");
        read
    };
    let warming = fixture("warming-up");
    assert_eq!(warming.cpu.unavailable, Some(Unavailable::WarmingUp));
    let stale = fixture("stale");
    assert_eq!(stale.cpu.unavailable, Some(Unavailable::ReadFailed));
    assert!(stale.cpu.busy_percent.is_some() && stale.cpu.sampled_at.is_some());
    assert!(fixture("partial").disks.partial);
    let mut unsupported = DeviceMetricsService::unsupported().read(&[]);
    let expected = fixture("unsupported");
    unsupported.now = expected.now.clone();
    assert_eq!(unsupported, expected);
}

#[test]
fn a_drive_that_hangs_from_the_start_is_listed_without_sizes() {
    let fake = Fake::new(MOUNTINFO);
    fake.set(|state| {
        state.hung.insert("/home/dev/Projects".into());
    });
    let readings = wait_for_readings(
        &monitor_with_hang(&fake),
        &roots(),
        Instant::now(),
        |readings| drive(readings, "System drive").status == DriveStatus::Ok,
    );
    let hung = drive(&readings, "Fast disk");
    assert_eq!((hung.status, hung.used_bytes), (DriveStatus::Slow, None));
    fake.set(|state| state.hung.clear());
}

fn without_projects_mount() -> String {
    let kept = MOUNTINFO
        .lines()
        .filter(|line| !line.contains("vg-projects"));
    kept.map(|line| format!("{line}\n")).collect()
}

/// Its folder then falls under the system drive's path, whether or not an
/// empty mount point is left behind.
#[test]
fn an_unplugged_drive_stays_unavailable_and_is_never_the_system_drive() {
    for mount_point_left in [false, true] {
        let fake = Fake::new(MOUNTINFO);
        let monitor = monitor(&fake);
        fake.set(|state| state.used = 10);
        let roots = [
            root("/srv/build", Holds::BuildData),
            root("/home/dev/Projects", Holds::Projects),
        ];
        monitor.read(&roots, Instant::now());
        fake.set(|state| {
            state.mountinfo = without_projects_mount();
            if !mount_point_left {
                state.missing.insert("/home/dev/Projects".into());
            }
        });
        let readings = monitor.read(&roots, later(1));
        let gone = drive(&readings, "Fast disk");
        assert_eq!(
            (gone.status, gone.used_bytes),
            (DriveStatus::Unavailable, Some(10))
        );
        assert_eq!(readings.drives.len(), 2);

        fake.set(|state| {
            state.mountinfo = MOUNTINFO.into();
            state.missing.clear();
        });
        let readings = monitor.read(&roots, later(2));
        assert_eq!(drive(&readings, "Fast disk").status, DriveStatus::Ok);
    }
}

#[test]
fn storage_absent_since_the_start_makes_the_list_partial() {
    let fake = Fake::new(&without_projects_mount());
    fake.set(|state| {
        state.missing.insert("/home/dev/Projects/app".into());
    });
    let readings = monitor(&fake).read(&roots(), Instant::now());
    assert!(readings.partial);
    assert_eq!(readings.drives.len(), 1);

    let unused = StorageRoot {
        may_be_absent: true,
        ..roots().remove(2)
    };
    let readings = monitor(&fake).read(&[unused], Instant::now());
    assert!(
        !readings.partial,
        "a directory Build has not created is not a missing drive"
    );
}

#[test]
fn a_failed_read_keeps_the_last_size() {
    let fake = Fake::new(MOUNTINFO);
    let monitor = monitor(&fake);
    fake.set(|state| state.used = 10);
    let first = monitor.read(&roots(), Instant::now());
    fake.set(|state| {
        state.failing.insert("/home/dev/Projects".into());
    });
    let second = monitor.read(&roots(), later(1));
    let (before, after) = (drive(&first, "Fast disk"), drive(&second, "Fast disk"));
    assert_eq!(after.status, DriveStatus::Unavailable);
    assert_eq!(
        (after.used_bytes, &after.sampled_at),
        (Some(10), &before.sampled_at)
    );
}

#[test]
fn a_linked_project_counts_on_the_drive_it_really_lives_on() {
    let fake = Fake::new(MOUNTINFO);
    fake.set(|state| {
        state
            .links
            .insert("/srv/link".into(), "/home/dev/Projects/app".into());
    });
    let readings = monitor(&fake).read(&[root("/srv/link", Holds::Projects)], Instant::now());
    assert_eq!(readings.drives.len(), 1);
    assert_eq!(readings.drives[0].label, "Fast disk");
}

const TWO_MOUNTS_OF_A: &str = "1 0 8:9 / / rw - ext4 /dev/system rw\n\
     2 1 8:1 / /data rw - ext4 /dev/a rw\n\
     3 1 8:1 / /other rw - ext4 /dev/a rw\n";
const B_OVER_DATA: &str = "4 2 8:2 / /data rw - ext4 /dev/b rw\n";

#[test]
fn a_drive_covered_at_one_mount_point_is_read_at_another() {
    let fake = Fake::new(&format!("{TWO_MOUNTS_OF_A}{B_OVER_DATA}"));
    fake.set(|state| state.used_at = [("/other".into(), 10), ("/data".into(), 70)].into());
    let a = monitor(&fake).read(&[root("/other/app", Holds::Projects)], Instant::now());
    assert_eq!(a.drives.len(), 1);
    assert_eq!(a.drives[0].used_bytes, Some(10));
    let b = monitor(&fake).read(&[root("/data/app", Holds::Projects)], Instant::now());
    assert_eq!(b.drives[0].used_bytes, Some(70));
    assert_ne!(a.drives[0].id, b.drives[0].id);
}

#[test]
fn a_drive_covered_during_its_read_does_not_take_the_other_drives_size() {
    let fake = Fake::new(TWO_MOUNTS_OF_A);
    let monitor = monitor_with_hang(&fake);
    let roots = [root("/other/app", Holds::Projects)];
    fake.set(|state| {
        state.used_at = [("/other".into(), 10), ("/data".into(), 10)].into();
    });
    let before = wait_for_readings(&monitor, &roots, Instant::now(), |readings| {
        readings.drives[0].status == DriveStatus::Ok
    });
    assert_eq!(before.drives[0].used_bytes, Some(10));

    fake.set(|state| {
        state.hung.insert("/data".into());
    });
    let during = monitor.read(&roots, later(1));
    assert_eq!(during.drives[0].status, DriveStatus::Slow);
    fake.set(|state| {
        state.mountinfo.push_str(B_OVER_DATA);
        state.used_at = [("/other".into(), 20), ("/data".into(), 70)].into();
        state.hung.clear();
    });

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut step = 2;
    loop {
        let after = monitor.read(&roots, later(step));
        let drive = &after.drives[0];
        assert_eq!(drive.id, before.drives[0].id);
        assert_ne!(drive.used_bytes, Some(70), "that is the covering drive");
        if drive.status == DriveStatus::Ok {
            break assert_eq!(drive.used_bytes, Some(20));
        }
        assert!(Instant::now() < deadline, "{after:?}");
        step += 1;
    }
}

/// The link sits on the system drive, so its own path would name that one.
#[test]
fn an_unresolved_link_makes_the_list_partial_until_it_resolves() {
    let fake = Fake::new(MOUNTINFO);
    let monitor = DriveMonitor::with_waits(fake.clone(), HUNG_WAIT, WORKER_TIMEOUT);
    let roots = [
        root("/srv/build", Holds::BuildData),
        root("/srv/link", Holds::Projects),
    ];
    fake.set(|state| {
        let target = "/home/dev/Projects/app".into();
        state.links.insert("/srv/link".into(), target);
        state.hung.insert("/srv/link".into());
    });
    for step in 0..3 {
        let stalled = monitor.read(&roots, later(step));
        assert!(stalled.partial, "{stalled:?}");
        assert_eq!(stalled.drives.len(), 1);
    }
    // The one path resolver, beside the system drive's reader passing through.
    assert!(fake.state.lock().unwrap().most_blocked <= 2);

    fake.set(|state| state.hung.clear());
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut step = 3;
    while monitor.read(&roots, later(step)).partial {
        assert!(Instant::now() < deadline);
        step += 1;
    }
    let resolved = monitor.read(&roots, later(step + 1));
    assert_eq!(drive(&resolved, "Fast disk").status, DriveStatus::Ok);

    // A later stall forgets nothing, so nothing is missing from the list.
    fake.set(|state| {
        state.hung.insert("/srv/link".into());
    });
    let stalled = monitor.read(&roots, later(step + 2));
    assert!(!stalled.partial);
    assert_eq!(drive(&stalled, "Fast disk").status, DriveStatus::Ok);
    fake.set(|state| state.hung.clear());
}

#[test]
fn a_path_that_cannot_be_resolved_makes_the_list_partial() {
    let fake = Fake::new(MOUNTINFO);
    fake.set(|state| {
        state.unreadable.insert("/srv/link".into());
    });
    let optional = StorageRoot {
        may_be_absent: true,
        ..root("/srv/link", Holds::BuildData)
    };
    for unresolved in [root("/srv/link", Holds::Projects), optional] {
        let readings = monitor(&fake).read(&[unresolved], Instant::now());
        assert!(readings.partial, "{readings:?}");
    }
}

#[test]
fn unlabelled_drives_are_named_for_what_they_hold_and_numbered() {
    let fake = Fake::new(
        "1 0 8:1 / /a rw - ext4 /dev/a rw\n2 0 8:2 / /b rw - ext4 /dev/b rw\n3 0 8:3 / /c rw - ext4 /dev/c rw\n",
    );
    let roots = [
        root("/a", Holds::Projects),
        root("/b", Holds::Projects),
        root("/c", Holds::BuildData),
    ];
    let readings = monitor(&fake).read(&roots, Instant::now());
    let labels: Vec<_> = readings
        .drives
        .iter()
        .map(|drive| drive.label.as_str())
        .collect();
    assert_eq!(
        labels,
        ["Build data drive", "Projects drive", "Projects drive 2"]
    );
}

fn service(fake: &Arc<Fake>) -> DeviceMetricsService {
    let mut service = DeviceMetricsService::on(fake.clone());
    service.supported.as_mut().unwrap().drives = monitor(fake);
    service
}

#[test]
fn cpu_warms_up_then_reads_then_keeps_its_value_through_a_reset() {
    let fake = Fake::new(MOUNTINFO);
    fake.set(|state| {
        state.cpu = vec![
            Some("cpu  100 0 0 900 0 0 0 0 0 0"),
            Some("cpu  150 0 0 950 0 0 0 0 0 0"),
            Some("cpu  1 0 0 9 0 0 0 0 0 0"),
            None,
            Some("cpu  2 0 0 12 0 0 0 0 0 0"),
        ];
    });
    let service = service(&fake);
    let cpu = |step| service.read_at(&[], later(step)).cpu;
    let warming = cpu(0);
    assert_eq!(
        (
            warming.busy_percent,
            warming.sampled_at,
            warming.unavailable
        ),
        (None, None, Some(Unavailable::WarmingUp))
    );
    let read = cpu(1);
    assert_eq!((read.busy_percent, read.unavailable), (Some(50.0), None));
    let reset = cpu(2);
    assert_eq!(
        (reset.busy_percent, reset.unavailable),
        (Some(50.0), Some(Unavailable::WarmingUp))
    );
    assert_eq!(reset.sampled_at, read.sampled_at);
    let failed = cpu(3);
    assert_eq!(
        (failed.busy_percent, failed.unavailable),
        (Some(50.0), Some(Unavailable::ReadFailed))
    );
    assert_eq!(cpu(4).busy_percent, Some(25.0));
}

#[test]
fn a_hung_drive_does_not_hold_back_cpu_or_memory() {
    let fake = Fake::new(MOUNTINFO);
    fake.set(|state| {
        state.hung.insert("/".into());
        state.cpu = vec![
            Some("cpu  100 0 0 900 0 0 0 0 0 0"),
            Some("cpu  150 0 0 950 0 0 0 0 0 0"),
        ];
    });
    let service = DeviceMetricsService::on(fake.clone());
    let started = Instant::now();
    service.read_at(&roots(), later(0));
    let read = service.read_at(&roots(), later(1));
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(read.cpu.busy_percent, Some(50.0));
    assert!(read.memory.used_bytes.is_some());
    assert!(read
        .disks
        .drives
        .iter()
        .all(|drive| drive.status == DriveStatus::Slow));
    fake.set(|state| state.hung.clear());
}

#[test]
fn an_unsupported_machine_says_so_and_reports_no_zeroes() {
    let read = DeviceMetricsService::unsupported().read(&roots());
    let why = Some(Unavailable::Unsupported);
    assert_eq!((read.cpu.busy_percent, read.cpu.unavailable), (None, why));
    assert_eq!(
        (read.memory.used_bytes, read.memory.unavailable),
        (None, why)
    );
    assert_eq!((read.disks.drives.len(), read.disks.unavailable), (0, why));
}

#[cfg(target_os = "linux")]
#[test]
fn this_machine_answers_for_a_real_directory() {
    let directory = tempfile::tempdir().unwrap();
    let root = StorageRoot {
        path: directory.path().into(),
        holds: Holds::BuildData,
        may_be_absent: false,
    };
    let read = DeviceMetricsService::this_machine().read(&[root]);
    assert_eq!(read.cpu.unavailable, Some(Unavailable::WarmingUp));
    assert!(read.memory.total_bytes.unwrap() > read.memory.used_bytes.unwrap());
    assert_eq!(read.disks.drives.len(), 1, "{read:?}");
    assert!(read.disks.drives[0].total_bytes.unwrap() > 0);
}

#[test]
fn background_drive_samples_follow_new_roots_and_share_history_with_live_reads() {
    let directory = tempfile::tempdir().unwrap();
    let fake = Fake::new(MOUNTINFO);
    let service = service(&fake).with_history_in(directory.path());
    let start = Instant::now();
    let system = [root("/srv/build", Holds::BuildData)];
    let projects = [root("/home/dev/Projects/app", Holds::Projects)];

    service.sample_drives_at(&system, start);
    let history = service.history(HistoryRange::Hour);
    assert_eq!(history.series.len(), 1);
    assert_eq!(history.series[0].label, "System drive");
    assert_eq!(history.series[0].points[0].samples, 1);

    let live = service.read_at(&system, start + Duration::from_secs(1));
    let id = &history.series[0].id;
    assert_eq!(&live.disks.drives[0].id, id);
    assert_eq!(fake.probes("/"), 1);
    let history = service.history(HistoryRange::Hour);
    let drive = history
        .series
        .iter()
        .find(|series| &series.id == id)
        .unwrap();
    assert_eq!(drive.points[0].samples, 1);

    service.sample_drives_at(&projects, start + DRIVE_SAMPLE_INTERVAL);
    let history = service.history(HistoryRange::Hour);
    assert!(history.series.iter().any(|series| &series.id == id));
    assert!(history
        .series
        .iter()
        .any(|series| series.label == "Fast disk"));
}

#[test]
fn a_recent_live_sample_sets_the_background_deadline() {
    let fake = Fake::new(MOUNTINFO);
    let monitor = monitor(&fake);
    let start = Instant::now();
    let system = [root("/srv/build", Holds::BuildData)];

    monitor.read(&system, start);
    let (due, reading) = monitor.sample(&system, start + Duration::from_secs(3));
    assert_eq!(due, start + DRIVE_SAMPLE_INTERVAL);
    assert!(reading.is_none());
    assert_eq!(fake.probes("/"), 1);

    let (_, reading) = monitor.sample(&system, due);
    assert!(reading.is_some());
    assert_eq!(fake.probes("/"), 2);
}

#[test]
fn a_live_read_uses_the_snapshot_while_a_background_probe_is_hung() {
    let fake = Fake::new(MOUNTINFO);
    let monitor = monitor(&fake);
    let roots = [root("/linked/project", Holds::Projects)];
    fake.set(|state| {
        state
            .links
            .insert(roots[0].path.clone(), "/home/dev/Projects/app".into());
    });
    let start = Instant::now();
    assert_eq!(monitor.read(&roots, start).drives[0].used_bytes, Some(0));
    fake.set(|state| {
        state.hung.insert("/home/dev/Projects".into());
    });
    let now = start + DRIVE_SAMPLE_INTERVAL;
    std::thread::scope(|scope| {
        scope.spawn(|| monitor.sample(&roots, now));
        let (guard, _) = fake
            .changed
            .wait_timeout_while(fake.state.lock().unwrap(), WORKER_TIMEOUT, |state| {
                state.probes.len() < 2
            })
            .unwrap();
        let started = guard.probes.len() == 2;
        drop(guard);

        let (send, receive) = std::sync::mpsc::channel();
        let monitor = &monitor;
        let roots = &roots;
        scope.spawn(move || send.send(monitor.read(roots, now)).unwrap());
        let live = receive.recv_timeout(Duration::from_secs(1));
        fake.set(|state| state.hung.clear());

        assert!(started);
        let read = live.expect("a live read must return while the background probe is blocked");
        assert_eq!(read.drives[0].status, DriveStatus::Slow);
        assert_eq!(read.drives[0].used_bytes, Some(0));
        assert_eq!(fake.probes("/home/dev/Projects"), 2);
    });
}

#[test]
fn live_readings_survive_a_history_file_that_cannot_be_opened() {
    let directory = tempfile::tempdir().unwrap();
    let service = service(&Fake::new(MOUNTINFO)).with_history_in(&directory.path().join("missing"));
    service.sample();
    assert!(service.read(&roots()).memory.used_bytes.is_some());
    assert_eq!(
        service.history(HistoryRange::Hour).status,
        history::HistoryStatus::StorageFailed
    );
}

#[test]
fn an_unsupported_machine_has_no_history_and_makes_no_file() {
    let directory = tempfile::tempdir().unwrap();
    let service = DeviceMetricsService::unsupported().with_history_in(directory.path());
    service.sample();
    assert_eq!(
        service.history(HistoryRange::Day).status,
        history::HistoryStatus::Unsupported
    );
    assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 0);
}

#[test]
fn processor_readings_reuse_samples_and_retain_the_last_good_values() {
    let fake = Fake::new(MOUNTINFO);
    let metrics = DeviceMetricsService::on(fake.clone());
    let start = Instant::now();
    let missing = serde_json::to_value(metrics.read_at(&[], start)).unwrap();
    assert!(missing.get("cpu_temperature").is_none());
    assert!(missing.get("cpu_clock").is_none());

    fake.set(|state| state.celsius = Some(48.0));
    let good = metrics.read_at(&[], start + PROCESSOR_SAMPLE_INTERVAL);
    assert_eq!(good.cpu_temperature.as_ref().unwrap().celsius, 48.0);
    let clock = good.cpu_clock.as_ref().unwrap();
    assert_eq!((clock.fastest_mhz, clock.average_mhz), (4000.0, 2750.0));

    fake.set(|state| state.celsius = None);
    let reused = metrics.read_at(&[], start + Duration::from_secs(3));
    assert_eq!(reused.cpu_temperature, good.cpu_temperature);
    assert_eq!(reused.cpu_clock, good.cpu_clock);
    assert_eq!(fake.state.lock().unwrap().processor_reads, 2);

    let failed = metrics.read_at(&[], start + 2 * PROCESSOR_SAMPLE_INTERVAL);
    let last_temperature = failed.cpu_temperature.unwrap();
    let last_clock = failed.cpu_clock.unwrap();
    assert_eq!(last_temperature.celsius, 48.0);
    assert_eq!(
        last_temperature.sampled_at,
        good.cpu_temperature.unwrap().sampled_at
    );
    assert_eq!(last_temperature.unavailable, Some(Unavailable::ReadFailed));
    assert_eq!(last_clock.average_mhz, 2750.0);
    assert_eq!(last_clock.sampled_at, clock.sampled_at);
    assert_eq!(last_clock.unavailable, Some(Unavailable::ReadFailed));
}
