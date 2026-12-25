//! Takes the engine's two files out of its checked archive, and nothing else.

use super::release::Member;
use bzip2::read::BzDecoder;
use std::fs::{File, OpenOptions};
use std::io::{self, BufReader, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

/// Write each of `members` into `folder` under its own fixed name. Entries
/// that are not wanted are never written, so none can name a place outside it.
pub(super) fn unpack(archive: &Path, members: &[Member], folder: &Path) -> io::Result<()> {
    let decoder = BzDecoder::new(BufReader::new(File::open(archive)?));
    let mut archive = tar::Archive::new(decoder);
    let mut missing = members.to_vec();
    for entry in archive.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        let Some(found) = missing.iter().position(|it| Path::new(it.path) == path) else {
            continue;
        };
        let member = missing.swap_remove(found);
        if !entry.header().entry_type().is_file() || entry.size() != member.bytes {
            return Err(unexpected(
                "the engine's archive does not hold what it should",
            ));
        }
        write(&mut entry, &folder.join(member.name))?;
        if missing.is_empty() {
            return Ok(());
        }
    }
    Err(unexpected("the engine's archive is missing a file"))
}

fn write(entry: &mut impl Read, path: &Path) -> io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o700)
        .open(path)?;
    io::copy(entry, &mut file)?;
    file.sync_all()
}

fn unexpected(reason: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason)
}

#[cfg(test)]
mod tests {
    use super::super::fixture::tarball;
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    const PROGRAM: Member = Member {
        path: "engine/bin/program",
        name: "program",
        bytes: 3,
    };

    fn unpacked(archive: &[u8]) -> (tempfile::TempDir, io::Result<()>) {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("out");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(dir.path().join("archive"), archive).unwrap();
        let result = unpack(&dir.path().join("archive"), &[PROGRAM], &folder);
        (dir, result)
    }

    fn names(dir: &tempfile::TempDir) -> Vec<String> {
        std::fs::read_dir(dir.path().join("out"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect()
    }

    #[test]
    fn only_the_named_files_are_written() {
        let (dir, result) = unpacked(&tarball(&[
            ("engine/lib/other", b"no"),
            ("engine/bin/program", b"yes"),
        ]));
        result.unwrap();
        assert_eq!(names(&dir), ["program"]);
        let program = dir.path().join("out/program");
        assert_eq!(std::fs::read(&program).unwrap(), b"yes");
        let mode = std::fs::metadata(&program).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
    }

    #[test]
    fn entries_that_climb_out_are_never_written() {
        let mut header = tar::Header::new_gnu();
        header.set_size(4);
        header.set_mode(0o755);
        let climbing = b"../../escaped";
        header.as_old_mut().name[..climbing.len()].copy_from_slice(climbing);
        header.set_cksum();
        let mut tar = tar::Builder::new(Vec::new());
        tar.append(&header, &b"evil"[..]).unwrap();
        let archive = super::super::fixture::compressed(&tar.into_inner().unwrap());
        let (dir, result) = unpacked(&archive);
        assert!(result.is_err());
        assert!(names(&dir).is_empty());
        assert!(!dir.path().join("escaped").exists());
    }

    #[test]
    fn a_link_a_wrong_size_a_missing_file_and_a_broken_archive_are_refused() {
        let mut link = tar::Header::new_gnu();
        link.set_entry_type(tar::EntryType::Symlink);
        link.set_size(0);
        let mut tar = tar::Builder::new(Vec::new());
        tar.append_link(&mut link, PROGRAM.path, "/bin/sh").unwrap();
        let linked = super::super::fixture::compressed(&tar.into_inner().unwrap());
        for archive in [
            linked,
            tarball(&[("engine/bin/program", b"four")]),
            tarball(&[("engine/bin/else", b"yes")]),
            b"not an archive".to_vec(),
        ] {
            let (dir, result) = unpacked(&archive);
            assert!(result.is_err());
            assert!(names(&dir).is_empty());
        }
    }
}
