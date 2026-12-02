//! Keep independent lib-test databases from contending on SQLite heap statistics.

use rusqlite::ffi;
use std::sync::atomic::{AtomicI32, Ordering};

static CONFIG_RESULT: AtomicI32 = AtomicI32::new(ffi::SQLITE_MISUSE);

// Linux's loader calls this before libtest starts any threads. Initializing in
// Store::new would be too late for tests that open a raw SQLite connection first.
#[used]
#[unsafe(link_section = ".init_array")]
static CONFIGURE_SQLITE: extern "C" fn() = disable_global_memory_statistics;

extern "C" fn disable_global_memory_statistics() {
    // SAFETY: the loader calls this once, on the initial thread before any
    // SQLite initialization. MEMSTATUS takes one C int. Without the unused
    // process-wide counters, allocations do not take SQLite's global heap lock.
    let result = unsafe { ffi::sqlite3_config(ffi::SQLITE_CONFIG_MEMSTATUS, 0) };
    CONFIG_RESULT.store(result, Ordering::Relaxed);
}

#[test]
fn sqlite_memory_statistics_are_disabled_before_lib_tests() {
    assert_eq!(CONFIG_RESULT.load(Ordering::Relaxed), ffi::SQLITE_OK);
}
