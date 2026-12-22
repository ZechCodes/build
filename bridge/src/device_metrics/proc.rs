//! Parsers for the kernel's `/proc/stat` and `/proc/meminfo` text.

/// Counters since boot, in clock ticks, summed over every core.
#[derive(Clone, Debug)]
pub(crate) struct CpuTimes {
    busy: [u64; 6],
    idle: [u64; 2],
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct MemoryUse {
    pub used: u64,
    pub total: u64,
}

impl CpuTimes {
    /// The busy share since `earlier`, or `None` when the counters restarted
    /// or no time was counted.
    pub fn busy_percent_since(&self, earlier: &Self) -> Option<f64> {
        if self.total() <= earlier.total() {
            return None;
        }
        let busy = elapsed(&self.busy, &earlier.busy);
        let total = busy + elapsed(&self.idle, &earlier.idle);
        (total > 0).then(|| (busy as f64 * 1000.0 / total as f64).round() / 10.0)
    }

    fn total(&self) -> u64 {
        self.busy.iter().chain(&self.idle).sum()
    }
}

/// The kernel lets single counters, such as I/O wait, step back a little.
fn elapsed(now: &[u64], earlier: &[u64]) -> u64 {
    let pairs = now.iter().zip(earlier);
    pairs
        .map(|(now, earlier)| now.saturating_sub(*earlier))
        .sum()
}

/// The `cpu` line: user nice system idle iowait irq softirq steal, then guest
/// times that user and nice already include.
pub(crate) fn parse_cpu(stat: &str) -> Option<CpuTimes> {
    let line = stat.lines().find_map(|line| line.strip_prefix("cpu "))?;
    let fields: Vec<u64> = line
        .split_whitespace()
        .map(|field| field.parse().ok())
        .collect::<Option<_>>()?;
    let [user, nice, system, idle, io_wait, irq, soft_irq, steal, ..] = fields[..] else {
        return None;
    };
    Some(CpuTimes {
        busy: [user, nice, system, irq, soft_irq, steal],
        idle: [idle, io_wait],
    })
}

pub(crate) fn parse_memory(meminfo: &str) -> Option<MemoryUse> {
    let bytes = |name: &str| -> Option<u64> {
        let line = meminfo.lines().find_map(|line| line.strip_prefix(name))?;
        let kibibytes: u64 = line.split_whitespace().next()?.parse().ok()?;
        kibibytes.checked_mul(1024)
    };
    let total = bytes("MemTotal:")?;
    let available = bytes("MemAvailable:")?;
    Some(MemoryUse {
        used: total.saturating_sub(available),
        total,
    })
}
