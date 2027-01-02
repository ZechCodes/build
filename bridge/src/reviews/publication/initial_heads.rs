//! Expected checkout and source refs for initial review publication.

use super::ReviewBranchBinding;
use std::fs::OpenOptions;
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;

pub(crate) struct InitialHeads<'a> {
    binding: &'a ReviewBranchBinding,
    working: git2::Repository,
    source: git2::Repository,
    head: git2::Oid,
    base: git2::Oid,
}

impl<'a> InitialHeads<'a> {
    pub(crate) fn open(binding: &'a ReviewBranchBinding, base: &str) -> Result<Self, String> {
        let git_error = |error: git2::Error| error.to_string();
        Ok(Self {
            binding,
            source: git2::Repository::open(&binding.source_repository).map_err(git_error)?,
            working: git2::Repository::open(&binding.working_repository).map_err(git_error)?,
            head: git2::Oid::from_str(&binding.initial_head).map_err(git_error)?,
            base: git2::Oid::from_str(base).map_err(git_error)?,
        })
    }

    pub(crate) fn verify(&self) -> Result<(), String> {
        let source = self
            .source
            .find_reference(&self.binding.base_branch_ref)
            .and_then(|reference| reference.peel_to_commit());
        if source.map(|commit| commit.id()).ok() != Some(self.base) {
            return Err(base_changed(&self.binding.directory_id));
        }
        let checkout = self.working.find_reference("HEAD");
        if checkout
            .as_ref()
            .ok()
            .and_then(git2::Reference::symbolic_target)
            != Some(&self.binding.dedicated_branch_ref)
            || self
                .working
                .refname_to_id(&self.binding.dedicated_branch_ref)
                .ok()
                != Some(self.head)
        {
            return Err(head_changed(&self.binding.directory_id));
        }
        Ok(())
    }

    pub(crate) fn metadata_check(&self) -> Result<Option<LooseInitialHeads<'_>>, String> {
        let checks = LooseInitialHeads {
            directory: &self.binding.directory_id,
            source: RefFile {
                path: self.source.commondir().join(&self.binding.base_branch_ref),
                expected: self.base.to_string(),
            },
            head: RefFile {
                path: self.working.path().join("HEAD"),
                expected: format!("ref: {}", self.binding.dedicated_branch_ref),
            },
            dedicated: RefFile {
                path: self
                    .working
                    .commondir()
                    .join(&self.binding.dedicated_branch_ref),
                expected: self.head.to_string(),
            },
        };
        if checks.verify().is_ok() {
            return Ok(Some(checks));
        }
        // Packed or indirect refs get the full Git check before SQLite
        // admission. The writer only performs bounded reads of known files.
        self.verify()?;
        Ok(None)
    }
}

pub(crate) struct LooseInitialHeads<'a> {
    directory: &'a str,
    source: RefFile,
    head: RefFile,
    dedicated: RefFile,
}

impl LooseInitialHeads<'_> {
    pub(crate) fn verify(&self) -> Result<(), String> {
        if !self.source.matches() {
            return Err(base_changed(self.directory));
        }
        if !self.head.matches() || !self.dedicated.matches() {
            return Err(head_changed(self.directory));
        }
        Ok(())
    }
}

struct RefFile {
    path: PathBuf,
    expected: String,
}

impl RefFile {
    fn matches(&self) -> bool {
        let Ok(file) = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&self.path)
        else {
            return false;
        };
        if !file.metadata().is_ok_and(|metadata| metadata.is_file()) {
            return false;
        }
        let limit = self.expected.len() + 2;
        let mut bytes = Vec::with_capacity(limit);
        file.take(limit as u64).read_to_end(&mut bytes).is_ok()
            && bytes.strip_suffix(b"\n").unwrap_or(&bytes) == self.expected.as_bytes()
    }
}

fn base_changed(directory: &str) -> String {
    format!("stale: review source base changed: {directory}")
}

fn head_changed(directory: &str) -> String {
    format!("stale: review working branch or expected head changed: {directory}")
}
