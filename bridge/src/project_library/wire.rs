//! The typed requests and replies of the project library methods, which
//! `api/v1/project_library.rs` registers. The records are also what the
//! catalog on disk holds (`catalog.rs`).

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LibraryParams {
    pub project_id: String,
}

/// Everything a project's agents have published to it.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Library {
    pub project_id: String,
    /// Grows by one with every change to this project's library.
    pub revision: u64,
    pub pages: Vec<Page>,
    /// Newest change first.
    pub assets: Vec<Asset>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Page {
    /// A lowercase slug, unique in the project.
    pub id: String,
    pub title: String,
    /// A name from the manifest. The app draws the ones it knows.
    pub icon: String,
    /// The page API the page was written for.
    pub api: u32,
    /// Goes up with each publish, not always by one. A version is never used
    /// again for the same id, so it names one document for good.
    pub version: u64,
    pub updated_at: String,
    pub source: PageSource,
}

/// Who published the version of a page that stands.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PageSource {
    /// Build installed its own copy and keeps it current.
    Build { sha256: String },
    Agent {
        agent_id: String,
        #[serde(flatten)]
        location: PageLocation,
    },
}

/// The Files scope captured when publishing, absent from older catalogs.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct PageLocation {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    /// Original project source for Files' moved-folder check, including when
    /// a workspace is removed and the project takes over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    /// Source directory relative to the captured root.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Asset {
    pub id: String,
    pub name: String,
    /// Oldest first, and never empty.
    pub versions: Vec<AssetVersion>,
}

/// One published file. Nothing rewrites it.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct AssetVersion {
    pub version: u64,
    pub file_name: String,
    /// What the bytes are, not what the name claims.
    pub mime: String,
    pub size: u64,
    pub sha256: String,
    pub created_at: String,
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<SourceTask>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// The task an asset was made for, as it was when the asset was published.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct SourceTask {
    pub id: String,
    pub number: u64,
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PageParams {
    pub project_id: String,
    pub page_id: String,
}

/// The version of a page that stands, as one HTML document.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct PageDocument {
    pub page_id: String,
    pub version: u64,
    pub html: String,
    /// Carry the version's own location even during a concurrent republish.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<PageSource>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<PageFile>,
}

/// One of the exact inputs to the published document.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct PageFile {
    pub path: String,
    pub text: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AssetParams {
    pub project_id: String,
    pub asset_id: String,
    pub version: u64,
    #[serde(default)]
    pub offset: u64,
    /// Capped at the device's chunk size, which is also the default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub length: Option<u64>,
}

/// A piece of one asset version. Empty at or past the end.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct AssetPiece {
    pub asset_id: String,
    pub version: u64,
    pub size: u64,
    pub mime: String,
    pub offset: u64,
    pub content_b64: String,
}
