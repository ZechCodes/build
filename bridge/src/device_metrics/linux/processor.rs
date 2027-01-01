//! The kernel's on-die CPU temperature and current logical-core frequencies.

use super::super::processor::{ClockSpeed, Temperature};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[cfg(test)]
mod tests;

// Device topology can change, but a temperature sample only needs the known
// input files. Recheck the topology infrequently, even on sensorless machines.
const DISCOVER_EVERY: Duration = Duration::from_secs(60);

#[derive(Default)]
pub(super) struct SensorCache {
    discovered_at: Option<Instant>,
    sensors: TemperatureSensors,
}

impl SensorCache {
    pub(super) fn temperature(&mut self, now: Instant) -> Option<Temperature> {
        if self
            .discovered_at
            .is_none_or(|last| now.saturating_duration_since(last) >= DISCOVER_EVERY)
        {
            self.sensors = TemperatureSensors::discover(
                Path::new("/sys/class/hwmon"),
                Path::new("/sys/class/thermal"),
            );
            self.discovered_at = Some(now);
        }
        self.sensors.read()
    }
}

#[derive(Default)]
struct TemperatureSensors {
    hwmon: Vec<TemperatureInput>,
    zones: Vec<TemperatureInput>,
}

impl TemperatureSensors {
    fn discover(hwmon: &Path, thermal: &Path) -> Self {
        Self {
            hwmon: entries(hwmon).flat_map(chip_inputs).collect(),
            zones: entries(thermal).filter_map(zone_input).collect(),
        }
    }

    fn read(&self) -> Option<Temperature> {
        hottest(&self.hwmon).or_else(|| hottest(&self.zones))
    }
}

fn hottest(inputs: &[TemperatureInput]) -> Option<Temperature> {
    inputs
        .iter()
        .filter_map(TemperatureInput::read)
        .max_by(|left, right| left.celsius.total_cmp(&right.celsius))
}

struct TemperatureInput {
    value: PathBuf,
    limits: Vec<PathBuf>,
}

impl TemperatureInput {
    fn read(&self) -> Option<Temperature> {
        Some(Temperature {
            celsius: millidegrees(&self.value)?,
            limit_celsius: self.limits.iter().find_map(|path| millidegrees(path)),
        })
    }
}

fn millidegrees(path: &Path) -> Option<f64> {
    let raw = fs::read_to_string(path).ok()?.trim().parse::<i32>().ok()?;
    Some(f64::from(raw) / 1000.0)
}

fn entries(path: &Path) -> impl Iterator<Item = PathBuf> {
    fs::read_dir(path)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Preference {
    Primary,
    Fallback,
}

fn amd(label: &str) -> Option<Preference> {
    match label {
        "Tdie" => Some(Preference::Primary),
        "Tctl" => Some(Preference::Fallback),
        _ => None,
    }
}

fn intel(label: &str) -> Option<Preference> {
    if numbered(label, "Package id ") || numbered(label, "Physical id ") {
        Some(Preference::Primary)
    } else if numbered(label, "Core ") {
        Some(Preference::Fallback)
    } else {
        None
    }
}

fn numbered(label: &str, prefix: &str) -> bool {
    label
        .strip_prefix(prefix)
        .is_some_and(|id| id.parse::<u32>().is_ok())
}

fn chip_inputs(chip: PathBuf) -> Vec<TemperatureInput> {
    let name = fs::read_to_string(chip.join("name")).unwrap_or_default();
    let classify = match name.trim() {
        "k10temp" => amd,
        "coretemp" => intel,
        _ => return Vec::new(),
    };
    let inputs: Vec<_> = entries(&chip)
        .filter_map(|path| labeled_input(&path, classify))
        .collect();
    let preferred = inputs.iter().map(|(rank, _)| *rank).min();
    inputs
        .into_iter()
        .filter_map(|(rank, input)| (Some(rank) == preferred).then_some(input))
        .collect()
}

fn labeled_input(
    label_path: &Path,
    classify: fn(&str) -> Option<Preference>,
) -> Option<(Preference, TemperatureInput)> {
    let name = label_path.file_name()?.to_str()?.strip_suffix("_label")?;
    if !numbered(name, "temp") {
        return None;
    }
    let rank = classify(fs::read_to_string(label_path).ok()?.trim())?;
    let neighbor = |suffix| label_path.with_file_name(format!("{name}_{suffix}"));
    Some((
        rank,
        TemperatureInput {
            value: neighbor("input"),
            limits: [neighbor("crit"), neighbor("max")]
                .into_iter()
                .filter(|path| path.exists())
                .collect(),
        },
    ))
}

fn zone_input(zone: PathBuf) -> Option<TemperatureInput> {
    if !numbered(zone.file_name()?.to_str()?, "thermal_zone") {
        return None;
    }
    let kind = fs::read_to_string(zone.join("type")).ok()?;
    if !matches!(kind.trim(), "x86_pkg_temp" | "cpu-thermal" | "cpu_thermal") {
        return None;
    }
    let limits = entries(&zone).filter_map(|path| {
        let name = path.file_name()?.to_str()?.strip_suffix("_type")?;
        (numbered(name, "trip_point_") && fs::read_to_string(&path).ok()?.trim() == "critical")
            .then(|| path.with_file_name(format!("{name}_temp")))
    });
    Some(TemperatureInput {
        value: zone.join("temp"),
        limits: limits.collect(),
    })
}

pub(super) fn clock_speed() -> Option<ClockSpeed> {
    parse_clock(&fs::read_to_string("/proc/cpuinfo").ok()?)
}

fn parse_clock(cpuinfo: &str) -> Option<ClockSpeed> {
    let fields = || cpuinfo.lines().filter_map(|line| line.split_once(':'));
    // A guest's advertised MHz can be the nominal or virtual timer rate.
    if fields().any(|(name, value)| {
        name.trim() == "flags"
            && value
                .split_ascii_whitespace()
                .any(|flag| flag == "hypervisor")
    }) {
        return None;
    }

    let cores = fields().filter_map(|(name, value)| {
        if name.trim() != "cpu MHz" {
            return None;
        }
        let mhz = value.trim().parse::<f64>().ok()?;
        (mhz.is_finite() && mhz > 0.0).then_some(mhz)
    });
    let (sum, fastest_mhz, count) = cores.fold((0.0, 0.0_f64, 0), |(sum, fastest, count), mhz| {
        (sum + mhz, fastest.max(mhz), count + 1)
    });
    (count > 0 && sum.is_finite()).then(|| ClockSpeed {
        fastest_mhz,
        average_mhz: sum / f64::from(count),
    })
}
