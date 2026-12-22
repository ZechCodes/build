// Keep the production router in a module so its parent-only helpers retain
// the same visibility when this standalone contract crate builds it.
#[path = "../../mod.rs"]
mod routes;

pub use routes::{
    manifest, operation, resolve, ResolvedRoute, ResourceManifest, ResourceOperation, RouteError,
};
