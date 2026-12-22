//! Observe account inputs without reading credentials or selecting an account.
//! The CLI launcher remains responsible for choosing the account.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde_json::Value;

use crate::harness::inventory::adapters::read_metadata;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Account(Vec<(PathBuf, Option<FileIdentity>)>);

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileIdentity {
    modified: Option<SystemTime>,
    len: u64,
    #[cfg(unix)]
    inode: u64,
    #[cfg(unix)]
    changed: (i64, i64),
}

fn identity(path: &Path) -> Option<FileIdentity> {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    let metadata = path.metadata().ok()?;
    metadata.is_file().then(|| FileIdentity {
        modified: metadata.modified().ok(),
        len: metadata.len(),
        #[cfg(unix)]
        inode: metadata.ino(),
        #[cfg(unix)]
        changed: (metadata.ctime(), metadata.ctime_nsec()),
    })
}

pub(super) fn current() -> Option<Account> {
    if !permits_initialization() {
        return None;
    }
    let home = PathBuf::from(std::env::var_os("HOME")?);
    let state = std::env::var_os("XDG_STATE_HOME")
        .filter(|state| !state.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local/state"));
    let config = std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|config| !config.is_empty())
        .map(PathBuf::from);
    if !state.is_absolute() || config.as_ref().is_some_and(|path| !path.is_absolute()) {
        return None;
    }
    let launcher = super::executable::identify("claude")?;
    let dispatcher = launcher
        .path()
        .ends_with("omarchy/agent-accounts/bin/claude");
    let pinned = std::env::var_os("OMARCHY_AGENT_CLAUDE_HOME");
    let registry = state.join("omarchy/agents/accounts/claude.json");
    let (config, selector) = match (config, dispatcher, pinned) {
        (Some(config), _, _) => (Some(config), None),
        (None, true, Some(pin)) => {
            let pin = PathBuf::from(pin);
            if !pin.as_os_str().is_empty() && !pin.is_absolute() {
                return None;
            }
            ((!pin.as_os_str().is_empty()).then_some(pin), Some(registry))
        }
        (None, true, None) if registry.try_exists().ok()? => {
            (active_profile(&registry, &home)?, Some(registry))
        }
        (None, _, _) => (None, None),
    };

    let has_process_auth = [
        "CLAUDE_CODE_OAUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
    ]
    .iter()
    .any(|key| std::env::var_os(key).is_some_and(|value| !value.is_empty()));
    profile(&home, config.as_deref(), selector, has_process_auth)
}

fn permits_initialization() -> bool {
    // Managed settings can run account helpers even with no user settings
    // sources. Custom endpoints cannot establish a first-party catalog.
    !std::path::Path::new("/etc/claude-code/managed-settings.json").exists()
        && !std::path::Path::new("/etc/claude-code/managed-settings.d").exists()
        && [
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_DEFAULT_OPUS_MODEL",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_USE_VERTEX",
            "CLAUDE_CODE_USE_FOUNDRY",
        ]
        .iter()
        .all(|key| std::env::var_os(key).is_none())
}

fn active_profile(registry: &Path, home: &Path) -> Option<Option<PathBuf>> {
    // The Omarchy launcher selects the account. This recognizes its profile
    // paths solely so replacement of the selected credentials invalidates
    // catalog evidence. Unrecognized selectors produce a cache miss.
    let bytes = read_metadata(registry).ok()??;
    let saved: Value = serde_json::from_slice(&bytes).ok()?;
    let accounts = saved["accounts"].as_array()?;
    let primary = accounts.iter().find(|account| account["primary"] == true)?;
    let active = saved["active"].as_str().unwrap_or("main");
    let account = accounts
        .iter()
        .find(|account| account["id"] == active)
        .or_else(|| {
            if active == "primary" {
                Some(primary)
            } else {
                accounts.first()
            }
        })?;
    let seated = saved["seated"]
        .as_str()
        .filter(|id| accounts.iter().any(|account| account["id"] == *id))
        .or_else(|| primary["id"].as_str())?;
    if account["id"] == seated {
        return Some(None);
    }
    if account == primary {
        return Some(Some(registry.parent()?.join("claude/.primary")));
    }
    let directory = account["home"]
        .as_str()
        .filter(|path| !path.is_empty())
        .map_or_else(|| home.join(".claude"), PathBuf::from);
    directory.is_absolute().then_some(Some(directory))
}

