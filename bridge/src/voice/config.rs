//! Channel-local voice opt-in, loaded once when the bridge starts.

use serde::Deserialize;
use std::fs::{Metadata, OpenOptions};
use std::io::{ErrorKind, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use super::{dory::DoryConfig, endpoint::Endpoint};

const MAX_CONFIG_BYTES: u64 = 4096;
const REFUSED: &str = "Voice is off: voice.json was refused. Check it against the voice guide.";

#[derive(Clone)]
pub struct VoiceConfig {
    pub model: String,
    pub endpoint: Endpoint,
    pub trial: Trial,
}

/// What is being tried out (#1974). Nothing of it is on unless the file says so.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Trial {
    /// Tell the model what is open on the user's screen.
    #[serde(default)]
    pub screen: bool,
    /// Let Dory choose Build's functions, and the voice model only hand requests on.
    pub dory: Option<DoryConfig>,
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
    #[serde(default)]
    trial: Trial,
}

/// Just the switch, so a file that turns voice off needs nothing else.
#[derive(Deserialize)]
struct Switch {
    enabled: bool,
}

/// The file exists but was not accepted. It carries no reason, so nothing from
/// the file can reach the log.
#[derive(Debug, PartialEq, Eq)]
struct Refused;

impl VoiceConfig {
    /// Invalid or unsafe configuration disables voice independently of startup.
    pub fn load(state_root: &Path) -> Option<Self> {
        Self::load_or(state_root, || eprintln!("{REFUSED}"))
    }

    fn load_or(state_root: &Path, refused: impl FnOnce()) -> Option<Self> {
        Self::read(state_root).unwrap_or_else(|Refused| {
            refused();
            None
        })
    }

    /// `None` when there is no file, or it turns voice off.
    fn read(state_root: &Path) -> Result<Option<Self>, Refused> {
        let file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(state_root.join("voice.json"))
        {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            file => file.map_err(|_| Refused)?,
        };
        if !owner_file(&file.metadata().map_err(|_| Refused)?) {
            return Err(Refused);
        }
        let mut bytes = Vec::new();
        file.take(MAX_CONFIG_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| Refused)?;
        if bytes.len() as u64 > MAX_CONFIG_BYTES {
            return Err(Refused);
        }
        if let Ok(Switch { enabled: false }) = serde_json::from_slice(&bytes) {
            return Ok(None);
        }
        serde_json::from_slice::<OptIn>(&bytes)
            .ok()
            .and_then(OptIn::enabled_config)
            .map(Some)
            .ok_or(Refused)
    }
}

impl Trial {
    fn valid(&self) -> bool {
        self.dory
            .is_none_or(|dory| Endpoint::Port(dory.port).valid().is_some())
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
            trial,
        } = self;
        let endpoint = match (port, socket) {
            (Some(port), None) => Endpoint::Port(port),
            (None, Some(socket)) => Endpoint::Socket(socket),
            _ => return None,
        };
        let endpoint = endpoint.valid()?;
        (enabled && valid_model(&model) && trial.valid()).then_some(VoiceConfig {
            model,
            endpoint,
            trial,
        })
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

    /// Refused, and the log says so once.
    fn refused(root: &Path) -> bool {
        let mut lines = 0;
        VoiceConfig::load_or(root, || lines += 1).is_none() && lines == 1
    }

    /// Off without a word in the log.
    fn quietly_off(root: &Path) -> bool {
        let mut lines = 0;
        VoiceConfig::load_or(root, || lines += 1).is_none() && lines == 0
    }

    #[test]
    fn only_a_missing_file_or_a_disabled_one_is_quiet() {
        let directory = tempdir().unwrap();
        let root = directory.path();
        assert!(quietly_off(root));
        assert!(quietly_off(&root.join("missing")));
        let path = create(root, r#"{"enabled":false}"#);
        assert!(quietly_off(root));
        for disabled in [
            ENABLED.replace("true", "false"),
            ENABLED.replace("true", "false").replace("18611", "1023"),
        ] {
            fs::write(&path, disabled).unwrap();
            assert!(quietly_off(root));
        }
        for rejected in [
            "",
            "{}",
            r#"{"enabled":true}"#,
            r#"{"enabled":"false"}"#,
            r#"{"enabled":false,"enabled":true}"#,
            r#"{"enabled":false"#,
        ] {
            fs::write(&path, rejected).unwrap();
            assert!(refused(root), "{rejected}");
        }
        fs::write(&path, ENABLED).unwrap();
        let accepted = VoiceConfig::load_or(root, || panic!("an accepted file was logged"));
        assert!(accepted.is_some());
    }

    #[test]
    fn opt_in_is_explicit_and_strict() {
        let directory = tempdir().unwrap();
        let root = directory.path();
        assert!(quietly_off(root));
        let path = create(root, ENABLED);
        let config = VoiceConfig::load(root).unwrap();
        assert_eq!(config.model, "EdgeIn-Omni-2B-INT8");
        assert_eq!(config.endpoint, Endpoint::Port(18611));

        for rejected in [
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
            assert!(refused(root));
        }
    }

    #[test]
    fn a_trial_is_off_unless_the_file_asks_for_it() {
        let directory = tempdir().unwrap();
        let root = directory.path();
        let path = create(root, ENABLED);
        assert_eq!(VoiceConfig::load(root).unwrap().trial, Trial::default());

        let with = |trial: &str| ENABLED.replace("18611", &format!(r#"18611,"trial":{trial}"#));
        fs::write(&path, with(r#"{"screen":true,"dory":{"port":18620}}"#)).unwrap();
        assert_eq!(
            VoiceConfig::load(root).unwrap().trial,
            Trial {
                screen: true,
                dory: Some(DoryConfig {
                    port: 18620,
                    reasoning: false
                }),
            }
        );
        for rejected in [
            r#"{"dory":{"port":1023}}"#,
            r#"{"dory":{"port":18620,"url":"http://example.test/"}}"#,
            r#"{"dory":{"reasoning":true}}"#,
            r#"{"screens":true}"#,
        ] {
            fs::write(&path, with(rejected)).unwrap();
            assert!(refused(root), "{rejected}");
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
            assert!(refused(root), "{rejected}");
        }
    }

    #[test]
    fn refuses_readable_to_other_users_and_links() {
        let directory = tempdir().unwrap();
        let root = directory.path();
        let path = create(root, ENABLED);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        assert!(refused(root));
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let target = root.join("target.json");
        fs::hard_link(&path, &target).unwrap();
        assert!(refused(root));
        fs::remove_file(&path).unwrap();
        symlink(&target, &path).unwrap();
        assert!(refused(root));
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(refused(root));
    }
}
