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
        files: vec![],
    }
}

fn by_agent() -> PageSource {
    PageSource::Agent {
        agent_id: "agent-1".into(),
        location: Default::default(),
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
fn replacing_a_page_leaves_every_asset_version() {
    let (_dir, library) = library();
    let first = library.publish_asset(P, file(b"one")).unwrap();
    let asset = library.publish_asset(P, next(&first, b"two")).unwrap();
    publish(&library, "assets", "v1").unwrap();
    publish(&library, "assets", "v2").unwrap();
    assert_eq!(
        library.read(P).unwrap().assets,
        std::slice::from_ref(&asset)
    );
    assert_eq!(bytes(&library, &asset, 1), b"one");
    assert_eq!(bytes(&library, &asset, 2), b"two");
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

#[test]
fn one_read_answers_at_most_a_chunk_and_the_rest_by_offset() {
    let (_dir, library) = library();
    let chunk = usize::try_from(ASSET_READ_CHUNK_BYTES).unwrap();
    let mut content = vec![b'a'; chunk];
    content.extend(b"rest");
    let asset = library.publish_asset(P, file(&content)).unwrap();
    let read = |offset, length| {
        let piece = library.asset_piece(&at(&asset, 1, offset, length)).unwrap();
        b64decode(&piece.content_b64).unwrap()
    };
    for length in [None, Some(u64::MAX)] {
        assert!(read(0, length) == content[..chunk], "{length:?}");
        assert_eq!(read(ASSET_READ_CHUNK_BYTES, length), b"rest");
    }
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
fn a_project_holds_a_limited_number_of_asset_versions() {
    let (_dir, library) = library();
    let asset = library.publish_asset(P, file(b"one")).unwrap();
    let home = library.project_home(P);
    let mut catalog = Catalog::load(&library.files, &home).unwrap();
    let first = catalog.assets[0].versions[0].clone();
    catalog.assets[0].versions = (1..VERSIONS_MAX as u64)
        .map(|version| AssetVersion {
            version,
            ..first.clone()
        })
        .collect();
    catalog.commit(&library.files, &home).unwrap();

    library.publish_asset(P, next(&asset, b"last")).unwrap();
    let another = NewVersion {
        name: Some("Another".into()),
        ..file(b"another")
    };
    for more in [next(&asset, b"one more"), another] {
        let Err(LibraryError::Refused(message)) = library.publish_asset(P, more) else {
            panic!("the library took one version too many");
        };
        assert!(message.contains("2000 asset versions"), "{message}");
    }
    assert_eq!(
        Catalog::load(&library.files, &home).unwrap().versions(),
        VERSIONS_MAX
    );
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
        let refused = [
            library.publish_asset(P, file(b"one")).err(),
            publish(&library, "plan", "x").err(),
            library
                .install_page(P, page("assets", "x"), "now".into())
                .err(),
            library.remove_page(P, "assets").err(),
        ];
        for (index, error) in refused.into_iter().enumerate() {
            assert!(matches!(error, Some(LibraryError::Io(_))), "{index}");
        }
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
fn a_page_lists_a_limited_number_of_files() {
    let listing = |styles: usize, scripts: usize| {
        let manifest = serde_json::json!({
            "api": 1, "id": "plan", "title": "Plan",
            "styles": vec!["style.css"; styles], "scripts": vec!["page.js"; scripts]
        });
        with(&manifest.to_string(), "", "", "")
    };
    listing(16, 16).unwrap();
    let Err(LibraryError::Refused(message)) = listing(16, 17) else {
        panic!("a page listed 33 files");
    };
    assert!(message.contains("at most 32 styles and scripts"));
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

/// Links inside the library itself, which only something other than Build
/// could have put there.
#[cfg(unix)]
mod links {
    use super::*;
    use std::collections::BTreeMap;

    /// A library holding an asset and a page, with `part` of it moved outside
    /// and a link left in its place.
    struct Linked {
        dir: tempfile::TempDir,
        library: ProjectLibrary,
        asset: Asset,
        page: Page,
    }

    /// The first two are on the way to everything, the rest to the asset or
    /// to the page.
    const PARTS: [&str; 9] = [
        "",
        "library.json",
        "assets",
        "assets/ASSET",
        "assets/ASSET/v1",
        "pages",
        "pages/plan",
        "pages/plan/PAGE",
        "pages/plan/SOURCES",
    ];

    impl Linked {
        fn new(part: &str) -> Self {
            let (dir, library) = library();
            let asset = library.publish_asset(P, file(b"one")).unwrap();
            let page = publish(&library, "plan", "one").unwrap();
            let part = part
                .replace("ASSET", &asset.id)
                .replace("PAGE", &format!("v{}.html", page.version))
                .replace("SOURCES", &format!("v{}.json", page.version));
            let mut inside = library.project_home(P);
            if !part.is_empty() {
                inside.push(part);
            }
            let outside = dir.path().join("outside");
            std::fs::create_dir(&outside).unwrap();
            std::fs::rename(&inside, outside.join("moved")).unwrap();
            std::os::unix::fs::symlink(outside.join("moved"), &inside).unwrap();
            Self {
                dir,
                library,
                asset,
                page,
            }
        }

        fn outside(&self) -> BTreeMap<PathBuf, Vec<u8>> {
            let mut found = BTreeMap::new();
            let mut left = vec![self.dir.path().join("outside")];
            while let Some(path) = left.pop() {
                if path.is_dir() {
                    left.extend(
                        std::fs::read_dir(path)
                            .unwrap()
                            .map(|it| it.unwrap().path()),
                    );
                } else {
                    let content = std::fs::read(&path).unwrap();
                    found.insert(path, content);
                }
            }
            found
        }
    }

    /// Run `follows` on a library with each part linked, and name the parts
    /// whose link it followed.
    fn followed(follows: impl Fn(&str, &Linked) -> bool) -> Vec<&'static str> {
        PARTS
            .into_iter()
            .filter(|part| follows(part, &Linked::new(part)))
            .collect()
    }

    #[test]
    fn reading_follows_no_link() {
        let followed = followed(|part, linked| {
            let Linked { library, asset, .. } = linked;
            let to_both = !part.contains("assets") && !part.contains("pages");
            let catalog = to_both && library.read(P).is_ok();
            let asset =
                !part.contains("pages") && library.asset_piece(&at(asset, 1, 0, None)).is_ok();
            let page = !part.contains("assets") && library.page(P, "plan").is_ok();
            catalog || asset || page
        });
        assert!(followed.is_empty(), "followed: {followed:?}");
    }

    #[test]
    fn saving_changes_nothing_outside_the_library() {
        let followed = followed(|_, linked| {
            let before = linked.outside();
            // Refusing and replacing the link are both fine.
            let _ = linked.library.publish_asset(P, next(&linked.asset, b"two"));
            let _ = publish(&linked.library, "plan", "two");
            linked.outside() != before
        });
        assert!(followed.is_empty(), "followed: {followed:?}");
    }

    #[test]
    fn removing_a_page_changes_nothing_outside_the_library() {
        let followed = followed(|_, linked| {
            let before = linked.outside();
            let _ = linked.library.remove_page(P, &linked.page.id);
            linked.outside() != before
        });
        assert!(followed.is_empty(), "followed: {followed:?}");
    }

    #[test]
    fn a_linked_page_leaves_the_others_readable() {
        let linked = Linked::new("pages/plan");
        publish(&linked.library, "notes", "still here").unwrap();
        let refused = linked.library.page(P, "plan").unwrap_err();
        assert!(
            matches!(&refused, LibraryError::Io(why) if why.starts_with("cannot read the page")),
            "{refused:?}"
        );
        let notes = linked.library.page(P, "notes").unwrap();
        assert_eq!(notes.html, "still here");
    }

    /// People move Build's state to another disk and leave a link behind.
    #[test]
    fn a_library_whose_own_folder_is_behind_a_link_works() {
        for link in ["state", "state/project-library"] {
            let dir = tempfile::tempdir().unwrap();
            let disk = dir.path().join("disk");
            std::fs::create_dir(&disk).unwrap();
            let link = dir.path().join(link);
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(&disk, &link).unwrap();

            let library = ProjectLibrary::new(library_root(&dir.path().join("state")));
            let asset = library.publish_asset(P, file(b"one")).unwrap();
            publish(&library, "plan", "one").unwrap();
            assert_eq!(bytes(&library, &asset, 1), b"one");
            assert_eq!(library.page(P, "plan").unwrap().html, "one");
            library.remove_page(P, "plan").unwrap();
            assert!(library.read(P).unwrap().pages.is_empty());
        }
    }
}

#[test]
fn an_older_catalog_and_document_still_open_without_source_files() {
    let (_dir, library) = library();
    let published = publish(&library, "plan", "published copy").unwrap();
    let html = page_path(&library.project_home(P), "plan", published.version);
    let _ = std::fs::remove_file(html.with_extension("json"));
    let document = library.page(P, "plan").unwrap();
    assert_eq!(document.html, "published copy");
    let wire = serde_json::to_value(document).unwrap();
    assert!(wire.get("files").is_none());
    assert_eq!(
        wire["source"],
        serde_json::json!({"kind":"agent","agent_id":"agent-1"})
    );
}

#[test]
fn replacing_and_removing_a_page_cleans_up_the_published_sources() {
    let (_dir, library) = library();
    let publish = |script| {
        let bundle = with(&manifest("plan", "Plan"), "", "", script).unwrap();
        library
            .publish_page(P, bundle, by_agent(), "now".into())
            .unwrap()
    };
    let first = publish("one()");
    let second = publish("two()");
    let copy =
        |version| page_path(&library.project_home(P), "plan", version).with_extension("json");
    assert!(!copy(first.version).exists());
    assert!(copy(second.version).is_file());
    library.remove_page(P, "plan").unwrap();
    assert!(!copy(second.version).exists());
}
