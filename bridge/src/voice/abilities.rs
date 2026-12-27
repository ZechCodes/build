use serde::{Deserialize, Serialize};

/// What a voice program says at the start that it does itself. The bridge
/// repeats what it was told, so the program knows that it was understood: an
/// earlier bridge says nothing. EdgeIn makes no such claims.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub(super) struct Abilities {
    /// It decides when its calls are no longer wanted, and withdraws them.
    /// Cutting off its words leaves them open.
    #[serde(default)]
    pub(super) owns_calls: bool,
}

impl Abilities {
    pub(super) fn any(self) -> bool {
        self != Self::default()
    }
}
