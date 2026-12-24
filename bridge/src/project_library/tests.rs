use super::page_source::{bundle, PageBundle, PAGE_MAX_BYTES, RUNTIME_MARKER};
use super::*;
use crate::encoding::b64decode;
use std::collections::HashMap;

const P: &str = "project-1";

fn library() -> (tempfile::TempDir, ProjectLibrary) {
    let dir = tempfile::tempdir().unwrap();
    let library = ProjectLibrary::new(library_root(dir.path()));
    (dir, library)
}

fn file(content: &[u8]) -> NewVersion {
    NewVersion {
        asset_id: None,
        name: Some("Hero".into()),
        file_name: "hero.png".into(),
        mime: "image/png".into(),
        content: content.to_vec(),
        agent_id: "agent-1".into(),
        task: None,
        note: None,
        created_at: "2026-12-23T00:00:00Z".into(),
    }
}

fn next(asset: &Asset, content: &[u8]) -> NewVersion {
    NewVersion {
        asset_id: Some(asset.id.clone()),
        name: None,
        ..file(content)
    }
}

fn bytes(library: &ProjectLibrary, asset: &Asset, version: u64) -> Vec<u8> {
    let piece = library.asset_piece(&at(asset, version, 0, None)).unwrap();
    b64decode(&piece.content_b64).unwrap()
}

fn at(asset: &Asset, version: u64, offset: u64, length: Option<u64>) -> AssetParams {
    AssetParams {
        project_id: P.into(),
        asset_id: asset.id.clone(),
        version,
        offset,
        length,
    }
}

fn page(id: &str, text: &str) -> PageBundle {
    PageBundle {
        api: 1,
        id: id.into(),
        title: "Assets".into(),
        icon: "image".into(),
        html: text.into(),
    }
}

fn by_agent() -> PageSource {
    PageSource::Agent {
        agent_id: "agent-1".into(),
    }
}

fn publish(library: &ProjectLibrary, id: &str, text: &str) -> Result<Page, LibraryError> {
    library.publish_page(P, page(id, text), by_agent(), "now".into())
}

#[test]
fn a_refused_note_leaves_no_file_behind() {
    let (_dir, library) = library();
    let first = library.publish_asset(P, file(b"one")).unwrap();
    let long = NewVersion {
        note: Some("n".repeat(NOTE_MAX_CHARS + 1)),
        ..next(&first, b"two")
    };
    assert!(library.publish_asset(P, long).is_err());
    assert!(!asset_path(&library.project_home(P), &first.id, 2).exists());
}

#[test]
fn a_project_that_published_nothing_has_an_empty_library() {
    let (_dir, library) = library();
    let answer = library.read(P).unwrap();
    assert_eq!(answer.revision, 0);
    assert!(answer.pages.is_empty() && answer.assets.is_empty());
}

#[test]
fn a_second_version_leaves_the_first_downloadable() {
    let (dir, library) = library();
    let first = library.publish_asset(P, file(b"one")).unwrap();
    let second = library.publish_asset(P, next(&first, b"second")).unwrap();
    assert_eq!(second.id, first.id);
    assert_eq!(second.name, "Hero");
    let numbers: Vec<_> = second.versions.iter().map(|it| it.version).collect();
    assert_eq!(numbers, [1, 2]);
    // A bridge that starts again reads the same library.
    let reopened = ProjectLibrary::new(library_root(dir.path()));
    assert_eq!(bytes(&reopened, &second, 1), b"one");
    assert_eq!(bytes(&reopened, &second, 2), b"second");
    assert_eq!(reopened.read(P).unwrap().revision, 2);
}

#[test]
fn removing_a_page_leaves_every_asset_version() {
    let (_dir, library) = library();
    let first = library.publish_asset(P, file(b"one")).unwrap();
    let asset = library.publish_asset(P, next(&first, b"two")).unwrap();
    publish(&library, "assets", "v1").unwrap();
    library.remove_page(P, "assets").unwrap();
    let left = library.read(P).unwrap();
    assert!(left.pages.is_empty());
    assert_eq!(left.assets, std::slice::from_ref(&asset));
    assert_eq!(bytes(&library, &asset, 1), b"one");
    assert_eq!(bytes(&library, &asset, 2), b"two");
    assert!(matches!(
        library.page(P, "assets"),
        Err(LibraryError::NotFound(_))
    ));
}

#[test]
fn a_repeated_publish_adds_nothing() {
    let (_dir, library) = library();
    let first = library.publish_asset(P, file(b"one")).unwrap();
    assert_eq!(library.publish_asset(P, file(b"one")).unwrap(), first);
    assert_eq!(
        library.publish_asset(P, next(&first, b"one")).unwrap(),
        first
    );
    assert_eq!(library.read(P).unwrap().revision, 1);
}

