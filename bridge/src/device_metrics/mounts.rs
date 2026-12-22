//! Which drive a path is on, from the kernel's mount table. Reading the table
//! touches no drive, so this works while one hangs.
//!
//! Device numbers cannot tell drives apart: each btrfs subvolume has its own.
//! The filesystem UUID can, and failing that the mounted source.

use sha2::{Digest, Sha256};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

const LONGEST_LABEL: usize = 64;

/// What udev knows about block devices, by resolved device path.
#[derive(Default)]
pub(crate) struct DeviceNames {
    uuids: HashMap<String, String>,
    labels: HashMap<String, String>,
}

impl DeviceNames {
    /// `(device, value)` pairs; labels keep udev's `\xNN` escapes.
    pub fn new<D: Into<String>, V: Into<String>>(
        uuids: impl IntoIterator<Item = (D, V)>,
        labels: impl IntoIterator<Item = (D, V)>,
    ) -> Self {
        let named = |(device, value): (D, V)| (device.into(), value.into());
        Self {
            uuids: uuids.into_iter().map(named).collect(),
            labels: labels.into_iter().map(named).collect(),
        }
    }
}

/// What makes two mounts the same drive. Holds a UUID or a device name, so
/// only [`DriveKey::id`] may leave the bridge.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(crate) struct DriveKey(String);

impl DriveKey {
    fn of(source: &str, device_number: &str, names: &DeviceNames) -> Self {
        if let Some(uuid) = names.uuids.get(source) {
            return Self(format!("uuid:{uuid}"));
        }
        // A local device, or a network share such as `host:/export`. Anything
        // else is a placeholder that unrelated mounts share.
        if source.starts_with('/') || source.contains(':') {
            return Self(format!("source:{source}"));
        }
        Self(format!("source:{source}:{device_number}"))
    }

