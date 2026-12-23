//! Who owns which folder: every place any project keeps files in, grouped so
//! that one folder is one place however many projects use it.

use crate::project_details::wire::{DiskKind, DiskProject};
use crate::reviews::receivers;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

/// A folder one project uses, as captured under the app mutex.
#[derive(Clone, Debug)]
pub struct Place {
    pub project: DiskProject,
    pub id: String,
    pub kind: DiskKind,
    pub name: String,
    pub path: PathBuf,
    pub is_git: bool,
    /// It is on a drive that is not connected.
    pub drive_away: bool,
    /// Its absence is ordinary, such as an archived workspace's.
    pub may_be_absent: bool,
}

/// One folder and everybody using it.
#[derive(Debug)]
pub(super) struct Owned {
    pub place: Place,
    pub projects: BTreeSet<DiskProject>,
}

pub(super) struct Ownership {
    /// The places the measured project uses.
    pub own: Vec<Owned>,
    /// Every place, whoever uses it. A walk stops at each.
    pub boundaries: HashSet<PathBuf>,
}

impl Ownership {
    /// Reads repositories and links, so never call it under the app mutex.
    /// Earlier places win the name of a folder reached twice.
    pub fn resolve(project_id: &str, mut places: Vec<Place>, receiver_root: &Path) -> Self {
        for place in &mut places {
            if let Ok(canonical) = place.path.canonicalize() {
                place.path = canonical;
            }
        }
        let folders: HashSet<PathBuf> = places.iter().map(|place| place.path.clone()).collect();
        let kept_by_git: Vec<Place> = places
            .iter()
            .filter(|place| place.is_git && place.kind == DiskKind::Source && !place.drive_away)
            .flat_map(|source| git_places(source, &folders, receiver_root))
            .collect();
        places.extend(kept_by_git);
        // The measured project's own wording comes first.
        places.sort_by_key(|place| place.project.id != project_id);

        let mut owned = Vec::<Owned>::new();
        let mut at = HashMap::<PathBuf, usize>::new();
        for place in places {
            let index = *at.entry(place.path.clone()).or_insert(owned.len());
            if index == owned.len() {
                owned.push(Owned {
                    projects: BTreeSet::new(),
                    place: place.clone(),
                });
            }
            owned[index].projects.insert(place.project);
        }
        owned.retain(|folder| folder.projects.iter().any(|user| user.id == project_id));
        Self {
            own: owned,
            boundaries: at.into_keys().collect(),
        }
    }
}

/// What Git and reviews keep for `source` outside its own folder.
fn git_places(source: &Place, folders: &HashSet<PathBuf>, receiver_root: &Path) -> Vec<Place> {
    let Ok(common) = receivers::canonical_common_git_dir(&source.path) else {
        return Vec::new();
    };
    let beside = |kind, id: String, path| Place {
        id,
        kind,
        path,
        may_be_absent: true,
        ..source.clone()
    };
    let mut places = Vec::new();
    if let Ok(receiver) = receivers::plan_receiver(&source.path, receiver_root) {
        let id = format!("reviews:{}", receiver.repository_id);
        places.push(beside(DiskKind::Reviews, id, receiver.path));
        let inside_a_place = common.ancestors().any(|folder| folders.contains(folder));
        if !inside_a_place {
            let id = format!("git_data:{}", receiver.repository_id);
            places.push(beside(DiskKind::GitData, id, common));
        }
    }
    places
}
