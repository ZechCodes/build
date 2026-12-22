use super::refs::{remove_expected_reference, remove_observed_reference};
use crate::git_fixture::{git_command, git_in, init_repo};
use std::fs;
use std::path::{Path, PathBuf};

const REFERENCE: &str = "refs/heads/review/1-shadowed";
const UNRELATED: &str = "refs/heads/review/2-unrelated";

/// A review branch packed at one commit and then moved by native Git, which
/// leaves the outdated `packed-refs` entry behind the newer loose ref.
struct ShadowedReference {
    _home: tempfile::TempDir,
    repository: git2::Repository,
    packed: git2::Oid,
    loose: git2::Oid,
}

impl ShadowedReference {
    fn advanced() -> Self {
        Self::moved_by(&["commit", "--allow-empty", "-m", "next"])
    }

    fn rewritten() -> Self {
        Self::moved_by(&["commit", "--amend", "--allow-empty", "-m", "rewritten"])
    }

    fn moved_by(change: &[&str]) -> Self {
        let (home, source) = init_repo();
        git_in(&source, &["commit", "--allow-empty", "-m", "packed"]);
        git_in(&source, &["update-ref", REFERENCE, "HEAD"]);
        git_in(&source, &["update-ref", UNRELATED, "HEAD"]);
        git_in(&source, &["pack-refs", "--all"]);
        let packed = head(&source);
        git_in(&source, change);
        git_in(&source, &["update-ref", REFERENCE, "HEAD"]);
        let loose = head(&source);
        let repository = git2::Repository::open(&source).unwrap();
        assert_ne!(packed, loose);
        let shadowed = Self {
            _home: home,
            repository,
            packed,
            loose,
        };
        assert!(shadowed
            .packed_refs()
            .contains(&format!("{packed} {REFERENCE}\n")));
        assert_eq!(shadowed.resolved(REFERENCE), Some(loose));
        shadowed
    }

    fn loose_path(&self) -> PathBuf {
        self.repository.commondir().join(REFERENCE)
    }

    fn packed_refs(&self) -> String {
        fs::read_to_string(self.repository.commondir().join("packed-refs")).unwrap()
    }

    /// What native Git resolves, without this process's libgit2 ref cache.
    fn resolved(&self, reference: &str) -> Option<git2::Oid> {
        let output = git_command(
            self.repository.commondir(),
            &["rev-parse", "--verify", "--quiet", reference],
        )
        .output()
        .unwrap();
        output
            .status
            .success()
            .then(|| parse_oid(&String::from_utf8(output.stdout).unwrap()))
    }
}

fn head(repository: &Path) -> git2::Oid {
    git2::Repository::open(repository)
        .unwrap()
        .head()
        .unwrap()
        .target()
        .unwrap()
}

fn parse_oid(text: &str) -> git2::Oid {
    git2::Oid::from_str(text.trim()).unwrap()
}

#[test]
fn observed_removal_discards_the_outdated_packed_entry_with_the_loose_ref() {
    for shadowed in [
        ShadowedReference::advanced(),
        ShadowedReference::rewritten(),
    ] {
        let kept: String = shadowed
            .packed_refs()
            .split_inclusive('\n')
            .filter(|line| !line.trim_end().ends_with(REFERENCE))
            .collect();
        remove_observed_reference(&shadowed.repository, REFERENCE, shadowed.loose, || Ok(()))
            .unwrap();
        assert_eq!(shadowed.resolved(REFERENCE), None);
        assert_eq!(shadowed.packed_refs(), kept);
        assert_eq!(shadowed.resolved(UNRELATED), Some(shadowed.packed));
    }
}

#[test]
fn observed_removal_refuses_a_loose_ref_that_moved_after_it_was_read() {
    let shadowed = ShadowedReference::advanced();
    let packed_refs = shadowed.packed_refs();
    git_in(
        shadowed.repository.workdir().unwrap(),
        &["commit", "--allow-empty", "-m", "concurrent push"],
    );
    let concurrent = head(shadowed.repository.workdir().unwrap());
    let error = remove_observed_reference(&shadowed.repository, REFERENCE, shadowed.loose, || {
        fs::write(shadowed.loose_path(), format!("{concurrent}\n")).unwrap();
        Ok(())
    })
    .unwrap_err();
    assert!(error.contains("review ref changed"), "{error}");
    assert_eq!(shadowed.resolved(REFERENCE), Some(concurrent));
    assert_eq!(shadowed.packed_refs(), packed_refs);
}

#[test]
fn observed_removal_refuses_a_packed_tip_revealed_by_a_concurrent_loose_removal() {
    let shadowed = ShadowedReference::advanced();
    let packed_refs = shadowed.packed_refs();
    let error = remove_observed_reference(&shadowed.repository, REFERENCE, shadowed.loose, || {
        fs::remove_file(shadowed.loose_path()).unwrap();
        Ok(())
    })
    .unwrap_err();
    assert!(error.contains("review ref changed"), "{error}");
    assert_eq!(shadowed.resolved(REFERENCE), Some(shadowed.packed));
    assert_eq!(shadowed.packed_refs(), packed_refs);
}

#[test]
fn expected_removal_still_refuses_a_differing_packed_entry() {
    let shadowed = ShadowedReference::advanced();
    let packed_refs = shadowed.packed_refs();
    let error = remove_expected_reference(&shadowed.repository, REFERENCE, shadowed.loose, || {})
        .unwrap_err();
    assert!(error.contains("packed ref changed"), "{error}");
    assert_eq!(shadowed.resolved(REFERENCE), Some(shadowed.loose));
    assert_eq!(shadowed.packed_refs(), packed_refs);
}