    /// The same for the same filesystem on every start, and not reversible to
    /// a UUID.
    pub fn id(&self) -> String {
        let digest = Sha256::digest(format!("build device.metrics drive\0{}", self.0));
        let hex: String = digest[..8]
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        format!("drv_{hex}")
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Mount {
    pub id: u64,
    /// The mount this one is on, if this process can see it.
    parent: Option<u64>,
    pub point: PathBuf,
    pub drive: DriveKey,
    pub label: Option<String>,
    /// An automount trigger stands where a drive will appear; it is not one.
    placeholder: bool,
}

pub(crate) struct MountTable(Vec<Mount>);

impl MountTable {
    /// Parse `/proc/self/mountinfo`; see `proc_pid_mountinfo(5)`.
    pub fn parse(mountinfo: &str, names: &DeviceNames) -> Self {
        let mut mounts: Vec<Mount> = mountinfo
            .lines()
            .filter_map(|line| parse_mount(line, names))
            .collect();
        let ids: HashSet<u64> = mounts.iter().map(|mount| mount.id).collect();
        for mount in &mut mounts {
            let id = mount.id;
            mount.parent = mount.parent.filter(|on| *on != id && ids.contains(on));
        }
        Self(mounts)
    }

    /// The mount a lookup of `path` ends on.
    pub fn holding(&self, path: &Path) -> Option<&Mount> {
        self.reached(path).filter(|mount| !mount.placeholder)
    }

    /// Follow `path` from mount to mount as the kernel does. The deepest mount
    /// point is not enough: a later mount hides whatever was mounted on or
    /// below its directory before it.
    fn reached(&self, path: &Path) -> Option<&Mount> {
        let mut reached = None;
        // Parents never form a loop, but the table is only text.
        for _ in &self.0 {
            match self.next_on(path, reached) {
                Some(next) => reached = Some(next),
                None => break,
            }
        }
        reached
    }

    /// The first mount that `path` meets on `current`; of several at one
    /// mount point, the latest. IDs are reused, so only the order tells.
    fn next_on(&self, path: &Path, current: Option<&Mount>) -> Option<&Mount> {
        let parent = current.map(|mount| mount.id);
        self.0
            .iter()
            .filter(|mount| mount.parent == parent && path.starts_with(&mount.point))
            .max_by_key(|mount| Reverse(mount.point.components().count()))
    }

    /// Where to read a drive's sizes: any mount of it that no other hides.
    pub fn mount_of(&self, drive: &DriveKey) -> Option<&Mount> {
        self.0
            .iter()
            .find(|mount| mount.drive == *drive && self.shows(mount))
    }

    /// Whether the drive is mounted at all, even if hidden everywhere.
    pub fn has_drive(&self, drive: &DriveKey) -> bool {
        self.0.iter().any(|mount| mount.drive == *drive)
    }

    /// Whether looking up `wanted`'s mount point leads to it, not to one over it.
    pub fn shows(&self, wanted: &Mount) -> bool {
        self.holding(&wanted.point)
            .is_some_and(|mount| mount.id == wanted.id && mount.drive == wanted.drive)
    }

    pub fn is_system(&self, drive: &DriveKey) -> bool {
        self.holding(Path::new("/"))
            .is_some_and(|mount| mount.drive == *drive)
    }
}

/// What each mount was made from.
pub(crate) fn sources(mountinfo: &str) -> impl Iterator<Item = String> + '_ {
    mountinfo.lines().filter_map(|line| {
        let (_, filesystem) = line.split_once(" - ")?;
        Some(mounted_source(filesystem.split(' ').nth(1)?))
    })
}

fn mounted_source(escaped: &str) -> String {
    let source = unescape(escaped, "\\", 3, 8);
    without_subvolume(&source).to_string()
}

fn parse_mount(line: &str, names: &DeviceNames) -> Option<Mount> {
    // Optional fields end at a lone hyphen.
    let (mount, filesystem) = line.split_once(" - ")?;
    let mut mount = mount.split(' ');
    let id = mount.next()?.parse().ok()?;
    let parent = mount.next()?.parse().ok();
    let device_number = mount.next()?;
    let point = unescape(mount.nth(1)?, "\\", 3, 8);
    let mut filesystem = filesystem.split(' ');
    let kind = filesystem.next()?;
    let source = mounted_source(filesystem.next()?);
    Some(Mount {
        id,
        parent,
        point: point.into(),
        drive: DriveKey::of(&source, device_number, names),
        label: names
            .labels
            .get(&source)
            .and_then(|label| safe_label(label)),
        placeholder: kind == "autofs",
    })
}

/// `findmnt` and some tools write a btrfs source as `/dev/sda1[/subvolume]`.
fn without_subvolume(source: &str) -> &str {
    match source.split_once("[/") {
        Some((device, _)) if source.ends_with(']') => device,
        _ => source,
    }
}

/// A label a person gave the filesystem, or nothing if it could pass for a
/// path or shows nothing.
fn safe_label(escaped: &str) -> Option<String> {
    let label: String = unescape(escaped, "\\x", 2, 16)
        .chars()
        .filter(|character| !character.is_control() && !redirects_text(*character))
        .take(LONGEST_LABEL)
        .collect();
    let label = label.trim();
    (!label.is_empty() && !label.contains(['/', '\\'])).then(|| label.to_string())
}

/// Invisible characters that reorder the text around them.
fn redirects_text(character: char) -> bool {
    matches!(character, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// Undo byte escapes: `marker` followed by `digits` digits in `radix`.
fn unescape(text: &str, marker: &str, digits: usize, radix: u32) -> String {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find(marker) {
        let (before, escape) = rest.split_at(start);
        bytes.extend_from_slice(before.as_bytes());
        let code = escape.get(marker.len()..marker.len() + digits);
        match code.and_then(|code| u8::from_str_radix(code, radix).ok()) {
            Some(byte) => {
                bytes.push(byte);
                rest = &escape[marker.len() + digits..];
            }
            None => {
                bytes.extend_from_slice(marker.as_bytes());
                rest = &escape[marker.len()..];
            }
        }
    }
    bytes.extend_from_slice(rest.as_bytes());
    String::from_utf8_lossy(&bytes).into_owned()
}
