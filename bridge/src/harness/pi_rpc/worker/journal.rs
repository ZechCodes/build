//! Pi's command ID correlates a reply but does not enter session history.
//! Fence dispatch separately, so a crash between the write and the native
//! receipt leads to explicit uncertainty instead of rerunning work.

use std::fs::File;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};

use rustix::fs::{Mode, OFlags};
use sha2::{Digest, Sha256};

use super::Error;
use crate::resume::disk::{Disk, RealDisk};

const DISPATCHED: u8 = b'D';
const SEEN: u8 = b'S';

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Receipt {
    Dispatched,
    Seen,
}

pub(super) struct Operation {
    path: PathBuf,
}

impl Operation {
    pub(super) fn for_session(directory: &Path, id: &str) -> Self {
        let digest = Sha256::digest(id.as_bytes());
        Self {
            path: directory.join(format!("operation-{digest:x}")),
        }
    }

    pub(super) fn read(&self) -> Result<Option<Receipt>, Error> {
        let open = rustix::fs::open(
            &self.path,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        );
        let file = match open.map(File::from).map_err(std::io::Error::from) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(Error::DeliveryJournal),
        };
        if !file
            .metadata()
            .is_ok_and(|metadata| metadata.is_file() && metadata.len() == 1)
        {
            return Err(Error::DeliveryJournal);
        }
        let mut state = [0; 1];
        (&file).read_exact(&mut state).map_err(storage)?;
        match state[0] {
            DISPATCHED => Ok(Some(Receipt::Dispatched)),
            SEEN => Ok(Some(Receipt::Seen)),
            _ => Err(Error::DeliveryJournal),
        }
    }

    pub(super) fn reserve(&self) -> Result<(), Error> {
        let file = self.stage(DISPATCHED)?;
        file.persist_noclobber(&self.path)
            .map_err(|_| Error::DeliveryJournal)?;
        self.sync()
    }

    pub(super) fn mark_seen(&self) -> Result<(), Error> {
        let file = self.stage(SEEN)?;
        file.persist(&self.path)
            .map_err(|_| Error::DeliveryJournal)?;
        self.sync()
    }

    pub(super) fn reject(&self) -> Result<(), Error> {
        crate::resume::disk::remove(&RealDisk, &self.path).map_err(|_| Error::DeliveryJournal)
    }

    fn stage(&self, state: u8) -> Result<tempfile::NamedTempFile, Error> {
        let mut file = tempfile::NamedTempFile::new_in(self.directory()).map_err(storage)?;
        file.write_all(&[state]).map_err(storage)?;
        file.as_file().sync_all().map_err(storage)?;
        Ok(file)
    }

    fn sync(&self) -> Result<(), Error> {
        RealDisk.sync_dir(self.directory()).map_err(storage)
    }

    fn directory(&self) -> &Path {
        self.path
            .parent()
            .expect("operation journal has a session directory")
    }
}

fn storage(_: std::io::Error) -> Error {
    Error::DeliveryJournal
}
