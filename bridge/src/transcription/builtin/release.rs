//! The one engine and model this bridge can install, fixed by the digests it
//! was built with.
//!
//! The engine is sherpa-onnx's prebuilt `sherpa-onnx-offline`, which reads WAV
//! files and prints their words. The model is Moonshine Base, English only.

/// One upstream file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Pin {
    pub(super) name: &'static str,
    pub(super) bytes: u64,
    pub(super) sha256: &'static str,
}

/// A file inside the engine's archive.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Member {
    pub(super) path: &'static str,
    /// What it is called once installed.
    pub(super) name: &'static str,
    pub(super) bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Release {
    /// Names the installed folder, so another engine or model needs another id.
    pub(super) id: &'static str,
    pub(super) engine_url: &'static str,
    pub(super) archive: Pin,
    pub(super) program: Member,
    pub(super) library: Member,
    pub(super) model_url: &'static str,
    pub(super) model: [Pin; 3],
    /// Roughly the most memory a transcription uses, as measured.
    pub(super) memory_bytes: u64,
}

pub(super) const PROGRAM: &str = "sherpa-onnx-offline";
pub(super) const ENCODER: &str = "encoder_model.ort";
pub(super) const DECODER: &str = "decoder_model_merged.ort";
pub(super) const TOKENS: &str = "tokens.txt";

const ID: &str = "sherpa-onnx-2.0.4-moonshine-base-en";
const ENGINE_URL: &str = "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4";
const MODEL_URL: &str = "https://huggingface.co/csukuangfj2/sherpa-onnx-moonshine-base-en-quantized-2026-02-27/resolve/8f4d6c58c03d40bcea40043bb7120a878f2bbef6";
const MODEL: [Pin; 3] = [
    Pin {
        name: ENCODER,
        bytes: 31_326_816,
        sha256: "7c66495948d0d08ec1af454cd4b5514862ae6511e94712a60e6d83eaec8dc8cf",
    },
    Pin {
        name: DECODER,
        bytes: 109_424_400,
        sha256: "d9d7b333af34bc552580576ddcf248a1c6c839e0d3b43b09afb9376ed009899d",
    },
    Pin {
        name: TOKENS,
        bytes: 549_350,
        sha256: "2870d843e14c1e187bf1913a521562a63b53933814bd7f2145120468f494a049",
    },
];
const LINUX_MEMORY: u64 = 400_000_000;
const MACOS_MEMORY: u64 = 550_000_000;
/// Not measured, so the largest of the others.
const LINUX_ARM64_MEMORY: u64 = MACOS_MEMORY;

macro_rules! release {
    ($stem:literal, $archive_bytes:literal, $sha256:literal, program: $program:literal, $library:literal: $library_bytes:literal, $memory:expr) => {
        Release {
            id: ID,
            engine_url: ENGINE_URL,
            archive: Pin {
                name: concat!($stem, ".tar.bz2"),
                bytes: $archive_bytes,
                sha256: $sha256,
            },
            program: Member {
                path: concat!($stem, "/bin/sherpa-onnx-offline"),
                name: PROGRAM,
                bytes: $program,
            },
            library: Member {
                path: concat!($stem, "/lib/", $library),
                name: $library,
                bytes: $library_bytes,
            },
            model_url: MODEL_URL,
            model: MODEL,
            memory_bytes: $memory,
        }
    };
}

const MACOS_ARM64: Release = release!(
    "sherpa-onnx-v2.0.4-osx-arm64-shared-no-tts",
    30_081_908,
    "3cc8adbcccd438e6246c830ad27dff1bae7606fe83353a0af513b4c920dda824",
    program: 4_630_736,
    "libonnxruntime.dylib": 28_775_120,
    MACOS_MEMORY
);
const MACOS_X64: Release = release!(
    "sherpa-onnx-v2.0.4-osx-x64-shared-no-tts",
    33_829_674,
    "d91a4de138514c454adc7f5c684358e1a8d32b6478ea0ac53529b3ff0e72598c",
    program: 4_926_960,
    "libonnxruntime.dylib": 32_315_856,
    MACOS_MEMORY
);
const LINUX_X64: Release = release!(
    "sherpa-onnx-v2.0.4-linux-x64-shared-no-tts",
    41_877_951,
    "cfcec5d93bf52bd3d4653fe766a6cf6018ca2986563a4245617b9353c1eb1327",
    program: 5_313_432,
    "libonnxruntime.so": 27_026_609,
    LINUX_MEMORY
);
const LINUX_ARM64: Release = release!(
    "sherpa-onnx-v2.0.4-linux-aarch64-shared-cpu",
    43_867_763,
    "e17a7c8a8871863f7d6ea5521d33b1ac9700dbf5ee131772834fbe17a1eced4e",
    program: 3_544_808,
    "libonnxruntime.so": 34_606_912,
    LINUX_ARM64_MEMORY
);

