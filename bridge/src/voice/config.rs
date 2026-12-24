//! Channel-local voice opt-in, loaded once when the bridge starts.

use serde::Deserialize;
use std::fs::{Metadata, OpenOptions};
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use super::endpoint::Endpoint;

const MAX_CONFIG_BYTES: u64 = 4096;

#[derive(Clone)]
pub struct VoiceConfig {
    pub model: String,
    pub endpoint: Endpoint,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Adapter {
    Edgeinstant,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OptIn {
    enabled: bool,
    adapter: Adapter,
    model: String,
    port: Option<u16>,
    socket: Option<PathBuf>,
}

impl VoiceConfig {
    /// Invalid or unsafe configuration disables voice independently of startup.
    pub fn load(state_root: &Path) -> Option<Self> {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(state_root.join("voice.json"))
            .ok()?;
        if !owner_file(&file.metadata().ok()?) {
            return None;
        }
        let mut bytes = Vec::new();
        file.take(MAX_CONFIG_BYTES + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() as u64 > MAX_CONFIG_BYTES {
            return None;
        }
        serde_json::from_slice::<OptIn>(&bytes)
            .ok()?
            .enabled_config()
    }
}

impl OptIn {
    fn enabled_config(self) -> Option<VoiceConfig> {
        let Self {
            enabled,
            adapter: Adapter::Edgeinstant,
            model,
            port,
            socket,
        } = self;
        let endpoint = match (port, socket) {
            (Some(port), None) => Endpoint::Port(port),
            (None, Some(socket)) => Endpoint::Socket(socket),
            _ => return None,
        };
        let endpoint = endpoint.valid()?;
        (enabled && valid_model(&model)).then_some(VoiceConfig { model, endpoint })
    }
}

fn owner_file(metadata: &Metadata) -> bool {
    metadata.is_file()
        && metadata.uid() == rustix::process::geteuid().as_raw()
        && metadata.nlink() == 1
        && metadata.mode() & 0o7177 == 0
        && metadata.len() <= MAX_CONFIG_BYTES
}

fn valid_model(model: &str) -> bool {
    (1..=64).contains(&model.len())
        && model.trim() == model
        && model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b" ._-".contains(&byte))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::os::unix::fs::{symlink, OpenOptionsExt, PermissionsExt};
    use std::path::{Path, PathBuf};
    use tempfile::tempdir;

    const ENABLED: &str =
        r#"{"enabled":true,"adapter":"edgeinstant","model":"EdgeIn-Omni-2B-INT8","port":18611}"#;

    fn create(root: &Path, text: &str) -> PathBuf {
        let path = root.join("voice.json");
        let mut file = OpenOptions::new()
            .mode(0o600)
            .create_new(true)
            .write(true)
            .open(&path)
            .unwrap();
        file.write_all(text.as_bytes()).unwrap();
        path
    }

    #[test]
    fn opt_in_is_explicit_and_strict() {
        let directory = tempdir().unwrap();
        let root = directory.path();
        assert!(VoiceConfig::load(root).is_none());
        let path = create(root, ENABLED);
        let config = VoiceConfig::load(root).unwrap();
        assert_eq!(config.model, "EdgeIn-Omni-2B-INT8");
        assert_eq!(config.endpoint, Endpoint::Port(18611));

        for rejected in [
            ENABLED.replace("true", "false"),
            ENABLED.replace("edgeinstant", "proxy"),
            ENABLED.replace("18611", "1023"),
            ENABLED.replace("18611", "65536"),
            ENABLED.replace("18611", r#""18611""#),
            ENABLED.replace("18611", "18611,\"url\":\"http://example.test/\""),
            ENABLED.replace("18611", "18611,\"port\":18612"),
            ENABLED.replace("EdgeIn-Omni-2B-INT8", "\n"),
            ENABLED.replace("EdgeIn-Omni-2B-INT8", &"A".repeat(65)),
            format!("{ENABLED}{}", " ".repeat(4096)),
        ] {
            fs::write(&path, rejected).unwrap();
            assert!(VoiceConfig::load(root).is_none());
        }
    }

    #[test]
    fn names_a_port_or_a_socket_but_never_both() {
        let directory = tempdir().unwrap();
        let root = directory.path();
        let at = |place: &str| ENABLED.replace(r#""port":18611"#, place);
        // The model may start after the bridge, so the socket need not exist yet.
        let path = create(root, &at(r#""socket":"/run/user/1000/voice/m.sock""#));
        let config = VoiceConfig::load(root).unwrap();
        assert_eq!(config.model, "EdgeIn-Omni-2B-INT8");
        assert_eq!(
            config.endpoint,
            Endpoint::Socket("/run/user/1000/voice/m.sock".into())
        );

        for rejected in [
            at(r#""port":18611,"socket":"/run/user/1000/voice/m.sock""#),
            ENABLED.replace(r#","port":18611"#, ""),
            at(r#""port":null"#),
            at(r#""socket":null"#),
            at(r#""socket":18611"#),
            at(r#""socket":"""#),
            at(r#""socket":"voice/m.sock""#),
            at(r#""socket":"~/voice/m.sock""#),
            at(r#""socket":"http://127.0.0.1:18611""#),
            at(&format!(r#""socket":"/{}""#, "a".repeat(108))),
        ] {
            fs::write(&path, &rejected).unwrap();
            assert!(VoiceConfig::load(root).is_none(), "{rejected}");
        }
    }

    #[test]
    fn refuses_readable_to_other_users_and_links() {
        let directory = tempdir().unwrap();
        let root = directory.path();
        let path = create(root, ENABLED);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        assert!(VoiceConfig::load(root).is_none());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let target = root.join("target.json");
        fs::hard_link(&path, &target).unwrap();
        assert!(VoiceConfig::load(root).is_none());
        fs::remove_file(&path).unwrap();
        symlink(&target, &path).unwrap();
        assert!(VoiceConfig::load(root).is_none());
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(VoiceConfig::load(root).is_none());
    }
}
