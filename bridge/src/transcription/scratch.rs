//! Recordings on disk, only for as long as a program reads them.

use super::{TranscribeError, WavAudio};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

const FOLDER: &str = "transcription-scratch";

/// Where every [`Scratch`] is cut, inside Build's own state folder.
#[derive(Debug, Clone)]
pub(super) struct ScratchRoot {
    path: PathBuf,
}

impl ScratchRoot {
    /// Removes what a bridge that was killed left behind.
    pub(super) fn open(state_root: &Path) -> Self {
        let path = state_root.join(FOLDER);
        let _ = fs::remove_dir_all(&path);
        Self { path }
    }

    pub(super) fn cut(&self) -> Result<Scratch, TranscribeError> {
        let path = self.path.join(uuid::Uuid::new_v4().simple().to_string());
        crate::private_dir::create_all(&path).map_err(|_| TranscribeError::Internal)?;
        Ok(Scratch { path })
    }
}

/// One owner-only folder, removed with everything in it when dropped. Drop it
/// after the program that uses it.
#[derive(Debug)]
pub(super) struct Scratch {
    path: PathBuf,
}

impl Scratch {
    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    /// Write `audio` here, readable by the owner alone.
    pub(super) fn write(&self, name: &str, audio: &WavAudio) -> Result<PathBuf, TranscribeError> {
        let path = self.path.join(name);
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .and_then(|mut file| file.write_all(audio.bytes()))
            .map_err(|_| TranscribeError::Internal)?;
        Ok(path)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn mode(path: &Path) -> u32 {
        fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn a_recording_is_the_owners_alone_and_goes_with_its_folder() {
        let state = tempfile::tempdir().unwrap();
        let scratch = ScratchRoot::open(state.path()).cut().unwrap();
        let audio = scratch.write("a.wav", &WavAudio::silence()).unwrap();
        assert_eq!(fs::read(&audio).unwrap(), WavAudio::silence().bytes());
        assert_eq!(mode(&audio), 0o600);
        assert_eq!(mode(scratch.path()), 0o700);

        let folder = scratch.path().to_owned();
        drop(scratch);
        assert!(!folder.exists());
    }

    #[test]
    fn opening_removes_what_a_killed_bridge_left() {
        let state = tempfile::tempdir().unwrap();
        let left = ScratchRoot::open(state.path()).cut().unwrap();
        left.write("a.wav", &WavAudio::silence()).unwrap();
        ScratchRoot::open(state.path());
        assert!(!left.path().exists());
    }
}