#[test]
fn a_name_in_use_is_refused_and_the_refusal_names_the_asset() {
    let (_dir, library) = library();
    let first = library.publish_asset(P, file(b"one")).unwrap();
    let Err(LibraryError::Refused(message)) = library.publish_asset(P, file(b"two")) else {
        panic!("a second asset took the name");
    };
    assert!(message.contains(&first.id), "{message}");
}

#[test]
fn publishing_can_rename_an_asset() {
    let (_dir, library) = library();
    let first = library.publish_asset(P, file(b"one")).unwrap();
    let renamed = NewVersion {
        name: Some("Header".into()),
        ..next(&first, b"one")
    };
    let asset = library.publish_asset(P, renamed).unwrap();
    assert_eq!(asset.name, "Header");
    assert_eq!(asset.versions.len(), 1);
    assert_eq!(library.read(P).unwrap().assets, [asset]);
}

#[test]
fn an_asset_is_read_in_pieces() {
    let (_dir, library) = library();
    let asset = library.publish_asset(P, file(b"abcdef")).unwrap();
    let piece = library.asset_piece(&at(&asset, 1, 2, Some(3))).unwrap();
    assert_eq!(b64decode(&piece.content_b64).unwrap(), b"cde");
    assert_eq!((piece.size, piece.offset), (6, 2));
    let past = library.asset_piece(&at(&asset, 1, 99, None)).unwrap();
    assert_eq!(past.content_b64, "");
}

/// Not found on both roads to a client: as the library's own refusal, and as
/// the bare sentence a deferred read leaves of it.
fn reads_not_found(error: LibraryError) -> bool {
    let sentence = error.to_string();
    matches!(error, LibraryError::NotFound(_))
        && crate::api::ApiError::classify(sentence).code() == "not_found"
}

#[test]
fn only_what_the_catalog_names_is_read() {
    let (_dir, library) = library();
    let asset = library.publish_asset(P, file(b"one")).unwrap();
    let unknown = |asset_id: &str, version| {
        let params = AssetParams {
            asset_id: asset_id.into(),
            ..at(&asset, version, 0, None)
        };
        library.asset_piece(&params).is_err_and(reads_not_found)
    };
    assert!(unknown(&asset.id, 2));
    assert!(unknown("../assets", 1));
    assert!(library.page(P, "../../secret").is_err_and(reads_not_found));
    let elsewhere = AssetParams {
        project_id: "project-2".into(),
        ..at(&asset, 1, 0, None)
    };
    assert!(library.asset_piece(&elsewhere).is_err());
}

#[test]
fn a_page_is_replaced_in_place() {
    let (_dir, library) = library();
    publish(&library, "assets", "v1").unwrap();
    publish(&library, "plan", "plan").unwrap();
    publish(&library, "assets", "v2").unwrap();
    assert_eq!(library.page(P, "assets").unwrap().html, "v2");
    let ids: Vec<_> = library
        .read(P)
        .unwrap()
        .pages
        .into_iter()
        .map(|p| p.id)
        .collect();
    assert_eq!(ids, ["assets", "plan"]);
}

/// A browser knows a page's document by its version alone.
#[test]
fn a_page_published_again_after_its_removal_takes_a_version_never_used() {
    let (dir, library) = library();
    let first = publish(&library, "assets", "one").unwrap().version;
    let second = publish(&library, "assets", "two").unwrap().version;
    library.remove_page(P, "assets").unwrap();
    // The bridge may have started again in between.
    let reopened = ProjectLibrary::new(library_root(dir.path()));
    let third = publish(&reopened, "assets", "three").unwrap().version;
    assert!(first < second && second < third, "{first} {second} {third}");
    let document = reopened.page(P, "assets").unwrap();
    assert_eq!((document.version, document.html.as_str()), (third, "three"));
}

#[test]
fn a_project_holds_a_limited_number_of_pages() {
    let (_dir, library) = library();
    for index in 0..PAGES_MAX {
        publish(&library, &format!("page-{index}"), "x").unwrap();
    }
    assert!(publish(&library, "one-more", "x").is_err());
    assert!(publish(&library, "page-0", "y").is_ok());
}

#[test]
fn builds_own_page_is_kept_current_until_an_agent_or_a_removal_takes_over() {
    let (_dir, library) = library();
    let install = |text| library.install_page(P, page("assets", text), "now".into());
    let html = || library.page(P, "assets").map(|it| (it.version, it.html));
    install("v1").unwrap();
    install("v1").unwrap();
    assert_eq!(html().unwrap(), (1, "v1".into()));
    install("v2").unwrap();
    assert_eq!(html().unwrap(), (2, "v2".into()));
    publish(&library, "assets", "agent's").unwrap();
    install("v3").unwrap();
    assert_eq!(html().unwrap().1, "agent's");
    library.remove_page(P, "assets").unwrap();
    install("v3").unwrap();
    assert!(html().is_err());
    publish(&library, "assets", "back").unwrap();
    assert_eq!(html().unwrap().1, "back");
}

