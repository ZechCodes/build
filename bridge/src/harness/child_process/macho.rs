use std::fs::File;

pub(super) fn check(_file: &mut File) -> bool {
    false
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
