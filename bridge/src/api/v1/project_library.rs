//! What a project's agents published to it: `project.library`,
//! `project.page` and `project.asset_read` (#410). Publishing is an agent
//! tool; the wire only reads.

use super::{answer, Answer, Handler};
use crate::api::ApiError;
use crate::app::AppState;
use crate::project_library::wire::{
    AssetParams, AssetPiece, Library, LibraryParams, PageDocument, PageParams,
};
use crate::{v1_method, v1_methods};

pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![
        v1_method!("project.library", library, LibraryParams, Library),
        v1_method!("project.page", page, PageParams, PageDocument),
        v1_method!("project.asset_read", asset, AssetParams, AssetPiece),
    ]
}

fn library(app: &mut AppState, params: LibraryParams) -> Result<Answer<Library>, ApiError> {
    answer(Ok(app.defer_project_library(params.project_id)?))
}

fn page(app: &mut AppState, params: PageParams) -> Result<Answer<PageDocument>, ApiError> {
    answer(Ok(app.defer_project_page(params)?))
}

fn asset(app: &mut AppState, params: AssetParams) -> Result<Answer<AssetPiece>, ApiError> {
    answer(Ok(app.defer_project_asset(params)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_fixture_round_trips() {
        for (method, _) in methods() {
            crate::api::v1::testing::fixture_round_trips(methods(), method);
        }
    }
}
