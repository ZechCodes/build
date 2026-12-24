//! What an attachment is called and what it is typed as.
//!
//! A type decides what a reader does with a file: `image/*` and `video/*` are
//! drawn, everything else is a download. The user's own uploads are typed by
//! name, as they always were. An agent may attach any file, so an agent's file
//! is only typed as media when its bytes are that media, and never as markup.
//! A name nothing vouches for costs the preview, not the attachment.

use super::attachments::{capped_name, mime_hint, sanitize_attachment_name};
use std::path::Path;

/// How much of a file is read to type it. Every path that types a file reads
/// the same head, so one file types the same each time.
pub(in crate::app) const MIME_SNIFF_BYTES: usize = 8192;

/// The type that claims nothing, so a reader can only save the file.
const DOWNLOAD: &str = "application/octet-stream";
const SVG: &str = "image/svg+xml";

/// The longest name an agent's file is shown under: the longest most file
/// systems hold, so a file's own name is never cut.
const SHOWN_NAME_MAX_CHARS: usize = 255;

/// Whose tool put a file in front of the reader.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::app) enum AttachmentAuthor {
    User,
    Agent,
}

impl AttachmentAuthor {
    /// The type a descriptor records for the file at `path`.
    pub(in crate::app) fn mime(self, path: &Path, head: &[u8]) -> &'static str {
        match self {
            Self::User => mime_hint(path, head),
            Self::Agent => verified_mime(path, head),
        }
    }

    /// The name a descriptor shows. It is a label, not a place on this disk.
    pub(in crate::app) fn shown_name(self, raw: &str) -> String {
        match self {
            Self::User => sanitize_attachment_name(raw),
            Self::Agent => original_name(raw),
        }
    }
}

/// The type an attachment's bytes are served as. The store does not record who
/// attached a file, and a user's SVG picture needs its type to draw, so SVG
/// keeps it. Only a descriptor makes a reader draw one, and an agent's never
/// does.
pub(in crate::app) fn served_mime(path: &Path, head: &[u8]) -> &'static str {
    match verified_mime(path, head) {
        DOWNLOAD if mime_hint(path, head) == SVG => SVG,
        verified => verified,
    }
}

/// The type a file's name claims, when its bytes bear it out.
fn verified_mime(path: &Path, head: &[u8]) -> &'static str {
    let claimed = mime_hint(path, head);
    let verified = match family(claimed) {
        "image" | "video" | "audio" => proven_media(claimed, head),
        _ => is_what_it_says(claimed, head).then_some(claimed),
    };
    verified.unwrap_or(DOWNLOAD)
}

fn family(mime: &str) -> &str {
    mime.split('/').next().unwrap_or_default()
}

/// HTML is left out on purpose: a file an agent attaches is never markup a
/// reader renders.
fn is_what_it_says(claimed: &str, head: &[u8]) -> bool {
    match claimed {
        "application/pdf" => head.starts_with(b"%PDF-"),
        "text/plain" | "text/markdown" | "application/json" => is_text(head),
        _ => false,
    }
}

/// UTF-8 without a NUL. A character the end of a full head cut in half is not
/// held against the file.
fn is_text(head: &[u8]) -> bool {
    let cut_short =
        |error: std::str::Utf8Error| head.len() == MIME_SNIFF_BYTES && error.error_len().is_none();
    !head.contains(&0) && std::str::from_utf8(head).map_or_else(cut_short, |_| true)
}

/// One media type and the bytes that prove it.
struct Signature {
    mime: &'static str,
    is: fn(&[u8]) -> bool,
}

const fn signature(mime: &'static str, is: fn(&[u8]) -> bool) -> Signature {
    Signature { mime, is }
}

