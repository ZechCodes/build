use super::*;
use std::time::{Duration, Instant};

const MINUTE: i64 = 60;
const HOUR: i64 = 3600;
const DAY: i64 = 24 * HOUR;
/// Midday, so a day's bars line up around it.
const NOON: i64 = 1_790_000_000 - 1_790_000_000 % DAY + 12 * HOUR;

/// A bridge whose clocks the test turns.
struct Device {
    directory: tempfile::TempDir,
    history: MetricHistory,
    now: Moment,
}

impl Device {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let history = MetricHistory::at(directory.path().join(FILE_NAME));
        let now = Moment {
            steady: Instant::now(),
            wall: NOON,
        };
        Self {
            directory,
            history,
            now,
        }
    }

    fn path(&self) -> PathBuf {
        self.directory.path().join(FILE_NAME)
    }

    fn pass(&mut self, seconds: i64) {
        self.now.steady += Duration::from_secs(seconds as u64);
        self.now.wall += seconds;
    }

    /// Let time pass as a running bridge does, with no readings.
    fn run(&mut self, seconds: i64) {
        for _ in 0..seconds / MINUTE {
            self.pass(MINUTE);
            self.history.maintain(self.now);
        }
    }

    fn cpu(&self, busy: f64) {
        self.history
            .record_load(&cpu(busy, self.now.wall), &no_memory());
    }

    fn restart(&mut self) {
        self.history = MetricHistory::at(self.path());
    }

    fn read(&self, range: HistoryRange) -> MetricHistoryReply {
        self.history.read(range, self.now)
    }

    fn points(&self, range: HistoryRange) -> Vec<MetricPoint> {
        self.read(range)
            .series
            .into_iter()
            .next()
            .map(|series| series.points)
            .unwrap_or_default()
    }
}

fn cpu(busy: f64, at: i64) -> CpuReading {
    CpuReading {
        busy_percent: Some(busy),
        sampled_at: Some(clock::rfc3339(at)),
        unavailable: None,
    }
}

fn no_memory() -> MemoryReading {
    MemoryReading {
        used_bytes: None,
        total_bytes: None,
        sampled_at: None,
        unavailable: Some(crate::device_metrics::Unavailable::ReadFailed),
    }
}

fn drive(id: &str, label: &str, used: u64, at: i64) -> DriveReading {
    DriveReading {
        id: id.into(),
        label: label.into(),
        status: DriveStatus::Ok,
        used_bytes: Some(used),
        available_bytes: Some(1000 - used),
        total_bytes: Some(1000),
        sampled_at: Some(clock::rfc3339(at)),
    }
}

fn disks(drives: Vec<DriveReading>) -> DiskReadings {
    DiskReadings {
        drives,
        partial: false,
        unavailable: None,
    }
}

#[test]
fn a_bar_says_when_and_how_often_it_was_really_read() {
    let mut device = Device::new();
    device.pass(5);
    device.cpu(10.0);
    device.pass(15);
    device.cpu(40.0);
    let reply = device.read(HistoryRange::Hour);
    assert_eq!(reply.status, HistoryStatus::Recording);
    assert_eq!(
        (reply.from, reply.to),
        (clock::rfc3339(NOON + 20 - HOUR), clock::rfc3339(NOON + 20))
    );
    assert_eq!(
        reply.series,
        [MetricSeries {
            id: "cpu".into(),
            kind: SeriesKind::Cpu,
            label: "CPU".into(),
            unit: MetricUnit::Percent,
            bucket_seconds: 60,
            last_sampled_at: clock::rfc3339(NOON + 20),
            points: vec![MetricPoint {
                start: clock::rfc3339(NOON),
                first_sampled_at: clock::rfc3339(NOON + 5),
                last_sampled_at: clock::rfc3339(NOON + 20),
                average: 25.0,
                maximum: 40.0,
                samples: 2,
                total_bytes: None,
            }],
        }]
    );
}

