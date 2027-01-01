//! Source refs that keep the objects of one suspension reachable from Git GC.
use super::{display, remote_tracking, run, run_with_input, Result, LONG_GIT, SHORT_GIT};
use crate::reclaim::Budget;
use git2::{ErrorCode, ObjectType, Oid, Reference, Repository};
use std::collections::BTreeSet;
use std::ffi::OsStr;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

pub(super) const ZERO: &str = "0000000000000000000000000000000000000000";

const REF_DIRECTORY: &str = "refs/build/suspension";
const PACKED_COMMITS: &str = "commits-";

fn pin_name(name: &[u8]) -> Option<(&str, &str)> {
    let (transaction, tip) = std::str::from_utf8(name)
        .ok()?
        .strip_prefix("refs/build/suspension/")?
        .split_once('/')?;
    if !canonical_uuid(transaction) {
        return None;
    }
    (tip.strip_prefix(PACKED_COMMITS).is_some_and(canonical_uuid)
        || (tip.len() == 40 && Oid::from_str(tip).is_ok()))
    .then_some((transaction, tip))
}

fn canonical_uuid(value: &str) -> bool {
    uuid::Uuid::parse_str(value).is_ok_and(|parsed| parsed.to_string() == value)
}

fn commit_message(transaction: &str) -> String {
    format!("Build suspension pins {transaction}\n")
}

pub(super) fn inherited(reference: &Reference<'_>) -> bool {
    let Some((_, tip)) = pin_name(reference.name_bytes()) else {
        return false;
    };
    let Some(target) = reference.target() else {
        return false;
    };
    if tip.starts_with(PACKED_COMMITS) {
        // The reserved name still identifies a copied pin after its object
        // has been garbage-collected in the source.
        true
    } else {
        Oid::from_str(tip).is_ok_and(|oid| oid == target)
    }
}

pub(crate) fn remove_inherited(repo: &Repository, path: &Path, budget: &Budget) -> Result<()> {
    use std::fmt::Write as _;
    let mut commands = String::new();
    for reference in repo
        .references_glob("refs/build/suspension/*")
        .map_err(display)?
    {
        budget
            .spend()
            .map_err(|_| "Inherited Git ref cleanup exceeded its budget.")?;
        let reference = reference.map_err(display)?;
        if inherited(&reference) {
            let (name, target) = (reference.name().unwrap(), reference.target().unwrap());
            writeln!(commands, "delete {name} {target}").expect("format String");
        }
    }
    if !commands.is_empty() {
        run_with_input(
            path,
            &[
                "update-ref".as_ref(),
                "--no-deref".as_ref(),
                "--stdin".as_ref(),
            ],
            budget,
            SHORT_GIT,
            commands.as_bytes(),
        )?;
    }
    Ok(())
}

