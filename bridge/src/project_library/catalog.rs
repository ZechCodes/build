//! One project's `library.json`: the single record of what is published.
//! Files are written before the catalog that names them, so a crash leaves at
//! most a file nothing refers to.

use std::io::Read;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::files::Files;
use super::wire::{Asset, Page};
use super::LibraryError;

const FILE: &str = "library.json";
const FORMAT: u32 = 1;

#[derive(Debug, Deserialize, Serialize)]
pub(super) struct Catalog {
    format: u32,
    pub revision: u64,
    pub pages: Vec<Page>,
    /// In the order they were created.
    pub assets: Vec<Asset>,
    /// Pages taken away, which Build does not install again by itself.
    pub removed_pages: Vec<String>,
}

impl Default for Catalog {
    fn default() -> Self {
        Self {
            format: FORMAT,
            revision: 0,
            pages: Vec::new(),
            assets: Vec::new(),
            removed_pages: Vec::new(),
        }
    }
}

impl Catalog {
    /// A project that has published nothing has an empty one.
    pub fn load(files: &Files, home: &Path) -> Result<Self, LibraryError> {
        let bytes = match read_whole(files, &home.join(FILE)) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Self::default())
            }
            Err(error) => return Err(LibraryError::io("read the library", &error)),
        };
        let catalog: Self = serde_json::from_slice(&bytes)
            .map_err(|error| LibraryError::Io(format!("cannot read the library: {error}")))?;
        if catalog.format != FORMAT {
            return Err(LibraryError::Io(
                "this library was written by a newer Build".into(),
            ));
        }
        Ok(catalog)
    }

    pub fn metadata(files: &Files, home: &Path) -> std::io::Result<std::fs::Metadata> {
        files.open(&home.join(FILE))?.metadata()
    }

    /// The revision the next commit makes. It only goes up, so what is named
    /// by it is never named the same again, whatever was removed since.
    pub fn next_revision(&self) -> u64 {
        self.revision + 1
    }

    /// Commit the next revision.
    pub fn commit(&mut self, files: &Files, home: &Path) -> Result<(), LibraryError> {
        self.revision = self.next_revision();
        let bytes = serde_json::to_vec_pretty(self)
            .map_err(|error| LibraryError::Io(format!("cannot write the library: {error}")))?;
        files
            .save(&home.join(FILE), &bytes)
            .map_err(|error| LibraryError::io("write the library", &error))
    }

    pub fn page(&self, id: &str) -> Option<&Page> {
        self.pages.iter().find(|page| page.id == id)
    }

    pub fn asset(&self, id: &str) -> Option<&Asset> {
        self.assets.iter().find(|asset| asset.id == id)
    }

    pub fn versions(&self) -> usize {
        self.assets.iter().map(|asset| asset.versions.len()).sum()
    }
}

fn read_whole(files: &Files, path: &Path) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    files.open(path)?.read_to_end(&mut bytes)?;
    Ok(bytes)
}