#[test]
fn wider_bars_weigh_every_reading_alike_and_keep_the_peak() {
    let mut device = Device::new();
    for busy in [10.0, 10.0, 10.0] {
        device.cpu(busy);
        device.pass(15);
    }
    device.pass(MINUTE);
    device.cpu(90.0);
    for range in [HistoryRange::Day, HistoryRange::Week, HistoryRange::Month] {
        let points = device.points(range);
        assert_eq!(points.len(), 1, "{range:?}");
        let point = &points[0];
        assert_eq!(
            (point.average, point.maximum, point.samples),
            (30.0, 90.0, 4),
            "{range:?}"
        );
    }
    assert_eq!(device.points(HistoryRange::Hour).len(), 2);
}

#[test]
fn a_reading_reported_twice_counts_once() {
    let device = Device::new();
    device.cpu(10.0);
    device.cpu(10.0);
    device.read(HistoryRange::Hour);
    device.cpu(10.0);
    assert_eq!(device.points(HistoryRange::Hour)[0].samples, 1);
}

#[test]
fn failed_and_leftover_readings_are_not_recorded() {
    let device = Device::new();
    let stale = CpuReading {
        unavailable: Some(crate::device_metrics::Unavailable::ReadFailed),
        ..cpu(50.0, NOON)
    };
    device.history.record_load(&stale, &no_memory());
    for status in [DriveStatus::Slow, DriveStatus::Unavailable] {
        let reading = DriveReading {
            status,
            ..drive("drv_a", "Disk", 1, NOON)
        };
        device.history.record_drives(&disks(vec![reading]));
    }
    assert_eq!(device.read(HistoryRange::Hour).series, []);
}

#[test]
fn downtime_is_a_gap_and_a_restart_keeps_what_was_written() {
    let mut device = Device::new();
    device.cpu(10.0);
    device.history.maintain(device.now);
    device.restart();
    device.pass(10 * MINUTE);
    device.cpu(20.0);
    let starts: Vec<_> = device
        .points(HistoryRange::Hour)
        .into_iter()
        .map(|point| point.start)
        .collect();
    assert_eq!(
        starts,
        [clock::rfc3339(NOON), clock::rfc3339(NOON + 10 * MINUTE)]
    );
}

#[test]
fn a_restart_inside_a_minute_adds_to_its_bar() {
    let mut device = Device::new();
    device.cpu(10.0);
    device.read(HistoryRange::Hour);
    device.restart();
    device.pass(30);
    device.cpu(30.0);
    let points = device.points(HistoryRange::Hour);
    assert_eq!((points[0].samples, points[0].average), (2, 20.0));
}

#[test]
fn writes_wait_for_a_minute_to_pass() {
    let mut device = Device::new();
    device.history.maintain(device.now);
    let rows = |device: &Device| -> i64 {
        rusqlite::Connection::open(device.path())
            .unwrap()
            .query_row("SELECT count(*) FROM buckets", [], |row| row.get(0))
            .unwrap()
    };
    device.pass(15);
    device.cpu(10.0);
    device.history.maintain(device.now);
    assert_eq!(rows(&device), 0);
    device.pass(45);
    device.history.maintain(device.now);
    assert_eq!(rows(&device), 2);
}

#[test]
fn old_buckets_go_and_the_file_stays_bounded() {
    let mut device = Device::new();
    device.cpu(10.0);
    device.run(3 * DAY);
    device.cpu(20.0);
    assert_eq!(device.points(HistoryRange::Week).len(), 2);
    let widths = |device: &Device| -> Vec<i64> {
        let connection = rusqlite::Connection::open(device.path()).unwrap();
        let mut statement = connection
            .prepare("SELECT width FROM buckets ORDER BY width")
            .unwrap();
        let rows = statement.query_map([], |row| row.get(0)).unwrap();
        rows.collect::<Result<_, _>>().unwrap()
    };
    assert_eq!(widths(&device), [1, 900, 900]);
    device.run(32 * DAY);
    assert_eq!(device.read(HistoryRange::Month).series, []);
    assert_eq!(widths(&device), Vec::<i64>::new());
}

