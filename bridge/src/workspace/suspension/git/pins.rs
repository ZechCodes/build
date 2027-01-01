//! Source refs that keep the objects of one suspension reachable from Git GC.
use super::{display, remote_tracking, run, Result, LONG_GIT, SHORT_GIT};
use crate::reclaim::Budget;
use git2::{ErrorCode, Oid, Repository};
use std::collections::BTreeSet;
use std::ffi::OsStr;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

pub(super) const ZERO: &str = "0000000000000000000000000000000000000000";

const REF_DIRECTORY: &str = "refs/build/suspension";

pub(super) fn object_tips(repo: &Repository, head: Oid, budget: &Budget) -> Result<Vec<String>> {
    let mut tips = BTreeSet::from([head]);
    for reference in repo.references().map_err(display)? {
        let reference = reference.map_err(display)?;
        if !remote_tracking::is_remote_tracking(reference.name_bytes()) {
            tips.extend(reference.target());
        }
    }
    let mut reflog_tips = BTreeSet::new();
    read_logs(repo.path().join("logs"), &mut reflog_tips, budget)?;
    // ORIG_HEAD can name a local recovery commit even without a reflog.
    reflog_tips.extend(
        repo.find_reference("ORIG_HEAD")
            .ok()
            .and_then(|entry| entry.target()),
    );
    // Git can leave expired entries pointing at already-pruned objects.
    // Preserve every local recovery tip that still exists in this clone.
    let objects = repo.odb().map_err(display)?;
    tips.extend(reflog_tips.into_iter().filter(|oid| objects.exists(*oid)));
    Ok(tips.into_iter().map(|oid| oid.to_string()).collect())
}

fn read_logs(root: PathBuf, tips: &mut BTreeSet<Oid>, budget: &Budget) -> Result<()> {
    match root.symlink_metadata() {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Ok(info) if info.is_dir() => {}
        _ => return Err("Private Git reflogs are not in a readable directory. Restore the original logs before suspending.".into()),
    }
    let remote_logs = root.join(remote_tracking::REF_DIRECTORY);
    let mut pending = vec![root];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(dir).map_err(display)? {
            budget
                .spend()
                .map_err(|_| "Git reflog inspection exceeded its budget.")?;
            let entry = entry.map_err(display)?;
            let path = entry.path();
            let kind = entry.file_type().map_err(display)?;
            if path == remote_logs && kind.is_dir() {
                continue;
            }
            if kind.is_dir() {
                pending.push(path);
            } else if kind.is_file() {
                read_log(&path, tips, budget)?;
            } else {
                return Err("A private Git reflog is not a regular file. Restore the original logs before suspending.".into());
            }
        }
    }
    Ok(())
}

fn read_log(path: &Path, tips: &mut BTreeSet<Oid>, budget: &Budget) -> Result<()> {
    let mut reader = BufReader::new(fs::File::open(path).map_err(display)?);
    let mut entry = Vec::new();
    while reader.read_until(b'\n', &mut entry).map_err(display)? != 0 {
        budget
            .spend()
            .map_err(|_| "Git reflog inspection exceeded its budget.")?;
        for field in entry.split(|byte| *byte == b' ').take(2) {
            let value = std::str::from_utf8(field).map_err(display)?;
            let oid = Oid::from_str(value).map_err(display)?;
            if !oid.is_zero() {
                tips.insert(oid);
            }
        }
        entry.clear();
    }
    Ok(())
}

pub(super) struct Pins<'a> {
    pub(super) repo: &'a Repository,
    pub(super) source: &'a Path,
    pub(super) transaction: &'a str,
    pub(super) objects: &'a [String],
}

impl Pins<'_> {
    pub(super) fn install(&self, local: &Path, budget: &Budget) -> Result<()> {
        let store = self.repo.odb().map_err(display)?;
        let missing = self
            .objects
            .iter()
            .filter_map(|value| match Oid::from_str(value).map_err(display) {
                Ok(oid) if store.exists(oid) => None,
                result => Some(result.map(|_| value.as_str())),
            })
            .collect::<Result<Vec<_>>>()?;
        for chunk in missing.chunks(128) {
            // Unpacking into the source refreshes existing loose objects.
            // A local clone may share those inodes with the staged checkout.
            let mut args = vec![
                "-c".as_ref(),
                "protocol.version=2".as_ref(),
                "-c".as_ref(),
                "fetch.unpackLimit=1".as_ref(),
                "fetch".as_ref(),
                "--no-tags".as_ref(),
                "--no-write-fetch-head".as_ref(),
                "--no-recurse-submodules".as_ref(),
                "--".as_ref(),
                local.as_os_str(),
            ];
            args.extend(chunk.iter().map(OsStr::new));
            run(self.source, &args, Some(budget), LONG_GIT)?;
        }
        for value in self.objects {
            let oid = Oid::from_str(value).map_err(display)?;
            let name = self.name(oid);
            if self.target(&name)? == Some(oid) {
                continue;
            }
            run(
                self.source,
                &[
                    "update-ref".as_ref(),
                    "--no-deref".as_ref(),
                    name.as_ref(),
                    value.as_ref(),
                    ZERO.as_ref(),
                ],
                Some(budget),
                SHORT_GIT,
            )?;
        }
        self.verify()
    }

    pub(super) fn verify(&self) -> Result<()> {
        let store = self.repo.odb().map_err(display)?;
        for value in self.objects {
            let oid = Oid::from_str(value).map_err(display)?;
            if self.target(&self.name(oid))? != Some(oid) || !store.exists(oid) {
                return Err(format!("Build's saved Git object {oid} is missing. Restore the suspension refs and retry."));
            }
        }
        Ok(())
    }

    pub(super) fn release(&self, budget: &Budget) -> Result<()> {
        for value in self.objects {
            let oid = Oid::from_str(value).map_err(display)?;
            let name = self.name(oid);
            if self.target(&name)? != Some(oid) {
                continue;
            }
            run(
                self.source,
                &[
                    "update-ref".as_ref(),
                    "--no-deref".as_ref(),
                    "-d".as_ref(),
                    name.as_ref(),
                    value.as_ref(),
                ],
                Some(budget),
                SHORT_GIT,
            )?;
        }
        Ok(())
    }

    fn name(&self, oid: Oid) -> String {
        format!("{REF_DIRECTORY}/{}/{oid}", self.transaction)
    }

    fn target(&self, name: &str) -> Result<Option<Oid>> {
        match self.repo.find_reference(name) {
            Ok(reference) => Ok(reference.target()),
            Err(error) if error.code() == ErrorCode::NotFound => Ok(None),
            Err(error) => Err(display(error)),
        }
    }
}