pub(super) fn object_tips(repo: &Repository, head: Oid, budget: &Budget) -> Result<Vec<String>> {
    let mut tips = BTreeSet::from([head]);
    for reference in repo.references().map_err(display)? {
        let reference = reference.map_err(display)?;
        if !remote_tracking::is_remote_tracking(reference.name_bytes()) && !inherited(&reference) {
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
    let mut pending = vec![root.clone()];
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
                use std::os::unix::ffi::OsStrExt;
                let relative = path.strip_prefix(&root).map_err(display)?;
                if pin_name(relative.as_os_str().as_bytes()).is_none() {
                    read_log(&path, tips, budget)?;
                }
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
    pub(super) compact: Option<&'a str>,
}

enum AggregateMode {
    Install,
    Verify,
    Release,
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
        let mut direct = self.objects.iter().map(String::as_str).collect();
        if let Some(key) = self.compact {
            let (aggregate, other) = self.aggregate(Some(budget), AggregateMode::Install)?;
            self.create(&self.aggregate_name(key)?, aggregate, budget)?;
            direct = other;
        }
        for value in direct {
            let oid = Oid::from_str(value).map_err(display)?;
            self.create(&self.name(oid), oid, budget)?;
        }
        self.verify()
    }

    fn aggregate_name(&self, key: &str) -> Result<String> {
        if !canonical_uuid(key) {
            return Err("Invalid saved Git pin identity.".into());
        }
        Ok(format!(
            "{REF_DIRECTORY}/{}/{PACKED_COMMITS}{key}",
            self.transaction
        ))
    }

    /// Git traverses the parents when collecting garbage. Non-commit objects
    /// (including annotated tags themselves) need direct refs to retain their
    /// object identities. The deterministic commit binds its exact parent
    /// list and transaction to its OID.
    fn aggregate(&self, budget: Option<&Budget>, mode: AggregateMode) -> Result<(Oid, Vec<&str>)> {
        use std::fmt::Write as _;
        let store = self.repo.odb().map_err(display)?;
        let write = matches!(mode, AggregateMode::Install);
        let tree = write_if_missing(&store, ObjectType::Tree, b"", write)?;
        let mut commit = format!("tree {tree}\n");
        let mut direct = Vec::new();
        for value in self.objects {
            if let Some(budget) = budget {
                budget
                    .spend()
                    .map_err(|_| "Saving Git objects exceeded its budget.")?;
            }
            let oid = Oid::from_str(value).map_err(display)?;
            let kind = match store.read_header(oid) {
                Ok((_, kind)) => kind,
                // Commit tips are still reachable through the aggregate. A
                // direct object may have been collected after an earlier
                // cleanup removed its ref. It contributed no parent.
                Err(error)
                    if matches!(mode, AggregateMode::Release)
                        && error.code() == ErrorCode::NotFound
                        && self.target(&self.name(oid))?.is_none() =>
                {
                    continue;
                }
                Err(error) => return Err(display(error)),
            };
            if kind == ObjectType::Commit {
                writeln!(commit, "parent {oid}").expect("format String");
            } else {
                direct.push(value.as_str());
            }
        }
        commit.push_str("author Build <suspension@build.ing> 0 +0000\ncommitter Build <suspension@build.ing> 0 +0000\n\n");
        commit.push_str(&commit_message(self.transaction));
        let oid = write_if_missing(&store, ObjectType::Commit, commit.as_bytes(), write)?;
        Ok((oid, direct))
    }

    fn create(&self, name: &str, oid: Oid, budget: &Budget) -> Result<()> {
        if self.target(name)? == Some(oid) {
            return Ok(());
        }
        let oid = oid.to_string();
        run(
            self.source,
            &[
                "update-ref".as_ref(),
                "--no-deref".as_ref(),
                name.as_ref(),
                oid.as_ref(),
                ZERO.as_ref(),
            ],
            Some(budget),
            SHORT_GIT,
        )?;
        Ok(())
    }

    pub(super) fn verify(&self) -> Result<()> {
        let mut direct = self.objects.iter().map(String::as_str).collect();
        if let Some(key) = self.compact {
            let (aggregate, other) = self.aggregate(None, AggregateMode::Verify)?;
            self.verify_ref(&self.aggregate_name(key)?, aggregate)?;
            direct = other;
        }
        for value in direct {
            let oid = Oid::from_str(value).map_err(display)?;
            self.verify_ref(&self.name(oid), oid)?;
        }
        Ok(())
    }

    fn verify_ref(&self, name: &str, oid: Oid) -> Result<()> {
        if self.target(name)? != Some(oid) || !self.repo.odb().map_err(display)?.exists(oid) {
            return Err(format!(
                "Build's saved Git object {oid} is missing. Restore the suspension refs and retry."
            ));
        }
        Ok(())
    }

    pub(super) fn release(&self, budget: &Budget) -> Result<()> {
        if let Some(key) = self.compact {
            let name = self.aggregate_name(key)?;
            // The aggregate is installed first and released last. If it was
            // never installed, no direct refs could have been installed yet.
            if self.target(&name)?.is_none() {
                return Ok(());
            }
            let (aggregate, other) = self.aggregate(Some(budget), AggregateMode::Release)?;
            self.release_direct(other.into_iter(), budget)?;
            return self.delete(&name, aggregate, budget);
        }
        self.release_direct(self.objects.iter().map(String::as_str), budget)
    }

    fn release_direct<'a>(
        &self,
        direct: impl Iterator<Item = &'a str>,
        budget: &Budget,
    ) -> Result<()> {
        for value in direct {
            let oid = Oid::from_str(value).map_err(display)?;
            self.delete(&self.name(oid), oid, budget)?;
        }
        Ok(())
    }

    fn delete(&self, name: &str, oid: Oid, budget: &Budget) -> Result<()> {
        if self.target(name)? != Some(oid) {
            return Ok(());
        }
        let oid = oid.to_string();
        run(
            self.source,
            &[
                "update-ref".as_ref(),
                "--no-deref".as_ref(),
                "-d".as_ref(),
                name.as_ref(),
                oid.as_ref(),
            ],
            Some(budget),
            SHORT_GIT,
        )?;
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

fn write_if_missing(
    store: &git2::Odb<'_>,
    kind: ObjectType,
    bytes: &[u8],
    write: bool,
) -> Result<Oid> {
    let oid = Oid::hash_object(kind, bytes).map_err(display)?;
    // A resumed --local clone may share these loose objects. Writing them
    // again refreshes their ctime in the staged clone, outside our inventory.
    if write && !store.exists(oid) {
        store.write(kind, bytes).map_err(display)?;
    }
    Ok(oid)
}

#[cfg(test)]
#[test]
fn suspension_retries_pin_cleanup_after_a_tag_object_was_collected() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = Repository::init(tmp.path()).unwrap();
    let tree = repo
        .find_tree(repo.treebuilder(None).unwrap().write().unwrap())
        .unwrap();
    let signature =
        git2::Signature::new("Build", "test@build.ing", &git2::Time::new(0, 0)).unwrap();
    let commit = repo
        .commit(None, &signature, &signature, "saved commit", &tree, &[])
        .unwrap();
    let store = repo.odb().unwrap();
    let tag = store.write(
        ObjectType::Tag,
        format!("object {commit}\ntype commit\ntag saved\ntagger Build <test@build.ing> 0 +0000\n\nsaved tag\n").as_bytes(),
    ).unwrap();
    let budget = crate::reclaim::ReclaimPolicy::default().budget(Default::default());
    let key = uuid::Uuid::new_v4().to_string();
    let transaction = uuid::Uuid::new_v4().to_string();
    let pins = Pins {
        repo: &repo,
        source: tmp.path(),
        transaction: &transaction,
        objects: &[commit.to_string(), tag.to_string()],
        compact: Some(&key),
    };
    pins.install(tmp.path(), &budget).unwrap();
    let aggregate = pins.aggregate_name(&key).unwrap();
    assert!(pins.target(&aggregate).unwrap().is_some());

    // A previous cleanup removed the direct tag ref but left the aggregate.
    // Delete the now-unreachable loose object to model Git pruning it.
    pins.delete(&pins.name(tag), tag, &budget).unwrap();
    let tag = tag.to_string();
    fs::remove_file(repo.path().join("objects").join(&tag[..2]).join(&tag[2..])).unwrap();
    assert!(!store.exists(Oid::from_str(&tag).unwrap()));
    pins.release(&budget).unwrap();
    assert!(pins.target(&aggregate).unwrap().is_none());
}
