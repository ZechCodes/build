//! A release small enough to serve from a test, whose engine is a script.

use super::release::{Member, Pin, Release, DECODER, ENCODER, PROGRAM, TOKENS};
use sha2::{Digest, Sha256};
use std::io::Write;
use wiremock::matchers::path;
use wiremock::{Mock, MockServer, ResponseTemplate};

const STEM: &str = "engine";
const LIBRARY: &[u8] = b"library";
/// Answers one line of JSON for each recording, whatever is in it.
pub(super) const HEARS_THE_CLIP: &str = "His nature must have been kindly.";

pub(super) fn compressed(bytes: &[u8]) -> Vec<u8> {
    let mut encoder = bzip2::write::BzEncoder::new(Vec::new(), bzip2::Compression::fast());
    encoder.write_all(bytes).unwrap();
    encoder.finish().unwrap()
}

pub(super) fn tarball(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut tar = tar::Builder::new(Vec::new());
    for (name, contents) in entries {
        let mut header = tar::Header::new_gnu();
        header.set_size(contents.len() as u64);
        header.set_mode(0o755);
        tar.append_data(&mut header, name, *contents).unwrap();
    }
    compressed(&tar.into_inner().unwrap())
}

/// An engine that prints `text` for every recording it is given.
pub(super) fn engine_saying(text: &str) -> String {
    format!(
        "#!/bin/sh\nfor it in \"$@\"; do case $it in *.wav) echo '{{\"text\": \" {text}\", \"tokens\": [\"a\"]}}';; esac; done\n"
    )
}

fn leaked(text: String) -> &'static str {
    Box::leak(text.into_boxed_str())
}

fn pin(name: &'static str, contents: &[u8]) -> Pin {
    Pin {
        name,
        bytes: contents.len() as u64,
        sha256: leaked(format!("{:x}", Sha256::digest(contents))),
    }
}

/// Serve a release whose engine is the script `program`.
pub(super) async fn release_with(program: &str) -> (MockServer, Release) {
    let server = MockServer::start().await;
    let archive = tarball(&[
        ("engine/bin/sherpa-onnx-offline", program.as_bytes()),
        ("engine/lib/library", LIBRARY),
    ]);
    let files: [(&'static str, Vec<u8>); 4] = [
        ("engine.tar.bz2", archive),
        (ENCODER, b"encoder".to_vec()),
        (DECODER, b"decoder".to_vec()),
        (TOKENS, b"tokens".to_vec()),
    ];
    let [archive, encoder, decoder, tokens] = files.each_ref().map(|(name, it)| pin(name, it));
    for (name, contents) in files {
        serve(
            &server,
            name,
            ResponseTemplate::new(200).set_body_bytes(contents),
        )
        .await;
    }
    let url = leaked(server.uri());
    let member = |folder: &str, name: &'static str, bytes: usize| Member {
        path: leaked(format!("{STEM}/{folder}/{name}")),
        name,
        bytes: bytes as u64,
    };
    let release = Release {
        id: "test-1",
        engine_url: url,
        archive,
        program: member("bin", PROGRAM, program.len()),
        library: member("lib", "library", LIBRARY.len()),
        model_url: url,
        model: [encoder, decoder, tokens],
        memory_bytes: 1,
    };
    (server, release)
}

pub(super) async fn serve(server: &MockServer, name: &str, answer: ResponseTemplate) {
    Mock::given(path(format!("/{name}")))
        .respond_with(answer)
        .mount(server)
        .await;
}
