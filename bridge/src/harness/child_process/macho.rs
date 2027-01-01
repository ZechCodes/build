//! A bounded format check before invoking a discovered executable. The kernel
//! still validates the load commands and the code signature on exec.

use std::fs::File;
use std::io::Read;
use std::os::unix::fs::FileExt;

#[cfg(target_arch = "aarch64")]
const CPU: u32 = 0x0100_000c;
#[cfg(target_arch = "x86_64")]
const CPU: u32 = 0x0100_0007;

const MH_MAGIC_64: u32 = 0xfeed_facf;
const MH_EXECUTE: u32 = 2;
const FAT_MAGIC: u32 = 0xcafe_babe;
const FAT_MAGIC_64: u32 = 0xcafe_babf;

pub(super) fn check(file: &mut File) -> bool {
    let mut header = [0; 32];
    let Ok(metadata) = file.metadata() else {
        return false;
    };
    if file.read_exact(&mut header).is_err() {
        return false;
    }
    // Universal containers are big-endian. Both supported native Mach-O
    // formats are little-endian.
    let width = match u32::from_be_bytes(header[..4].try_into().unwrap()) {
        FAT_MAGIC => 20,
        FAT_MAGIC_64 => 32,
        _ => return executable(&header, metadata.len()),
    };
    let count = u32::from_be_bytes(header[4..8].try_into().unwrap()) as usize;
    if !(1..=32).contains(&count) {
        return false;
    }
    let mut table = vec![0; count * width];
    file.read_exact_at(&mut table, 8).is_ok()
        && universal(file, metadata.len(), &table, width).unwrap_or(false)
}

fn executable(header: &[u8; 32], size: u64) -> bool {
    let word = |i: usize| u32::from_le_bytes(header[i..i + 4].try_into().unwrap());
    let commands = word(16);
    let bytes = word(20);
    word(0) == MH_MAGIC_64
        && word(4) == CPU
        && word(12) == MH_EXECUTE
        && commands > 0
        && commands <= bytes / 8
        && 32 + u64::from(bytes) <= size
}

fn universal(file: &File, len: u64, table: &[u8], width: usize) -> Option<bool> {
    let mut found = false;
    let mut seen = Vec::new();
    for entry in table.chunks_exact(width) {
        let (offset, size) = if width == 20 {
            (
                u64::from(u32::from_be_bytes(entry[8..12].try_into().ok()?)),
                u64::from(u32::from_be_bytes(entry[12..16].try_into().ok()?)),
            )
        } else {
            (
                u64::from_be_bytes(entry[8..16].try_into().ok()?),
                u64::from_be_bytes(entry[16..24].try_into().ok()?),
            )
        };
        let end = offset.checked_add(size)?;
        if offset < 8 + table.len() as u64 || size < 32 || end > len {
            return None;
        }
        let arch = &entry[..8];
        if seen
            .iter()
            .any(|&(cpu, start, stop)| cpu == arch || (offset < stop && start < end))
        {
            return None;
        }
        seen.push((arch, offset, end));
        if entry[..4] == CPU.to_be_bytes() {
            let mut header = [0; 32];
            file.read_exact_at(&mut header, offset).ok()?;
            if !executable(&header, size) {
                return None;
            }
            found = true;
        }
    }
    Some(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Seek, Write};

    const ARM: u32 = 0x0100_000c;
    const INTEL: u32 = 0x0100_0007;
    const HOST: u32 = if cfg!(target_arch = "aarch64") {
        ARM
    } else {
        INTEL
    };
    const OTHER: u32 = if HOST == ARM { INTEL } else { ARM };

    fn accepts(bytes: &[u8]) -> bool {
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(bytes).unwrap();
        file.rewind().unwrap();
        check(&mut file)
    }

    fn thin(cpu: u32, kind: u32) -> Vec<u8> {
        // mach_header_64 followed by a single LC_MAIN.
        let mut bytes: Vec<_> = [0xfeed_facf, cpu, 0, kind, 1, 24, 0, 0, 0x8000_0028, 24]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect();
        bytes.resize(56, 0);
        bytes
    }

    fn universal(wide: bool) -> Vec<u8> {
        let magic: u32 = if wide { 0xcafe_babf } else { 0xcafe_babe };
        let mut bytes = magic.to_be_bytes().to_vec();
        bytes.extend(2_u32.to_be_bytes());
        for (cpu, offset) in [(OTHER, 256_u32), (HOST, 512_u32)] {
            bytes.extend(cpu.to_be_bytes());
            bytes.extend(0_u32.to_be_bytes());
            if wide {
                bytes.extend(u64::from(offset).to_be_bytes());
                bytes.extend(56_u64.to_be_bytes());
                bytes.extend(8_u32.to_be_bytes());
                bytes.extend(0_u32.to_be_bytes());
            } else {
                bytes.extend(offset.to_be_bytes());
                bytes.extend(56_u32.to_be_bytes());
                bytes.extend(8_u32.to_be_bytes());
            }
        }
        bytes.resize(256, 0);
        bytes.extend(thin(OTHER, 2));
        bytes.resize(512, 0);
        bytes.extend(thin(HOST, 2));
        bytes
    }

    #[test]
    fn requires_a_native_executable() {
        assert!(accepts(&thin(HOST, 2)));
        assert!(!accepts(&thin(OTHER, 2)));
        assert!(!accepts(&thin(HOST, 6))); // MH_DYLIB
        assert!(!accepts(&thin(HOST, 2)[..32]));
        assert!(!accepts(b"#!/bin/sh\nexec /opt/bin/pi \"$@\"\n"));
        assert!(!accepts(b"\x7fELF"));
    }

    #[test]
    fn validates_the_native_slice_inside_each_universal_format() {
        for wide in [false, true] {
            let mut bytes = universal(wide);
            assert!(accepts(&bytes));
            assert!(!accepts(&bytes[..bytes.len() - 1]));
            bytes[512..].copy_from_slice(&thin(OTHER, 2));
            assert!(!accepts(&bytes));
            bytes[512..].copy_from_slice(&thin(HOST, 6));
            assert!(!accepts(&bytes));
        }
    }

    #[test]
    fn rejects_bad_table_bounds_and_excessive_counts() {
        let mut bytes = universal(true);
        bytes[48..56].copy_from_slice(&(u64::MAX - 1).to_be_bytes());
        assert!(!accepts(&bytes));
        let mut bytes = universal(false);
        bytes[36..40].copy_from_slice(&4_u32.to_be_bytes());
        assert!(!accepts(&bytes));
        let mut bytes = universal(false);
        bytes[16..20].copy_from_slice(&512_u32.to_be_bytes()); // overlapping slices
        assert!(!accepts(&bytes));
        let mut bytes = universal(false);
        bytes[4..8].copy_from_slice(&u32::MAX.to_be_bytes());
        assert!(!accepts(&bytes));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn accepts_the_running_macos_test_executable() {
        let mut file = File::open(std::env::current_exe().unwrap()).unwrap();
        assert!(check(&mut file));
    }
}
