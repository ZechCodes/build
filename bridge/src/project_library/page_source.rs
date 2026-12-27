//! A page as an agent writes it — a folder with a `page.json` — and the one
//! HTML document Build makes of it. The document is untrusted: the app runs it
//! in an isolated frame, and nothing here is what keeps it there.

use serde::Deserialize;

use super::{wire::PageFile, LibraryError};

pub const MANIFEST: &str = "page.json";
/// The page API this Build offers. A page names the one it was written for.
pub const PAGE_API: u32 = 1;
/// The largest document a page may come to.
pub const PAGE_MAX_BYTES: usize = 512 * 1024;
/// Where the app, or a preview, puts the page API and the theme: before
/// anything the page brings.
pub const RUNTIME_MARKER: &str = "<!--build:page-runtime-->";

const ID_MAX_BYTES: usize = 40;
const TITLE_MAX_CHARS: usize = 40;
const FILES_MAX: usize = 32;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    api: u32,
    id: String,
    title: String,
    #[serde(default = "default_icon")]
    icon: String,
    #[serde(default = "default_html")]
    html: String,
    #[serde(default)]
    styles: Vec<String>,
    #[serde(default)]
    scripts: Vec<String>,
}

fn default_icon() -> String {
    "page".into()
}

fn default_html() -> String {
    "index.html".into()
}

/// A checked page, ready to store.
#[derive(Debug, PartialEq)]
pub struct PageBundle {
    pub api: u32,
    pub id: String,
    pub title: String,
    pub icon: String,
    pub html: String,
    pub files: Vec<PageFile>,
}

/// Check a page and make its document. `read` answers one of the page's files
/// by its path inside the folder.
pub fn bundle(
    read: &mut dyn FnMut(&str) -> Result<Vec<u8>, String>,
) -> Result<PageBundle, LibraryError> {
    // Collect the same bytes the document uses. Reopening each path for
    // View code could show a different script if an agent edits mid-publish.
    let mut files = Vec::new();
    let mut capture = |path: &str| {
        let content = text(read, path)?;
        if content.len() > PAGE_MAX_BYTES {
            return Err(refused(format!(
                "{path} is larger than {} KB",
                PAGE_MAX_BYTES / 1024
            )));
        }
        files.push(PageFile {
            path: path.to_owned(),
            text: content.clone(),
        });
        Ok(content)
    };
    let manifest: Manifest = serde_json::from_str(&capture(MANIFEST)?)
        .map_err(|error| refused(format!("{MANIFEST}: {error}")))?;
    check(&manifest)?;
    let markup = capture(&manifest.html)?;
    let lower = markup.to_ascii_lowercase();
    if lower.contains("<!doctype") || lower.contains("<html") {
        return Err(refused(format!(
            "{}: write only what goes inside the body; Build adds the rest",
            manifest.html
        )));
    }
    let styles = joined(&mut capture, &manifest.styles, "</style")?;
    let scripts = joined(&mut capture, &manifest.scripts, "</script")?;
    let title = escaped(&manifest.title);
    let html = format!(
        "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
         {RUNTIME_MARKER}\n<title>{title}</title>\n<style>\n{styles}</style>\n</head>\n\
         <body>\n{markup}\n<script>\n{scripts}</script>\n</body>\n</html>\n"
    );
    if html.len() > PAGE_MAX_BYTES {
        return Err(refused(format!(
            "the page is larger than {} KB; publish large files as assets",
            PAGE_MAX_BYTES / 1024
        )));
    }
    Ok(PageBundle {
        api: manifest.api,
        id: manifest.id,
        title: manifest.title.trim().to_owned(),
        icon: manifest.icon,
        html,
        files,
    })
}

fn check(manifest: &Manifest) -> Result<(), LibraryError> {
    if manifest.api != PAGE_API {
        return Err(refused(format!(
            "{MANIFEST}: this Build has page API {PAGE_API}, not {}",
            manifest.api
        )));
    }
    if !is_slug(&manifest.id) {
        return Err(refused(format!(
            "{MANIFEST}: id must be lowercase letters, digits and hyphens, at most {ID_MAX_BYTES}"
        )));
    }
    if !is_slug(&manifest.icon) {
        return Err(refused(format!("{MANIFEST}: icon must be an icon's name")));
    }
    let title = manifest.title.trim();
    if title.is_empty()
        || title.chars().count() > TITLE_MAX_CHARS
        || title.chars().any(char::is_control)
    {
        return Err(refused(format!(
            "{MANIFEST}: title must be one line of 1 to {TITLE_MAX_CHARS} characters"
        )));
    }
    if manifest.styles.len() + manifest.scripts.len() > FILES_MAX {
        return Err(refused(format!(
            "{MANIFEST}: a page may list at most {FILES_MAX} styles and scripts"
        )));
    }
    Ok(())
}

fn is_slug(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= ID_MAX_BYTES
        && text.starts_with(|c: char| c.is_ascii_lowercase())
        && text
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn joined(
    read: &mut dyn FnMut(&str) -> Result<String, LibraryError>,
    files: &[String],
    closing: &str,
) -> Result<String, LibraryError> {
    let mut all = String::new();
    for file in files {
        let content = read(file)?;
        if content.to_ascii_lowercase().contains(closing) {
            return Err(refused(format!(
                "{file}: it contains {closing}, which would end the block it goes in"
            )));
        }
        all.push_str(&content);
        all.push('\n');
    }
    Ok(all)
}

fn text(
    read: &mut dyn FnMut(&str) -> Result<Vec<u8>, String>,
    file: &str,
) -> Result<String, LibraryError> {
    let inside = std::path::Path::new(file)
        .components()
        .all(|part| matches!(part, std::path::Component::Normal(_)));
    if file.is_empty() || !inside {
        return Err(refused(format!(
            "{file:?} is not a path inside the page's folder"
        )));
    }
    String::from_utf8(read(file).map_err(LibraryError::Refused)?)
        .map_err(|_| refused(format!("{file}: it is not UTF-8 text")))
}

fn escaped(text: &str) -> String {
    text.trim()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn refused(message: String) -> LibraryError {
    LibraryError::Refused(message)
}