static SIGNATURES: [Signature; 16] = [
    signature("image/png", |head| head.starts_with(b"\x89PNG\r\n\x1a\n")),
    signature("image/jpeg", |head| head.starts_with(b"\xff\xd8\xff")),
    signature("image/gif", |head| {
        head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a")
    }),
    signature("image/webp", |head| is_riff(head, b"WEBP")),
    signature("image/bmp", |head| {
        head.starts_with(b"BM") && head.get(6..10) == Some(&[0; 4])
    }),
    signature("image/x-icon", |head| head.starts_with(b"\0\0\x01\0")),
    signature("video/mp4", is_iso_media),
    signature("video/webm", is_ebml),
    signature("video/quicktime", |head| {
        is_iso_media(head)
            || matches!(
                head.get(4..8),
                Some(b"moov" | b"mdat" | b"wide" | b"free" | b"skip")
            )
    }),
    signature("audio/mpeg", |head| {
        head.starts_with(b"ID3")
            || matches!(head, [0xff, second, ..] if second & 0xe0 == 0xe0 && second & 0x06 != 0)
    }),
    signature("audio/wav", |head| is_riff(head, b"WAVE")),
    signature("audio/mp4", is_iso_media),
    signature("audio/aac", |head| {
        head.starts_with(b"ID3") || matches!(head, [0xff, second, ..] if second & 0xf6 == 0xf0)
    }),
    signature("audio/flac", |head| head.starts_with(b"fLaC")),
    signature("audio/ogg", |head| head.starts_with(b"OggS")),
    // A browser records a voice message as WebM whatever its file is called.
    signature("audio/webm", is_ebml),
];

fn is_riff(head: &[u8], form: &[u8]) -> bool {
    head.starts_with(b"RIFF") && head.get(8..12) == Some(form)
}

fn is_iso_media(head: &[u8]) -> bool {
    head.get(4..8) == Some(b"ftyp")
}

fn is_ebml(head: &[u8]) -> bool {
    head.starts_with(b"\x1a\x45\xdf\xa3")
}

/// The media these bytes are, within the family the name claims: the claimed
/// type when it fits, else the one that does, so a JPEG called `.png` still
/// draws.
fn proven_media(claimed: &str, head: &[u8]) -> Option<&'static str> {
    let fitting = || {
        SIGNATURES
            .iter()
            .filter(|known| family(known.mime) == family(claimed) && (known.is)(head))
            .map(|known| known.mime)
    };
    fitting()
        .find(|mime| *mime == claimed)
        .or_else(|| fitting().next())
}

