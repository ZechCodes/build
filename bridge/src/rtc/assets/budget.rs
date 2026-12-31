use super::wire::FRAME_MAX;

pub(super) const BACKLOG_MAX: usize = 64 * 1024;
const IDLE_BULK_MAX: usize = BACKLOG_MAX - FRAME_MAX;
const ACTIVE_BULK_MAX: usize = IDLE_BULK_MAX - FRAME_MAX;

/// Reserve a complete frame before reading. Backlogged app output leaves
/// space for fewer asset frames even when both writers share a fast path.
pub(super) fn room_for_bulk(outstanding: usize, app_active: bool) -> bool {
    let limit = if app_active {
        ACTIVE_BULK_MAX
    } else {
        IDLE_BULK_MAX
    };
    outstanding <= limit - FRAME_MAX
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn active_app_leaves_room_for_two_complete_bulk_frames() {
        assert!(room_for_bulk(0, true));
        assert!(room_for_bulk(FRAME_MAX, true));
        assert!(!room_for_bulk(FRAME_MAX + 1, true));
    }

    #[test]
    fn idle_app_leaves_room_for_three_bulk_frames_and_a_control_frame() {
        assert!(room_for_bulk(2 * FRAME_MAX, false));
        assert!(!room_for_bulk(2 * FRAME_MAX + 1, false));
        assert!(!room_for_bulk(usize::MAX, false));
        assert_eq!(IDLE_BULK_MAX + FRAME_MAX, BACKLOG_MAX);
    }
}
