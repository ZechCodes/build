//! Authenticate the connector before handing the socket to the scoped server.
//! The placement gate can still be /bin/sh when we capture its identity.
//! Its kernel unique ID survives exec. Its executable must be the bridge
//! by the time the proxy connects.

use std::ffi::OsStr;
use std::fs::{self, Metadata};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::{Path, PathBuf};

use tokio::net::{UnixListener, UnixStream};

use crate::harness::child_process::mac_identity::process_info;

#[derive(Clone, Copy, PartialEq, Eq)]
struct FileId(u64, u64);

impl FileId {
    fn from_metadata(metadata: &Metadata) -> Self {
        Self(metadata.dev(), metadata.ino())
    }

    fn read(path: &Path) -> Option<Self> {
        let metadata = fs::metadata(path).ok()?;
        metadata.is_file().then(|| Self::from_metadata(&metadata))
    }

    fn socket(path: &Path) -> Option<Self> {
        let metadata = fs::symlink_metadata(path).ok()?;
        metadata
            .file_type()
            .is_socket()
            .then(|| Self::from_metadata(&metadata))
    }
}

#[derive(Clone)]
pub(in crate::harness::pi_rpc) struct PeerFiles {
    socket: PathBuf,
    bound: FileId,
    bridge: FileId,
    pi: FileId,
}

impl PeerFiles {
    pub(in crate::harness::pi_rpc) fn pin(
        listener: &UnixListener,
        bridge: &Path,
        pi: &Path,
    ) -> Option<Self> {
        let socket = listener.local_addr().ok()?.as_pathname()?.to_owned();
        Some(Self {
            bound: FileId::socket(&socket)?,
            socket,
            bridge: FileId::read(bridge)?,
            pi: FileId::read(pi)?,
        })
    }
}

#[derive(Clone)]
pub(super) struct Launch {
    files: PeerFiles,
    supervisor: u32,
    supervisor_id: u64,
}

impl Launch {
    pub(super) fn pin(files: PeerFiles, supervisor: u32) -> Option<Self> {
        let child = process(supervisor)?;
        (child.parent_pid == std::process::id()).then_some(Self {
            files,
            supervisor,
            supervisor_id: child.id,
        })
    }

    pub(super) fn belongs_to_pi(&self, peer: &UnixStream) -> bool {
        if !same_user(peer, rustix::process::geteuid().as_raw()) {
            return false;
        }
        let Some(token) = peer_token(peer) else {
            return false;
        };
        self.matches_token(token)
            && FileId::socket(&self.files.socket) == Some(self.files.bound)
            && peer_token(peer) == Some(token)
    }

    fn matches_token(&self, token: [u32; 8]) -> bool {
        let Some(proxy) = process(token[5]) else {
            return false;
        };
        proxy.version == token[7]
            && proxy.uid == token[1]
            && proxy.uid == rustix::process::geteuid().as_raw()
            && self.matches_tree(proxy)
    }

    fn matches_tree(&self, proxy: Process) -> bool {
        let Some(pi) = proxy.parent() else {
            return false;
        };
        let Some(supervisor) = pi.parent() else {
            return false;
        };
        supervisor.pid == self.supervisor
            && supervisor.id == self.supervisor_id
            && supervisor.parent_pid == std::process::id()
            && proxy.uuid == supervisor.uuid
            && proxy.executable() == Some(self.files.bridge)
            && pi.executable() == Some(self.files.pi)
            && supervisor.executable() == Some(self.files.bridge)
            // Bracket the path queries with full live generation checks.
            && process(supervisor.pid) == Some(supervisor)
            && process(pi.pid) == Some(pi)
            && process(proxy.pid) == Some(proxy)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Process {
    pid: u32,
    parent_pid: u32,
    id: u64,
    parent_id: u64,
    version: u32,
    uid: u32,
    uuid: [u8; 16],
}

fn process(pid: u32) -> Option<Process> {
    let info = process_info(i32::try_from(pid).ok()?)?;
    Some(Process {
        pid,
        parent_pid: info.bsd.pbi_ppid,
        id: info.unique_id,
        parent_id: info.parent_id,
        version: info.version,
        uid: info.bsd.pbi_uid,
        uuid: info.uuid,
    })
}

impl Process {
    fn parent(self) -> Option<Self> {
        process(self.parent_pid).filter(|parent| parent.id == self.parent_id)
    }

    fn executable(self) -> Option<FileId> {
        let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: proc_pidpath writes at most the length of this live array.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let n = unsafe {
            libc::proc_pidpath(self.pid as i32, path.as_mut_ptr().cast(), path.len() as u32)
        };
        let bytes = path.get(..usize::try_from(n).ok()?)?;
        FileId::read(Path::new(OsStr::from_bytes(bytes)))
    }
}

fn same_user(peer: &UnixStream, expected: libc::uid_t) -> bool {
    let (mut uid, mut gid) = (0, 0);
    // SAFETY: peer owns the descriptor and both output pointers are valid.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let result = unsafe { libc::getpeereid(peer.as_raw_fd(), &mut uid, &mut gid) };
    result == 0 && uid == expected
}

// Darwin audit_token_t contains eight 32-bit words, including effective UID,
// PID and PID version at indices 1, 5 and 7. Reject short and stale results.
fn peer_token(peer: &UnixStream) -> Option<[u32; 8]> {
    let mut token = [0u32; 8];
    let size = std::mem::size_of_val(&token) as libc::socklen_t;
    let mut len = size;
    // SAFETY: peer owns the descriptor. The output buffer is exactly len
    // bytes long and both it and len remain writable for the entire call.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let result = unsafe {
        libc::getsockopt(
            peer.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERTOKEN,
            token.as_mut_ptr().cast(),
            &mut len,
        )
    };
    (result == 0 && len == size).then_some(token)
}

#[cfg(test)]
mod tests;
