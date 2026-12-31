//! Allocator policy for the bridge process.

#[cfg(all(target_os = "linux", target_env = "gnu", feature = "testing"))]
mod arena_probe;

/// Lower the glibc arena limit where applicable, before starting worker threads.
pub fn cap_glibc_arenas() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        // glibc has already processed these settings from the launch environment.
        let has_tunable = std::env::var_os("GLIBC_TUNABLES").is_some_and(|tunables| {
            tunables
                .as_encoded_bytes()
                .split(|&byte| byte == b':')
                .any(|entry| entry.starts_with(b"glibc.malloc.arena_max="))
        });
        if std::env::var_os("MALLOC_ARENA_MAX").is_some() || has_tunable {
            return;
        }

        // SAFETY: _SC_NPROCESSORS_ONLN is a valid sysconf name. It uses the
        // same online CPU count as glibc's allocator.
        let online_cpus = unsafe { libc::sysconf(libc::_SC_NPROCESSORS_ONLN) };
        let Some(limit) = glibc_arena_cap(online_cpus, std::mem::size_of::<libc::c_long>()) else {
            return;
        };
        // SAFETY: M_ARENA_MAX accepts an integer arena limit. This runs before
        // any bridge thread can allocate from a thread arena.
        unsafe { libc::mallopt(libc::M_ARENA_MAX, limit) };
    }
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn glibc_arena_cap(online_cpus: libc::c_long, long_bytes: usize) -> Option<libc::c_int> {
    const MAX_ARENAS: u8 = 32;
    // glibc uses two arenas per online CPU with a 32-bit C long, and eight otherwise.
    let arenas_per_cpu = if long_bytes == 4 { 2 } else { 8 };
    (online_cpus > libc::c_long::from(MAX_ARENAS) / arenas_per_cpu)
        .then_some(libc::c_int::from(MAX_ARENAS))
}

/// Run the offline arena-count command in a glibc Linux integration-test binary.
#[cfg(feature = "testing")]
pub fn run_arena_probe(command: &str) -> bool {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    if command == "__test-allocator-arenas" {
        arena_probe::print_malloc_info();
        return true;
    }

    #[cfg(not(all(target_os = "linux", target_env = "gnu")))]
    let _ = command;
    false
}

#[cfg(all(test, target_os = "linux", target_env = "gnu"))]
#[test]
fn glibc_arena_cap_only_lowers_the_default() {
    for online_cpus in [1, 2, 3, 4, 0, -1] {
        assert_eq!(glibc_arena_cap(online_cpus, 8), None);
    }
    assert_eq!(glibc_arena_cap(5, 8), Some(32));
    assert_eq!(glibc_arena_cap(15, 4), None);
    assert_eq!(glibc_arena_cap(16, 4), None);
    assert_eq!(glibc_arena_cap(17, 4), Some(32));
}