#[test]
fn a_damaged_or_newer_catalog_is_never_overwritten() {
    let (_dir, library) = library();
    let home = library.project_home(P);
    std::fs::create_dir_all(&home).unwrap();
    let newer = r#"{"format":2,"revision":4,"pages":[],"assets":[],"removed_pages":[]}"#;
    for content in ["{", newer] {
        std::fs::write(home.join("library.json"), content).unwrap();
        assert!(library.read(P).is_err());
        assert!(library.publish_asset(P, file(b"one")).is_err());
        assert_eq!(
            std::fs::read_to_string(home.join("library.json")).unwrap(),
            content
        );
    }
}

#[tokio::test]
async fn each_change_is_announced_and_a_slow_listener_reads_everything_again() {
    let (_dir, library) = library();
    let mut changes = library.changes();
    let mut slow = library.changes();
    publish(&library, "assets", "v1").unwrap();
    assert_eq!(
        changes.next().await.unwrap(),
        LibraryChange {
            project_id: Some(P.into()),
            revision: 1
        }
    );
    for index in 0..=BACKLOG {
        publish(&library, "assets", &index.to_string()).unwrap();
    }
    assert_eq!(slow.next().await.unwrap().project_id, None);
}

fn made(files: &[(&str, &str)]) -> Result<PageBundle, LibraryError> {
    let files: HashMap<_, _> = files.iter().copied().collect();
    bundle(&mut |name| {
        files
            .get(name)
            .map(|text| text.as_bytes().to_vec())
            .ok_or_else(|| format!("no {name}"))
    })
}

fn manifest(id: &str, title: &str) -> String {
    serde_json::json!({
        "api": 1, "id": id, "title": title, "icon": "chart",
        "styles": ["style.css"], "scripts": ["page.js"]
    })
    .to_string()
}

fn with(
    manifest: &str,
    markup: &str,
    style: &str,
    script: &str,
) -> Result<PageBundle, LibraryError> {
    made(&[
        ("page.json", manifest),
        ("index.html", markup),
        ("style.css", style),
        ("page.js", script),
    ])
}

#[test]
fn a_page_folder_becomes_one_document_with_the_runtime_first() {
    let made = with(
        &manifest("burn-down", "R&D <b>"),
        "<h1>Hi</h1>",
        "h1{}",
        "go()",
    )
    .unwrap();
    assert_eq!(
        (made.id.as_str(), made.title.as_str()),
        ("burn-down", "R&D <b>")
    );
    let place = |text: &str| made.html.find(text).unwrap_or_else(|| panic!("no {text}"));
    let order = [
        RUNTIME_MARKER,
        "<title>R&amp;D &lt;b&gt;</title>",
        "h1{}",
        "<h1>Hi</h1>",
        "go()",
    ]
    .map(place);
    assert!(order.is_sorted(), "{}", made.html);
}

#[test]
fn a_page_that_is_not_well_formed_is_refused_with_the_reason() {
    let good = manifest("plan", "Plan");
    let refused = |answer: Result<PageBundle, LibraryError>, why: &str| {
        let Err(LibraryError::Refused(message)) = answer else {
            panic!("accepted: {why}");
        };
        assert!(message.contains(why), "{message}");
    };
    refused(with("{", "", "", ""), "page.json");
    refused(with(&manifest("Plan", "Plan"), "", "", ""), "id must be");
    refused(with(&manifest("plan", " "), "", "", ""), "title must be");
    refused(with(&manifest("plan", "a\nb"), "", "", ""), "title must be");
    refused(with(&good, "<!DOCTYPE html>", "", ""), "inside the body");
    refused(with(&good, "", "</STYLE>", ""), "style.css");
    refused(with(&good, "", "", "'</script>'"), "page.js");
    refused(
        with(&good, &"x".repeat(PAGE_MAX_BYTES), "", ""),
        "larger than",
    );
    refused(made(&[("page.json", &good)]), "no index.html");
    let newer = r#"{"api":2,"id":"plan","title":"Plan"}"#;
    refused(with(newer, "", "", ""), "page API 1");
    for path in ["../x.css", "/etc/passwd", ""] {
        let outside = format!(r#"{{"api":1,"id":"plan","title":"Plan","styles":["{path}"]}}"#);
        refused(with(&outside, "", "", ""), "inside the page's folder");
    }
}
