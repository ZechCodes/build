use super::{DynamicHarness, OpenCode, Path, PathBuf, PiRpc};

pub(super) fn bins(root: &Path) -> [PathBuf; 3] {
    ["usr/local/bin", "usr/bin", "home/linuxbrew/.linuxbrew/bin"].map(|dir| root.join(dir))
}

// Arch packages install shell launchers. Never parse or run the scripts.
pub(super) fn package(root: &Path, id: DynamicHarness) -> Option<PathBuf> {
    Some(root.join(match id {
        PiRpc => "usr/lib/pi-coding-agent/pi",
        OpenCode => "usr/lib/opencode/opencode",
    }))
}
