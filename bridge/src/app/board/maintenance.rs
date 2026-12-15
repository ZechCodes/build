use crate::app::AppState;

pub(in crate::app) struct BoardRefresh;
pub(in crate::app) struct BoardChanges;

impl BoardRefresh {
    pub(in crate::app) fn load(self) -> BoardChanges {
        BoardChanges
    }
}

impl AppState {
    pub(in crate::app) fn capture_board_refresh(&self) -> BoardRefresh {
        BoardRefresh
    }

    pub(in crate::app) fn install_board_refresh(&mut self, _: BoardChanges) {
        self.refresh_board_observations();
    }
}

#[cfg(test)]
mod tests;
