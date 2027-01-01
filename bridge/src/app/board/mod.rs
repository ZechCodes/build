mod agent_push;
pub(in crate::app) mod archive;
mod assembly;
pub(in crate::app) mod attention;
pub(in crate::app) mod cache;
mod maintenance;
mod refresh_install_timing;
pub(in crate::app) use refresh_install_timing::report_diff_refresh_apply_totals;
#[cfg(test)]
pub(in crate::app) use refresh_install_timing::{
    disposals_for_test, workspace_summary_inserts_for_test,
};
mod summary_apply_timing;
pub(in crate::app) mod views;
pub(in crate::app) use maintenance::{BoardChanges, BoardGitSlots, BoardRefresh};

pub(in crate::app) const BOARD_GIT_WORKERS: usize = 2;
