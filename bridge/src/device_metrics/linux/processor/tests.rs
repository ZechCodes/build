use super::*;
use std::os::unix::fs::symlink;

struct Fixture {
    root: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        Self {
            root: tempfile::tempdir().unwrap(),
        }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.root.path().join(name)
    }

    fn folder(&self, name: &str, files: &[(&str, &str)]) {
        let path = self.path(name);
        fs::create_dir_all(&path).unwrap();
        for (file, value) in files {
            fs::write(path.join(file), value).unwrap();
        }
    }

    fn read(&self) -> Option<Temperature> {
        TemperatureSensors::discover(&self.path("hwmon"), &self.path("thermal")).read()
    }
}

#[test]
fn amd_uses_the_hottest_tdie_without_reapplying_the_driver_offset() {
    let fs = Fixture::new();
    fs.folder(
        "hwmon/hwmon0",
        &[
            ("name", "k10temp\n"),
            ("temp1_label", "Tctl\n"),
            ("temp1_input", "75000\n"),
            ("temp2_label", "Tdie\n"),
            ("temp2_input", "48000\n"),
            ("temp2_crit", "95000\n"),
            ("temp3_label", "Tccd1\n"),
            ("temp3_input", "70500\n"),
        ],
    );
    fs.folder(
        "hwmon/hwmon1",
        &[
            ("name", "k10temp"),
            ("temp1_label", "Tctl"),
            ("temp1_input", "72700"),
            ("temp2_label", "Tdie"),
            ("temp2_input", "45600"),
            ("temp2_crit", "90000"),
        ],
    );

    assert_eq!(
        fs.read(),
        Some(Temperature {
            celsius: 48.0,
            limit_celsius: Some(95.0),
        })
    );
}

#[test]
fn amd_uses_tctl_if_it_is_the_only_cpu_reading() {
    let fs = Fixture::new();
    fs.folder(
        "hwmon/hwmon3",
        &[
            ("name", "k10temp"),
            ("temp1_label", "Tctl"),
            ("temp1_input", "62500"),
            ("temp1_max", "85000"),
            ("temp10_label", "Tccd8"),
            ("temp10_input", "70000"),
        ],
    );
    assert_eq!(
        fs.read(),
        Some(Temperature {
            celsius: 62.5,
            limit_celsius: Some(85.0),
        })
    );
}

#[test]
fn intel_uses_the_package_else_the_hottest_core_and_its_limit() {
    let fs = Fixture::new();
    let sensor = "hwmon/hwmon2";
    fs.folder(
        sensor,
        &[
            ("name", "coretemp"),
            ("temp1_label", "Package id 0"),
            ("temp1_input", "57000"),
            ("temp1_crit", "100000"),
            ("temp2_label", "Core 0"),
            ("temp2_input", "60000"),
            ("temp3_label", "Core 1"),
            ("temp3_input", "61000"),
            ("temp3_crit", "99000"),
        ],
    );
    assert_eq!(fs.read().unwrap().celsius, 57.0);
    fs::remove_file(fs.path(sensor).join("temp1_label")).unwrap();
    assert_eq!(
        fs.read(),
        Some(Temperature {
            celsius: 61.0,
            limit_celsius: Some(99.0),
        })
    );
}

#[test]
fn only_clearly_cpu_thermal_zones_are_eligible_as_a_fallback() {
    let fs = Fixture::new();
    fs.folder(
        "thermal/thermal_zone0",
        &[("type", "acpitz"), ("temp", "99000")],
    );
    fs.folder(
        "thermal/thermal_zone1",
        &[
            ("type", "cpu-thermal"),
            ("temp", "51500"),
            ("trip_point_0_type", "passive"),
            ("trip_point_0_temp", "75000"),
            ("trip_point_1_type", "critical"),
            ("trip_point_1_temp", "105000"),
        ],
    );

    assert_eq!(
        fs.read(),
        Some(Temperature {
            celsius: 51.5,
            limit_celsius: Some(105.0),
        })
    );
}

#[test]
fn unknown_missing_and_unreadable_sensors_produce_no_temperature() {
    let fs = Fixture::new();
    assert_eq!(fs.read(), None);
    fs.folder(
        "hwmon/hwmon0",
        &[
            ("name", "amdgpu"),
            ("temp1_label", "edge"),
            ("temp1_input", "57000"),
        ],
    );
    fs.folder(
        "hwmon/hwmon1",
        &[
            ("name", "k10temp"),
            ("temp1_label", "Tctl"),
            ("temp1_input", "65000"),
            ("temp2_label", "Tdie"),
        ],
    );
    let input = fs.path("hwmon/hwmon1/temp2_input");
    symlink("/dev/null/invalid", &input).unwrap();
    assert_eq!(fs.read(), None);
    fs::remove_file(&input).unwrap();
    fs::write(&input, "bad\n").unwrap();
    assert_eq!(fs.read(), None);
}

#[test]
fn cached_sensor_paths_still_read_each_new_value() {
    let fs = Fixture::new();
    fs.folder(
        "hwmon/hwmon0",
        &[
            ("name", "k10temp"),
            ("temp1_label", "Tdie"),
            ("temp1_input", "48000"),
        ],
    );
    let sensors = TemperatureSensors::discover(&fs.path("hwmon"), &fs.path("thermal"));
    assert_eq!(sensors.read().unwrap().celsius, 48.0);
    fs::write(fs.path("hwmon/hwmon0/temp1_input"), "65400").unwrap();
    assert_eq!(sensors.read().unwrap().celsius, 65.4);
    assert_eq!(sensors.read().unwrap().limit_celsius, None);
}

#[test]
fn clock_speed_uses_the_fastest_and_mean_of_reported_cores() {
    let cpuinfo = "cpu MHz\t\t: 1250.5\nmodel name : Example 5000 MHz\ncpu MHz : 3999.5\ncpu MHz : 0\ncpu MHz : NaN\n";
    assert_eq!(
        parse_clock(cpuinfo),
        Some(ClockSpeed {
            fastest_mhz: 3999.5,
            average_mhz: 2625.0,
        })
    );
    assert_eq!(parse_clock("BogoMIPS: 4000\ncpu MHz: missing\n"), None);
}

#[test]
fn a_guests_nominal_clock_is_not_a_current_core_reading() {
    let cpuinfo = "cpu MHz: 3000\nflags: fpu tsc hypervisor cpuid\n";
    assert_eq!(parse_clock(cpuinfo), None);
}
