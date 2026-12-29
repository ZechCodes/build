use std::ops::Not;

use serde::{Deserialize, Serialize};

/// What a voice program says at the start that it does itself. The bridge
/// repeats what it was told, so the program knows that it was understood: an
/// earlier bridge says nothing. EdgeIn makes no such claims.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub(super) struct Abilities {
    /// It decides when its calls are no longer wanted, and withdraws them.
    /// Cutting off its words leaves them open.
    #[serde(default, skip_serializing_if = "Not::not")]
    pub(super) owns_calls: bool,
    /// It wants to hear when the user opens and closes the microphone.
    #[serde(default, skip_serializing_if = "Not::not")]
    pub(super) input_gate: bool,
    /// It wants to hear which of its calls wait for the user on the screen.
    #[serde(default, skip_serializing_if = "Not::not")]
    pub(super) approvals: bool,
}

impl Abilities {
    pub(super) fn any(self) -> bool {
        self != Self::default()
    }
}