/// A file's own name, kept as it was: a leading dot and a `:` are part of it.
/// Only what would make it a path, or act on the screen showing it, goes.
fn original_name(raw: &str) -> String {
    let leaf = raw.rsplit(['/', '\\']).next().unwrap_or_default();
    let shown: String = leaf
        .chars()
        .map(|c| if c.is_control() { '-' } else { c })
        .collect();
    if shown.chars().all(|c| c == '.' || c.is_whitespace()) {
        return "attachment".to_string();
    }
    capped_name(&shown, SHOWN_NAME_MAX_CHARS)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(name: &str, head: &[u8]) -> &'static str {
        AttachmentAuthor::Agent.mime(Path::new(name), head)
    }

    #[test]
    fn media_is_typed_by_the_bytes_that_prove_it() {
        for (name, head, mime) in [
            ("a.png", &b"\x89PNG\r\n\x1a\n"[..], "image/png"),
            ("a.JPG", b"\xff\xd8\xff\xe0", "image/jpeg"),
            ("a.gif", b"GIF89a", "image/gif"),
            ("a.webp", b"RIFF\x10\0\0\0WEBP", "image/webp"),
            ("a.bmp", b"BM\x36\0\0\0\0\0\0\0", "image/bmp"),
            ("a.ico", b"\0\0\x01\0\x01\0", "image/x-icon"),
            ("a.mp4", b"\0\0\0\x18ftypmp42", "video/mp4"),
            ("a.mov", b"\0\0\0\x14ftypqt  ", "video/quicktime"),
            ("old.mov", b"\0\0\0\x08wide", "video/quicktime"),
            ("a.webm", b"\x1a\x45\xdf\xa3V_VP9", "video/webm"),
            ("voice.webm", b"\x1a\x45\xdf\xa3A_OPUS", "audio/webm"),
            ("voice.m4a", b"\0\0\0\x1cftypM4A ", "audio/mp4"),
            ("a.mp3", b"ID3\x04", "audio/mpeg"),
            ("bare.mp3", b"\xff\xfb\x90\x64", "audio/mpeg"),
            ("a.aac", b"\xff\xf1\x50\x80", "audio/aac"),
            ("a.wav", b"RIFF\x24\0\0\0WAVE", "audio/wav"),
            ("a.flac", b"fLaC", "audio/flac"),
            ("a.ogg", b"OggS", "audio/ogg"),
        ] {
            assert_eq!(agent(name, head), mime, "{name}");
            assert_eq!(served_mime(Path::new(name), head), mime, "{name}");
        }
    }

    #[test]
    fn a_name_the_bytes_do_not_bear_out_is_a_download() {
        for name in [
            "a.png", "a.jpg", "a.gif", "a.webp", "a.bmp", "a.ico", "a.mp4", "a.mov", "a.webm",
            "a.mp3", "a.m4a", "a.aac", "a.wav", "a.flac", "a.ogg", "a.pdf", "a.txt",
        ] {
            let head = b"\x7fELF\x02\x01\x01\0\0\0\0\0";
            assert_eq!(agent(name, head), DOWNLOAD, "{name}");
            assert_eq!(served_mime(Path::new(name), head), DOWNLOAD, "{name}");
        }
        assert_eq!(agent("page.png", b"<script>alert(1)</script>"), DOWNLOAD);
        assert_eq!(agent("clip.mp4", b"\x89PNG\r\n\x1a\n"), DOWNLOAD);
    }

    #[test]
    fn media_misnamed_within_its_family_is_typed_as_what_it_is() {
        assert_eq!(agent("photo.png", b"\xff\xd8\xff\xe0"), "image/jpeg");
        assert_eq!(agent("clip.mp4", b"\x1a\x45\xdf\xa3V_VP9"), "video/webm");
        assert_eq!(agent("voice.m4a", b"\x1a\x45\xdf\xa3"), "audio/webm");
    }

    #[test]
    fn markup_is_never_typed_as_markup_for_an_agents_file() {
        assert_eq!(agent("page.html", b"<!doctype html>"), DOWNLOAD);
        assert_eq!(agent("page.HTM", b"<!doctype html>"), DOWNLOAD);
        assert_eq!(agent("icon.svg", b"<svg onload=alert(1)>"), DOWNLOAD);
        let user = |name: &str| AttachmentAuthor::User.mime(Path::new(name), b"<svg/>");
        assert_eq!(user("icon.svg"), SVG);
    }

    #[test]
    fn a_stored_svg_is_served_for_the_users_picture_and_html_is_not() {
        let served = |name: &str| served_mime(Path::new(name), b"<svg/>");
        assert_eq!(served("icon.svg"), SVG);
        assert_eq!(served("page.html"), DOWNLOAD);
    }

    #[test]
    fn text_and_pdf_keep_their_types_when_they_are_that() {
        assert_eq!(agent("Makefile", b"all:\n"), "text/plain");
        assert_eq!(agent("notes.md", b"# Notes"), "text/markdown");
        assert_eq!(agent("a.json", b"{}"), "application/json");
        assert_eq!(agent("a.pdf", b"%PDF-1.7"), "application/pdf");
        assert_eq!(agent("a.log", b"\xff\xfe not text"), DOWNLOAD);
    }

    #[test]
    fn a_character_cut_by_the_end_of_the_head_is_still_text() {
        let mut head = vec![b'a'; MIME_SNIFF_BYTES - 1];
        head.push(0xc3);
        assert_eq!(agent("long.log", &head), "text/plain");
        assert_eq!(agent("short.log", b"caf\xc3"), DOWNLOAD);
    }

    #[test]
    fn an_agents_file_keeps_its_own_name() {
        let shown = |raw: &str| AttachmentAuthor::Agent.shown_name(raw);
        for name in [".env.example", "LICENSE", "run 12:30.log", "résumé.pdf"] {
            assert_eq!(shown(&format!("/tmp/work/{name}")), name);
        }
        let longest = format!("{}.tar.gz", "n".repeat(248));
        assert_eq!(shown(&longest), longest);
        assert_eq!(shown("../../etc/passwd"), "passwd");
        assert_eq!(shown("a\nb.txt"), "a-b.txt");
        assert_eq!(shown(".."), "attachment");
        let cut = shown(&format!("{}.pdf", "n".repeat(300)));
        assert_eq!(cut.chars().count(), SHOWN_NAME_MAX_CHARS);
        assert!(cut.ends_with(".pdf"));
        assert_eq!(AttachmentAuthor::User.shown_name("/x/.env"), "env");
    }
}
