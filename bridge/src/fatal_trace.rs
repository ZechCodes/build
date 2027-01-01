//! What a SIGBUS leaves in the log, on the platforms that can write it.

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
mod linux;

/// Does nothing on other platforms, so `main.rs` need not ask which this is.
pub(super) fn install() -> Result<(), String> {
    #[cfg(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ))]
    linux::install()?;
    Ok(())
}
