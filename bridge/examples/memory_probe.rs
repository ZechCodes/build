//! Standalone Linux/glibc probe for #1749. This executable never opens bridge state.
#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn main() {
    panic!("the memory probe requires Linux and glibc");
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn main() {
    linux::run();
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
mod linux {
    use serde_json::{json, Value};
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::cell::Cell;
    use std::io::{self, BufRead};
    use std::sync::atomic::{AtomicIsize, AtomicUsize, Ordering::Relaxed};
    use std::time::Instant;

    const GIB: u64 = 1024 * 1024 * 1024;
    const SHARDS: usize = 256;

    #[repr(align(64))]
    struct Shard(AtomicIsize);

    static LIVE: [Shard; SHARDS] = [const { Shard(AtomicIsize::new(0)) }; SHARDS];
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    thread_local! { static SHARD: Cell<usize> = const { Cell::new(usize::MAX) }; }

    fn adjust(delta: isize) {
        // Net per-thread deltas can go negative when a reader frees another
        // thread's allocation. Summing shards recovers total requested bytes.
        let index = SHARD
            .try_with(|local| {
                let index = local.get();
                if index != usize::MAX {
                    return index;
                }
                let index = NEXT.fetch_add(1, Relaxed) % SHARDS;
                local.set(index);
                index
            })
            .unwrap_or(0);
        LIVE[index].0.fetch_add(delta, Relaxed);
    }

    fn live_bytes() -> isize {
        LIVE.iter().map(|shard| shard.0.load(Relaxed)).sum()
    }

    struct MeasuredSystem;

    #[global_allocator]
    static ALLOCATOR: MeasuredSystem = MeasuredSystem;

    // SAFETY: Every operation delegates unchanged to System. Accounting only
    // touches static atomics and non-allocating thread-local cells.
    unsafe impl GlobalAlloc for MeasuredSystem {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            // SAFETY: The caller supplied a valid nonzero layout.
            let ptr = unsafe { System.alloc(layout) };
            if !ptr.is_null() {
                adjust(layout.size() as isize);
            }
            ptr
        }

        unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
            // SAFETY: The caller supplied a valid nonzero layout.
            let ptr = unsafe { System.alloc_zeroed(layout) };
            if !ptr.is_null() {
                adjust(layout.size() as isize);
            }
            ptr
        }

        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            adjust(-(layout.size() as isize));
            // SAFETY: The pointer and layout came from the same System allocator.
            unsafe { System.dealloc(ptr, layout) };
        }

        unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
            // SAFETY: The pointer/layout and new size satisfy GlobalAlloc's contract.
            let next = unsafe { System.realloc(ptr, layout, size) };
            if !next.is_null() {
                adjust(size as isize - layout.size() as isize);
            }
            next
        }
    }

    fn configure(mode: &str) {
        assert!(matches!(mode, "baseline" | "arenas8" | "no-thp" | "both"));
        // SAFETY: These calls change only this executable, before it creates
        // workers. The rlimit pointer is live and prctl takes literal flags.
        unsafe {
            let mut limit: libc::rlimit = std::mem::zeroed();
            assert_eq!(libc::getrlimit(libc::RLIMIT_DATA, &mut limit), 0);
            limit.rlim_cur = limit.rlim_cur.min(7 * GIB);
            assert_eq!(libc::setrlimit(libc::RLIMIT_DATA, &limit), 0);
            if matches!(mode, "arenas8" | "both") {
                assert_eq!(libc::mallopt(libc::M_ARENA_MAX, 8), 1);
            }
            if matches!(mode, "no-thp" | "both") {
                assert_eq!(
                    libc::prctl(libc::PR_SET_THP_DISABLE, 1, 0, 0, 0),
                    0,
                    "{}",
                    io::Error::last_os_error()
                );
            }
        }
    }

    fn field(contents: &str, name: &str) -> u64 {
        contents
            .lines()
            .find_map(|line| {
                line.strip_prefix(name)
                    .map(|value| value.split_whitespace().next().unwrap().parse().unwrap())
            })
            .unwrap_or_else(|| panic!("missing /proc field {name}"))
    }

    fn unnamed_writable_kib() -> (u64, u64) {
        let mut smaps = io::BufReader::new(std::fs::File::open("/proc/self/smaps").unwrap());
        let mut line = String::new();
        let mut unnamed = false;
        let mut resident = 0;
        let mut huge = 0;
        while smaps.read_line(&mut line).unwrap() != 0 {
            if let Some(rss) = line.strip_prefix("Rss:").filter(|_| unnamed) {
                resident += rss
                    .split_whitespace()
                    .next()
                    .unwrap()
                    .parse::<u64>()
                    .unwrap();
            }
            if let Some(thp) = line.strip_prefix("AnonHugePages:").filter(|_| unnamed) {
                huge += thp
                    .split_whitespace()
                    .next()
                    .unwrap()
                    .parse::<u64>()
                    .unwrap();
            }
            let mut fields = line.split_whitespace();
            if fields.next().is_some_and(|field| field.contains('-')) {
                let permissions = fields.next().unwrap_or("");
                // After permissions come offset, device, inode, and an optional name.
                unnamed = permissions == "rw-p" && fields.nth(3).is_none();
            }
            line.clear();
        }
        (resident, huge)
    }

    fn allocator_snapshot() -> Value {
        let mut ptr = std::ptr::null_mut();
        let mut len = 0;
        // SAFETY: open_memstream initializes the out-pointers upon fclose.
        // malloc_info writes only to that private stream. libc allocated the
        // returned buffer, so libc must free it after the slice is discarded.
        unsafe {
            let file = libc::open_memstream(&mut ptr, &mut len);
            assert!(!file.is_null());
            let result = libc::malloc_info(0, file);
            assert_eq!(libc::fclose(file), 0);
            assert_eq!(result, 0);
            let xml =
                std::str::from_utf8(std::slice::from_raw_parts(ptr.cast::<u8>(), len)).unwrap();
            let size = |prefix: &str| -> u64 {
                xml.rsplit_once(prefix)
                    .unwrap()
                    .1
                    .split('"')
                    .next()
                    .unwrap()
                    .parse()
                    .unwrap()
            };
            // The last counters in malloc_info are the process-wide totals.
            let total = |name: &str| -> Option<u64> {
                let after = xml.rsplit_once(&format!("<total type=\"{name}\""))?.1;
                after
                    .split_once("size=\"")?
                    .1
                    .split('"')
                    .next()?
                    .parse()
                    .ok()
            };
            let sample = json!({"arenas":xml.matches("<heap nr=").count(),
                "arena_system_bytes":size("<system type=\"current\" size=\""),
                "arena_free_bytes":total("fast").unwrap_or(0) + total("rest").unwrap(),
                "malloc_mmap_bytes":total("mmap").unwrap()});
            libc::free(ptr.cast());
            sample
        }
    }

    fn sample(mode: &str, phase: &str, round: usize, since: Instant) {
        let live = live_bytes();
        // SAFETY: getrusage writes into this initialized process-local buffer.
        let usage = unsafe {
            let mut usage: libc::rusage = std::mem::zeroed();
            assert_eq!(libc::getrusage(libc::RUSAGE_SELF, &mut usage), 0);
            usage
        };
        let seconds = since.elapsed().as_secs_f64();
        let rollup = std::fs::read_to_string("/proc/self/smaps_rollup").unwrap();
        let status = std::fs::read_to_string("/proc/self/status").unwrap();
        let thp = field(&status, "THP_enabled:");
        assert_eq!(thp, u64::from(!matches!(mode, "no-thp" | "both")));
        assert!(usage.ru_maxrss as u64 * 1024 < 8 * GIB);
        let malloc = matches!(phase, "plateau" | "trimmed").then(allocator_snapshot);
        let unnamed = matches!(phase, "before_idle" | "idle_3s" | "plateau" | "trimmed")
            .then(unnamed_writable_kib);
        println!(
            "{}",
            json!({"mode":mode,"phase":phase,"round":round,"seconds":seconds,
            "live_bytes":live,"rss_kib":field(&rollup,"Rss:"),
            "anonymous_kib":field(&rollup,"Anonymous:"),
            "anon_huge_kib":field(&rollup,"AnonHugePages:"),
            "unnamed_rw_kib":unnamed.map(|(rss, _)| rss),
            "unnamed_rw_huge_kib":unnamed.map(|(_, huge)| huge),
            "threads":field(&status,"Threads:"),"thp_enabled":thp,
            "minor_faults":usage.ru_minflt,"major_faults":usage.ru_majflt,
            "peak_rss_kib":usage.ru_maxrss,"malloc":malloc})
        );
    }

    pub fn run() {
        let mut args = std::env::args().skip(1);
        let mode = args
            .next()
            .expect("mode: baseline, arenas8, no-thp, or both");
        let rounds = args.next().map_or(20, |n| n.parse::<usize>().unwrap());
        let scale = args.next().map_or(1, |n| n.parse::<usize>().unwrap());
        assert!(args.next().is_none());
        configure(&mode);
        let since = Instant::now();
        build_bridge::app::memory_probe::run(
            rounds,
            scale,
            |phase, round| {
                sample(&mode, phase, round, since);
            },
            || {
                // SAFETY: malloc_trim operates on this process's allocator. At this
                // checkpoint all workers are parked and the fixture is still live.
                unsafe { libc::malloc_trim(0) };
            },
        );
    }
}