#[test]
fn seconds_are_kept_for_two_days_of_steady_readings() {
    let mut device = Device::new();
    for _ in 0..50 * 60 {
        device.pass(MINUTE);
        device.cpu(10.0);
        device.history.maintain(device.now);
    }
    let (rows, oldest): (i64, i64) = rusqlite::Connection::open(device.path())
        .unwrap()
        .query_row(
            "SELECT count(*), min(start) FROM buckets WHERE width = 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    // Tidied hourly, so up to an hour more than two days is there.
    assert!(oldest >= device.now.wall - 49 * HOUR, "{oldest}");
    assert!((48 * 60..=49 * 60 + 1).contains(&rows), "{rows}");
    let day: u64 = device
        .points(HistoryRange::Day)
        .iter()
        .map(|point| point.samples)
        .sum();
    assert_eq!(day, 24 * 60 + 1);
}

#[test]
fn long_ranges_count_each_reading_once_while_now_is_worked_out_again() {
    let mut device = Device::new();
    let mut readings = 0;
    for _ in 0..187 {
        device.pass(MINUTE);
        device.cpu(10.0);
        device.history.maintain(device.now);
        readings += 1;
    }
    let counted = |device: &Device| {
        [HistoryRange::Week, HistoryRange::Month].map(|range| {
            let points = device.points(range);
            assert!(points.iter().all(|point| point.maximum == 10.0));
            points.iter().map(|point| point.samples).sum::<u64>()
        })
    };
    assert_eq!(counted(&device), [readings; 2]);
    // Ahead by less than the 15 minutes, so it lands in the bucket holding now.
    device.now.wall += 5 * MINUTE;
    device.cpu(99.0);
    device.read(HistoryRange::Hour);
    device.now.wall -= 5 * MINUTE;
    assert_eq!(counted(&device), [readings; 2]);
}

#[test]
fn minutes_kept_by_an_unreleased_build_are_dropped() {
    let mut device = Device::new();
    device.cpu(10.0);
    device.history.maintain(device.now);
    let connection = rusqlite::Connection::open(device.path()).unwrap();
    connection
        .execute(
            "INSERT INTO buckets VALUES ('cpu', 60, ?1, 4, 396, 99, ?1, ?1, NULL)",
            [NOON],
        )
        .unwrap();
    device.restart();
    for range in [HistoryRange::Hour, HistoryRange::Month] {
        let points = device.points(range);
        assert_eq!((points[0].samples, points[0].maximum), (1, 10.0));
    }
    let left: i64 = connection
        .query_row("SELECT count(*) FROM buckets WHERE width = 60", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(left, 0);
}

#[test]
fn a_clock_that_jumps_ahead_and_back_deletes_nothing() {
    let mut device = Device::new();
    device.cpu(10.0);
    device.run(2 * HOUR);
    device.now.wall += 400 * DAY;
    device.cpu(99.0);
    device.run(30 * MINUTE);
    device.now.wall -= 400 * DAY;
    device.run(MINUTE);
    let reply = device.read(HistoryRange::Day);
    assert_eq!(reply.series[0].points.len(), 1, "{reply:?}");
    assert_eq!(reply.series[0].points[0].maximum, 10.0);
    assert_eq!(reply.series[0].last_sampled_at, clock::rfc3339(NOON));
}

#[test]
fn readings_dated_ahead_are_deleted_once_the_clock_runs_evenly() {
    let mut device = Device::new();
    device.now.wall += 400 * DAY;
    device.cpu(99.0);
    device.history.maintain(device.now);
    device.now.wall -= 400 * DAY;
    device.run(3 * HOUR);
    device.now.wall += 400 * DAY;
    assert_eq!(device.read(HistoryRange::Day).series, []);
}

#[test]
fn a_clock_set_back_adds_to_the_minutes_it_repeats() {
    let mut device = Device::new();
    device.pass(5);
    device.cpu(10.0);
    device.pass(10 * MINUTE);
    device.now.wall -= 10 * MINUTE;
    device.pass(10);
    device.cpu(30.0);
    let points = device.points(HistoryRange::Hour);
    assert_eq!((points.len(), points[0].samples), (1, 2));
}

#[test]
fn readings_dated_ahead_stay_out_of_every_wider_bar() {
    let mut device = Device::new();
    for (seconds, busy) in [(-400, 10.0), (MINUTE, 30.0), (13 * MINUTE, 99.0)] {
        device.now.wall = NOON + seconds;
        device.cpu(busy);
    }
    device.now.wall = NOON + 2 * MINUTE;
    for (range, expected) in [
        (HistoryRange::Hour, vec![(10.0, 1), (30.0, 1)]),
        (HistoryRange::Day, vec![(10.0, 1), (30.0, 1)]),
        (HistoryRange::Week, vec![(10.0, 1), (30.0, 1)]),
        (HistoryRange::Month, vec![(30.0, 2)]),
    ] {
        let series = device.read(range).series.remove(0);
        let bars: Vec<_> = series
            .points
            .iter()
            .map(|point| (point.maximum, point.samples))
            .collect();
        assert_eq!(bars, expected, "{range:?}");
        assert_eq!(series.last_sampled_at, clock::rfc3339(NOON + MINUTE));
    }
}

#[test]
fn a_repeated_minute_counts_only_the_readings_up_to_now() {
    let mut device = Device::new();
    for (second, busy) in [(5, 10.0), (50, 99.0), (20, 30.0)] {
        device.now.wall = NOON + second;
        device.cpu(busy);
        device.history.read(HistoryRange::Hour, device.now);
    }
    for range in [
        HistoryRange::Hour,
        HistoryRange::Day,
        HistoryRange::Week,
        HistoryRange::Month,
    ] {
        let series = device.read(range).series.remove(0);
        let point = &series.points[0];
        assert_eq!(
            (point.average, point.maximum, point.samples),
            (20.0, 30.0, 2),
            "{range:?}"
        );
        assert_eq!(series.last_sampled_at, clock::rfc3339(NOON + 20));
        assert_eq!(point.last_sampled_at, series.last_sampled_at);
    }
    device.now.wall = NOON + 50;
    assert_eq!(device.points(HistoryRange::Day)[0].samples, 3);
}

#[test]
fn drives_keep_their_id_across_new_labels_and_their_name_once_gone() {
    let mut device = Device::new();
    let first = vec![
        drive("drv_a", "Old name", 100, device.now.wall),
        drive("drv_b", "Backup", 700, device.now.wall),
    ];
    device.history.record_drives(&disks(first));
    device.run(5 * MINUTE);
    device.restart();
    let second = drive("drv_a", "New name", 300, device.now.wall);
    device.history.record_drives(&disks(vec![second]));
    let series = device.read(HistoryRange::Hour).series;
    let named: Vec<_> = series
        .iter()
        .map(|series| {
            (
                series.id.as_str(),
                series.label.as_str(),
                series.points.len(),
            )
        })
        .collect();
    assert_eq!(named, [("drv_b", "Backup", 1), ("drv_a", "New name", 2)]);
    assert_eq!(series[0].bucket_seconds, 300);
    assert_eq!(series[0].points[0].total_bytes, Some(1000));
}

#[test]
fn a_broken_file_is_reported_left_alone_and_recovered_from() {
    let mut device = Device::new();
    let broken = "this is not a database ".repeat(100);
    std::fs::write(device.path(), &broken).unwrap();
    device.cpu(10.0);
    device.history.maintain(device.now);
    let reply = device.read(HistoryRange::Hour);
    assert_eq!(reply.status, HistoryStatus::StorageFailed);
    assert_eq!(std::fs::read_to_string(device.path()).unwrap(), broken);

    std::fs::remove_file(device.path()).unwrap();
    device.pass(MINUTE);
    device.cpu(20.0);
    let reply = device.read(HistoryRange::Hour);
    assert_eq!(reply.status, HistoryStatus::Recording);
    assert_eq!(reply.series[0].points.len(), 2, "the outage was kept");
}

#[test]
fn a_file_from_a_newer_bridge_is_left_alone() {
    let device = Device::new();
    rusqlite::Connection::open(device.path())
        .unwrap()
        .pragma_update(None, "user_version", 99)
        .unwrap();
    let status = device.read(HistoryRange::Hour).status;
    assert_eq!(status, HistoryStatus::StorageFailed);
}

#[test]
fn recording_does_not_wait_for_the_file() {
    let device = Device::new();
    let _stuck = device.history.storage.lock().unwrap();
    device.cpu(10.0);
    assert_eq!(
        device.history.pending.lock().unwrap().take().buckets.len(),
        1
    );
}

#[test]
fn a_long_outage_keeps_a_bounded_number_of_readings() {
    let mut device = Device::new();
    std::fs::write(device.path(), "this is not a database ".repeat(100)).unwrap();
    for _ in 0..4200 {
        device.cpu(10.0);
        device.history.maintain(device.now);
        device.pass(MINUTE);
    }
    let batch = device.history.pending.lock().unwrap().take();
    assert_eq!(batch.buckets.len(), 4096);
    assert_eq!(
        batch.buckets.keys().next().unwrap().0,
        NOON + (4200 - 4096) * MINUTE
    );
}

#[test]
fn every_range_fits_a_phone_chart() {
    for range in [
        HistoryRange::Hour,
        HistoryRange::Day,
        HistoryRange::Week,
        HistoryRange::Month,
    ] {
        for kind in [SeriesKind::Cpu, SeriesKind::Memory, SeriesKind::Drive] {
            assert!(range.seconds() / range.bar_seconds(kind) <= 96);
        }
    }
}

#[test]
fn processor_history_adds_average_and_peak_to_an_existing_store() {
    let mut device = Device::new();
    device.cpu(10.0);
    assert_eq!(device.points(HistoryRange::Hour)[0].average, 10.0);
    device.restart();

    for (celsius, average_mhz, fastest_mhz) in [(48.0, 2500.0, 3850.0), (64.0, 3000.0, 4100.0)] {
        device.pass(2);
        let sampled_at = clock::rfc3339(device.now.wall);
        let temperature = TemperatureReading {
            celsius,
            limit_celsius: None,
            sampled_at: sampled_at.clone(),
            unavailable: None,
        };
        let clock = ClockReading {
            average_mhz,
            fastest_mhz,
            sampled_at,
            unavailable: None,
        };
        device
            .history
            .record_processor(Some(&temperature), Some(&clock));
        device
            .history
            .record_processor(Some(&temperature), Some(&clock));
    }

    device.pass(2);
    let unavailable = Some(crate::device_metrics::Unavailable::ReadFailed);
    device.history.record_processor(
        Some(&TemperatureReading {
            celsius: 64.0,
            limit_celsius: None,
            sampled_at: clock::rfc3339(device.now.wall - 2),
            unavailable,
        }),
        Some(&ClockReading {
            average_mhz: 3000.0,
            fastest_mhz: 4100.0,
            sampled_at: clock::rfc3339(device.now.wall - 2),
            unavailable,
        }),
    );

    device.read(HistoryRange::Hour);
    device.restart();
    for range in [HistoryRange::Hour, HistoryRange::Month] {
        let reply = device.read(range);
        assert_eq!(reply.status, HistoryStatus::Recording);
        assert_eq!(reply.series.len(), 1);
        assert_eq!(reply.series[0].points[0].average, 10.0);
        let series = reply.processor_series;
        assert_eq!(series.len(), 2);
        let temp = &series[0].points[0];
        let clock = &series[1].points[0];
        assert_eq!(series[0].unit, MetricUnit::Celsius);
        assert_eq!(series[1].unit, MetricUnit::Mhz);
        assert_eq!((temp.average, temp.maximum, temp.samples), (56.0, 64.0, 2));
        assert_eq!(
            (clock.average, clock.maximum, clock.samples),
            (2750.0, 4100.0, 2)
        );
    }
    let connection = rusqlite::Connection::open(device.path()).unwrap();
    let kinds: String = connection
        .query_row("SELECT group_concat(kind) FROM series", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(kinds, "cpu");
}
