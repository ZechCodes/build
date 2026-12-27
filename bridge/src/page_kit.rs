//! What Build ships for people and agents who write project pages (#410): the
//! page API client, the base styles, a starter, the Assets page and the skill
//! that explains them. `buildctl --env <channel> pages …` hands them out; it
//! reads no configuration and opens no state.

use std::fs;
use std::path::{Path, PathBuf};

use crate::project_library::page_source::{self, PageBundle};

pub const SKILL: &str = include_str!("../runtime/pages/SKILL.md");
const RUNTIME: &str = include_str!("../runtime/pages/runtime.js");
const BASE: &str = include_str!("../runtime/pages/base.css");
const PREVIEW: &str = include_str!("../runtime/pages/preview.js");

type Template = [(&'static str, &'static str); 4];

macro_rules! template {
    ($folder:literal) => {
        [
            (
                "page.json",
                include_str!(concat!("../runtime/pages/", $folder, "/page.json")),
            ),
            (
                "index.html",
                include_str!(concat!("../runtime/pages/", $folder, "/index.html")),
            ),
            (
                "style.css",
                include_str!(concat!("../runtime/pages/", $folder, "/style.css")),
            ),
            (
                "page.js",
                include_str!(concat!("../runtime/pages/", $folder, "/page.js")),
            ),
        ]
    };
}

const STARTER: Template = template!("starter");
const ASSETS: Template = template!("assets");
const JSON_EDITOR: Template = template!("json-editor");

const USAGE: &str = "usage: buildctl --env <channel> pages skill
       buildctl --env <channel> pages init <folder> [--template starter|assets|json-editor]
       buildctl --env <channel> pages preview <folder> [--out <file.html>]";

/// The Assets page this Build ships.
pub fn assets_page() -> Result<PageBundle, String> {
    page_source::bundle(&mut |file| {
        ASSETS
            .iter()
            .find(|(name, _)| *name == file)
            .map(|(_, text)| text.as_bytes().to_vec())
            .ok_or_else(|| format!("{file} is not part of the Assets page"))
    })
    .map_err(|error| error.to_string())
}

/// Run one `pages` command and answer what it prints.
pub fn run(args: &[String]) -> Result<String, String> {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        ["skill"] => Ok(SKILL.to_owned()),
        ["init", folder] => init(Path::new(folder), &STARTER),
        ["init", folder, "--template", "starter"] => init(Path::new(folder), &STARTER),
        ["init", folder, "--template", "assets"] => init(Path::new(folder), &ASSETS),
        ["init", folder, "--template", "json-editor"] => init(Path::new(folder), &JSON_EDITOR),
        ["preview", folder] => {
            let folder = PathBuf::from(folder);
            let out = folder.with_extension("preview.html");
            preview(&folder, &out)
        }
        ["preview", folder, "--out", out] => preview(Path::new(folder), Path::new(out)),
        _ => Err(USAGE.to_owned()),
    }
}

/// Write a template into a new or empty folder. Nothing is overwritten.
fn init(folder: &Path, template: &Template) -> Result<String, String> {
    let at = |error: std::io::Error| format!("{}: {error}", folder.display());
    fs::create_dir_all(folder).map_err(at)?;
    if fs::read_dir(folder).map_err(at)?.next().is_some() {
        return Err(format!("{} is not empty", folder.display()));
    }
    for (name, text) in template {
        fs::write(folder.join(name), text).map_err(at)?;
    }
    Ok(format!(
        "Wrote {}. Edit page.json first: its id names the page.\n",
        folder.display()
    ))
}

fn preview(folder: &Path, out: &Path) -> Result<String, String> {
    let page = page_source::bundle(&mut |file| {
        fs::read(folder.join(file)).map_err(|error| format!("{file}: {error}"))
    })
    .map_err(|error| error.to_string())?;
    fs::write(out, preview_document(&page))
        .map_err(|error| format!("{}: {error}", out.display()))?;
    Ok(format!(
        "Wrote {}. Open it in a browser; add #dark or #light to pick a theme.\n",
        out.display()
    ))
}

/// One file that shows `page` with sample data, under the app's own policy.
fn preview_document(page: &PageBundle) -> String {
    let given = serde_json::json!({
        "document": page.html,
        "runtime": RUNTIME,
        "base": BASE,
        "title": page.title,
    })
    .to_string()
    // Inside a script, only this could end it early.
    .replace('<', "\\u003c");
    format!(
        "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
         <meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; \
         script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:\">\n\
         <style>html,body{{height:100%;margin:0}}iframe{{display:block;width:100%;height:100%;border:0}}\
         output{{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);max-width:90vw;\
         padding:8px 14px;border-radius:8px;background:#1b1b1f;color:#fff;font:14px system-ui}}\
         output[hidden]{{display:none}}</style>\n</head>\n<body>\n\
         <iframe sandbox=\"allow-scripts\"></iframe>\n<output hidden></output>\n\
         <script>\n{PREVIEW}({given});\n</script>\n</body>\n</html>\n"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_library::page_source::{PAGE_API, RUNTIME_MARKER};

    fn command(args: &[&str]) -> Result<String, String> {
        run(&args.iter().map(ToString::to_string).collect::<Vec<_>>())
    }

    #[test]
    fn the_assets_page_is_a_page_like_any_other() {
        let page = assets_page().unwrap();
        assert_eq!((page.id.as_str(), page.api), ("assets", PAGE_API));
        assert!(page.html.contains(RUNTIME_MARKER));
    }

    #[test]
    fn a_new_folder_previews_as_written() {
        let home = tempfile::tempdir().unwrap();
        for template in ["starter", "assets", "json-editor"] {
            let folder = home.path().join(template);
            let folder = folder.to_str().unwrap();
            command(&["init", folder, "--template", template]).unwrap();
            assert!(command(&["init", folder])
                .unwrap_err()
                .contains("not empty"));

            let out = home.path().join(format!("{template}.html"));
            command(&["preview", folder, "--out", out.to_str().unwrap()]).unwrap();
            let made = fs::read_to_string(out).unwrap();
            assert!(made.contains("default-src 'none'"));
            // The host's own script and the policy are the only markup in it.
            assert_eq!(made.matches("</script>").count(), 1, "{template}");
        }
    }

    #[test]
    fn a_page_that_cannot_be_published_cannot_be_previewed() {
        let home = tempfile::tempdir().unwrap();
        let folder = home.path().join("page");
        command(&["init", folder.to_str().unwrap()]).unwrap();
        fs::write(folder.join("index.html"), "<html>").unwrap();
        let refused = command(&["preview", folder.to_str().unwrap()]).unwrap_err();
        assert!(refused.contains("inside the body"), "{refused}");
    }

    #[test]
    fn the_skill_covers_the_commands_and_the_api() {
        for words in [
            "pages init",
            ".build-pages/",
            "--template json-editor",
            "files.readJson",
            "files.writeJson",
            "files.onChange",
            "pages preview",
            "publish_page",
            "publish_asset",
            "requests.open",
            "--build-accent",
            "390",
        ] {
            assert!(SKILL.contains(words), "{words}");
        }
        assert_eq!(command(&["skill"]).unwrap(), SKILL);
        assert!(command(&["publish"]).unwrap_err().starts_with("usage:"));
    }
}
