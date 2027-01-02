//! Read BSD and generation information in one kernel lookup. On a PID-only
//! lookup a process can exit and its number be recycled between two calls.

// Darwin <sys/proc_info_private.h>, proc_bsdinfowithuniqid. The trailing
// proc_uniqidentifierinfo has a fixed 56-byte ABI on both 64-bit Mac targets.
#[repr(C)]
pub(in crate::harness) struct RawInfo {
    pub(in crate::harness) bsd: libc::proc_bsdinfo,
    pub(in crate::harness) uuid: [u8; 16],
    pub(in crate::harness) unique_id: u64,
    pub(in crate::harness) parent_id: u64,
    pub(in crate::harness) version: u32,
    _original_parent_version: u32,
    _reserved: [u64; 2],
}

pub(in crate::harness) fn process_info(pid: i32) -> Option<RawInfo> {
    const PROC_PIDT_BSDINFOWITHUNIQID: i32 = 18;
    if pid <= 0 {
        return None;
    }
    let mut info = std::mem::MaybeUninit::<RawInfo>::zeroed();
    let size = std::mem::size_of::<RawInfo>() as i32;
    // SAFETY: proc_pidinfo may write at most size bytes. The buffer is a
    // naturally aligned Darwin struct of that size, live throughout the call.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let n = unsafe {
        libc::proc_pidinfo(
            pid,
            PROC_PIDT_BSDINFOWITHUNIQID,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    if n != size {
        return None;
    }
    // SAFETY: full-size result, with only integer and byte-array fields.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let info = unsafe { info.assume_init() };
    (info.bsd.pbi_pid == pid as u32 && info.unique_id != 0).then_some(info)
}