fn profile(
    home: &Path,
    config: Option<&Path>,
    selector: Option<PathBuf>,
    has_process_auth: bool,
) -> Option<Account> {
    let default = home.join(".claude");
    let directory = config.unwrap_or(&default);
    let credentials = directory.join(".credentials.json");
    let credential_identity = identity(&credentials);
    // If credentials are stored externally, a global file may be present
    // for unrelated preferences. It alone cannot establish account identity.
    if !has_process_auth && credential_identity.is_none() {
        return None;
    }
    let settings = directory.join("settings.json");
    if !compatible_settings(&settings)? {
        return None;
    }
    let mut files = vec![(credentials, credential_identity)];
    files.extend(selector.into_iter().chain([settings]).map(|path| {
        let stamp = identity(&path);
        (path, stamp)
    }));
    Some(Account(files))
}

fn compatible_settings(path: &Path) -> Option<bool> {
    let Some(bytes) = read_metadata(path).ok()? else {
        return Some(true);
    };
    let settings: Value = serde_json::from_slice(&bytes).ok()?;
    // The sandbox deliberately ignores these settings as executable inputs.
    // Their presence can make its result differ from the launch account or
    // make a resolved alias misleading.
    let routing = settings.as_object()?.keys().any(|key| {
        matches!(
            key.as_str(),
            "apiKeyHelper" | "availableModels" | "modelOverrides"
        )
    });
    let auth_env = settings["env"].as_object().is_some_and(|env| {
        env.keys().any(|key| {
            key.starts_with("ANTHROPIC_")
                || key.starts_with("CLAUDE_CODE_USE_")
                || key == "CLAUDE_CODE_OAUTH_TOKEN"
                || key == "CLAUDE_CONFIG_DIR"
        })
    });
    Some(!routing && !auth_env)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    #[test]
    fn selected_profiles_and_replaced_credentials_have_different_identities() {
        let root = tempfile::tempdir().unwrap();
        let alice = root.path().join("alice");
        let bob = root.path().join("bob");
        for directory in [&alice, &bob] {
            std::fs::create_dir(directory).unwrap();
            std::fs::write(directory.join(".credentials.json"), "fake").unwrap();
        }
        let original = profile(root.path(), Some(&alice), None, false).unwrap();
        assert_ne!(
            Some(original.clone()),
            profile(root.path(), Some(&bob), None, false)
        );
        std::fs::write(alice.join(".credentials.json"), "fake replacement").unwrap();
        assert_ne!(
            Some(original),
            profile(root.path(), Some(&alice), None, false)
        );
        assert!(profile(root.path(), None, None, false).is_none());
    }

    #[test]
    fn omarchy_selection_watches_the_profile_the_launcher_uses() {
        use serde_json::json;

        let state = tempfile::tempdir().unwrap();
        let registry = state.path().join("claude.json");
        let alternate = state.path().join("alternate");
        let accounts = json!([
            { "id": "main", "primary": true },
            { "id": "alternate", "home": alternate },
        ]);
        let write = |active: &str, seated: &str| {
            std::fs::write(
                &registry,
                json!({ "accounts": accounts, "active": active, "seated": seated }).to_string(),
            )
            .unwrap();
        };
        write("alternate", "main");
        assert_eq!(
            active_profile(&registry, state.path()),
            Some(Some(alternate))
        );
        write("alternate", "alternate");
        assert_eq!(active_profile(&registry, state.path()), Some(None));
        write("main", "alternate");
        assert_eq!(
            active_profile(&registry, state.path()),
            Some(Some(state.path().join("claude/.primary")))
        );
    }

    pub(in crate::harness::installed) fn fixture_account(path: &Path) -> Option<Account> {
        profile(path, Some(path), None, false)
    }
}
