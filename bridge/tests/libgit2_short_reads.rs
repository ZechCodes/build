//! libgit2 when an agent cuts a pack short while it is being read (#901).
//!
//! Both patches are inside libgit2, out of reach of its public API. So this
//! binary supplies the `read` and `pread` that libgit2's C code links to,
//! including glibc's fortified variants, and looks at the window cache's own
//! counter.
#![cfg(target_os = "linux")]

use std::cell::Cell;
use std::ffi::{c_int, c_long, c_void};
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, PoisonError};

const PACK_HEADER: usize = 12;
const PACK_TRAILER: usize = 20;

thread_local! {
    /// Reads of this many bytes end halfway, as at the end of a cut file.
    static CUT: Cell<usize> = const { Cell::new(0) };
}

/// What a read of `count` bytes reports. `syscall` does the read.
///
/// The half that is cut short still fills the whole buffer. That stands for
/// whatever a short read leaves in the rest, here the bytes that would let a
/// missing check pass. The read for the other half touches nothing.
fn cut(count: usize, syscall: impl FnOnce() -> c_long) -> isize {
    let half = CUT.get() / 2;
    if half > 0 && count == half {
        return 0;
    }
    let result = syscall() as isize;
    if half > 0 && count == CUT.get() && result > 0 {
        half as isize
    } else {
        result
    }
}

#[no_mangle]
unsafe extern "C" fn read(fd: c_int, buffer: *mut c_void, count: usize) -> isize {
    // SAFETY: the caller's arguments, passed on unchanged.
    cut(count, || unsafe {
        libc::syscall(libc::SYS_read, fd, buffer, count)
    })
}

#[no_mangle]
unsafe extern "C" fn pread(fd: c_int, buffer: *mut c_void, count: usize, offset: i64) -> isize {
    // SAFETY: the caller's arguments, passed on unchanged.
    cut(count, || unsafe {
        libc::syscall(libc::SYS_pread64, fd, buffer, count, offset)
    })
}

// With _FORTIFY_SOURCE, glibc can emit calls to these symbols when the C
// caller's buffer size is known but its requested length is dynamic.
#[cfg(target_env = "gnu")]
fn check_buffer(count: usize, buffer_len: usize) {
    extern "C" {
        fn __chk_fail() -> !;
    }
    if count > buffer_len {
        // SAFETY: glibc's fortification failure handler takes no arguments.
        unsafe { __chk_fail() }
    }
}

#[cfg(target_env = "gnu")]
#[no_mangle]
unsafe extern "C" fn __read_chk(
    fd: c_int,
    buffer: *mut c_void,
    count: usize,
    buffer_len: usize,
) -> isize {
    check_buffer(count, buffer_len);
    // SAFETY: validated the bound before forwarding the caller's arguments.
    unsafe { read(fd, buffer, count) }
}

#[cfg(target_env = "gnu")]
#[no_mangle]
unsafe extern "C" fn __pread_chk(
    fd: c_int,
    buffer: *mut c_void,
    count: usize,
    offset: i64,
    buffer_len: usize,
) -> isize {
    check_buffer(count, buffer_len);
    // SAFETY: validated the bound before forwarding the caller's arguments.
    unsafe { pread(fd, buffer, count, offset) }
}

extern "C" {
    /// `git_mwindow_ctl`, whose first field is the bytes held in windows.
    #[link_name = "git_mwindow__mem_ctl"]
    static MAPPED: usize;
}

/// A repository with everything in one pack, and the lock that keeps the
/// other test out of the process-wide window cache.
struct Packed {
    _alone: MutexGuard<'static, ()>,
    root: tempfile::TempDir,
    commit: git2::Oid,
    blob: git2::Oid,
}

impl Packed {
    fn new() -> Self {
        static ALONE: Mutex<()> = Mutex::new(());
        let alone = ALONE.lock().unwrap_or_else(PoisonError::into_inner);
        let root = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(root.path()).unwrap();
        // Too random to compress, so the blob spans several windows.
        let mut state = 1u32;
        let noise: Vec<u8> = std::iter::repeat_with(|| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (state >> 24) as u8
        })
        .take(256 * 1024)
        .collect();
        let blob = repo.blob(&noise).unwrap();
        let mut tree = repo.treebuilder(None).unwrap();
        tree.insert("noise", blob, 0o100644).unwrap();
        let tree = repo.find_tree(tree.write().unwrap()).unwrap();
        let author = git2::Signature::now("Test", "test@example.invalid").unwrap();
        let commit = repo
            .commit(None, &author, &author, "noise", &tree, &[])
            .unwrap();

        let mut pack = repo.packbuilder().unwrap();
        pack.insert_commit(commit).unwrap();
        let objects = repo.path().join("objects");
        pack.write(&objects.join("pack"), 0o644).unwrap();
        for id in [commit, tree.id(), blob] {
            let id = id.to_string();
            fs::remove_file(objects.join(&id[..2]).join(&id[2..])).unwrap();
        }
        Self {
            _alone: alone,
            root,
            commit,
            blob,
        }
    }

    fn open(&self) -> git2::Repository {
        git2::Repository::open(self.root.path()).unwrap()
    }

    fn pack(&self) -> PathBuf {
        fs::read_dir(self.root.path().join(".git/objects/pack"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| {
                path.extension()
                    .is_some_and(|extension| extension == "pack")
            })
            .unwrap()
    }
}

fn opens_with_cut(count: usize) -> bool {
    let packed = Packed::new();
    let repo = packed.open();
    CUT.set(count);
    let opened = repo.find_commit(packed.commit).is_ok();
    CUT.set(0);
    opened
}

#[test]
fn a_whole_pack_opens() {
    assert!(opens_with_cut(0));
}

#[test]
fn a_pack_cut_inside_its_header_is_refused() {
    assert!(!opens_with_cut(PACK_HEADER));
}

#[test]
fn a_pack_cut_inside_its_trailer_is_refused() {
    assert!(!opens_with_cut(PACK_TRAILER));
}

#[test]
fn a_window_that_cannot_be_read_gives_its_space_back() {
    let packed = Packed::new();
    let repo = packed.open();
    repo.find_commit(packed.commit).unwrap();
    fs::File::options()
        .write(true)
        .open(packed.pack())
        .unwrap()
        .set_len(1024)
        .unwrap();
    assert!(repo.find_blob(packed.blob).is_err());
    drop(repo);
    // SAFETY: libgit2 changes this only while a window opens or closes, and
    // every repository in this process is closed.
    assert_eq!(unsafe { MAPPED }, 0, "bytes held by no window");
}