impl Release {
    /// The release for `os` on `arch`, when upstream builds one.
    pub(super) fn built_for(os: &str, arch: &str) -> Option<Self> {
        match (os, arch) {
            ("macos", "aarch64") => Some(MACOS_ARM64),
            ("macos", "x86_64") => Some(MACOS_X64),
            ("linux", "x86_64") => Some(LINUX_X64),
            ("linux", "aarch64") => Some(LINUX_ARM64),
            _ => None,
        }
    }

    pub(super) fn download_bytes(&self) -> u64 {
        self.archive.bytes + self.model.iter().map(|pin| pin.bytes).sum::<u64>()
    }

    pub(super) fn installed_bytes(&self) -> u64 {
        self.installed_files().iter().map(|(_, bytes)| bytes).sum()
    }

    /// Every file of a finished install, with its size.
    pub(super) fn installed_files(&self) -> [(&'static str, u64); 5] {
        let [encoder, decoder, tokens] = self.model.map(|pin| (pin.name, pin.bytes));
        let [program, library] = [self.program, self.library].map(|it| (it.name, it.bytes));
        [program, library, encoder, decoder, tokens]
    }
}

/// One part of what is downloaded, for the people who use it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Notice {
    pub name: String,
    pub licence: String,
    pub url: String,
}

const NOTICES: [(&str, &str, &str); 12] = [
    (
        "sherpa-onnx",
        "Apache-2.0",
        "https://github.com/k2-fsa/sherpa-onnx",
    ),
    (
        "Moonshine Base (English), © 2025 Useful Sensors, Inc.",
        "MIT",
        "https://github.com/moonshine-ai/moonshine",
    ),
    (
        "ONNX Runtime, © Microsoft Corporation, and the parts it lists",
        "MIT",
        "https://github.com/microsoft/onnxruntime/blob/v1.28.2/ThirdPartyNotices.txt",
    ),
    (
        "Eigen",
        "MPL-2.0",
        "https://gitlab.com/libeigen/eigen/-/tree/5.0.1",
    ),
    (
        "kaldi-native-fbank",
        "Apache-2.0",
        "https://github.com/csukuangfj/kaldi-native-fbank",
    ),
    (
        "kaldi-decoder and kaldifst",
        "Apache-2.0",
        "https://github.com/k2-fsa/kaldi-decoder",
    ),
    (
        "OpenFst, © Google LLC",
        "Apache-2.0",
        "https://github.com/csukuangfj/openfst",
    ),
    (
        "simple-sentencepiece",
        "Apache-2.0",
        "https://github.com/pkufool/simple-sentencepiece",
    ),
    (
        "JSON for Modern C++, © Niels Lohmann",
        "MIT",
        "https://github.com/nlohmann/json",
    ),
    (
        "utf8proc",
        "MIT",
        "https://github.com/JuliaStrings/utf8proc",
    ),
    (
        "KISS FFT, © Mark Borgerding",
        "BSD-3-Clause",
        "https://github.com/mborgerding/kissfft",
    ),
    (
        "hclust-cpp, © Daniel Müllner and Christoph Dalitz",
        "BSD-2-Clause",
        "https://github.com/csukuangfj/hclust-cpp",
    ),
];

pub(super) fn notices() -> Vec<Notice> {
    NOTICES
        .map(|(name, licence, url)| Notice {
            name: name.into(),
            licence: licence.into(),
            url: url.into(),
        })
        .into()
}

#[cfg(test)]
mod tests {
    use super::*;

    const TARGETS: [(&str, &str); 4] = [
        ("macos", "aarch64"),
        ("macos", "x86_64"),
        ("linux", "x86_64"),
        ("linux", "aarch64"),
    ];

    #[test]
    fn every_bridge_target_has_a_release_pinned_over_https() {
        for (os, arch) in TARGETS {
            let release = Release::built_for(os, arch).unwrap();
            for url in [release.engine_url, release.model_url] {
                assert!(url.starts_with("https://"), "{url}");
            }
            for pin in release.model.iter().chain([&release.archive]) {
                assert_eq!(pin.sha256.len(), 64, "{}", pin.name);
                assert!(pin.sha256.bytes().all(|byte| byte.is_ascii_hexdigit()));
            }
            assert!((170_000_000..190_000_000).contains(&release.download_bytes()));
        }
        assert_eq!(Release::built_for("windows", "x86_64"), None);
    }

    #[test]
    fn the_archives_differ_and_the_model_does_not() {
        let releases = TARGETS.map(|(os, arch)| Release::built_for(os, arch).unwrap());
        let mut digests = releases.map(|release| release.archive.sha256);
        digests.sort_unstable();
        assert!(digests.windows(2).all(|pair| pair[0] != pair[1]));
        assert!(releases.iter().all(|release| release.model == MODEL));
    }
}
