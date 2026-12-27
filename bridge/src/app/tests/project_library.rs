//! An agent's assets and pages through the app (#410): whose project they go
//! to, which task they may name, and what outlives what.

use super::project_agent::added_project;
use super::project_coordinator::{a_repo, a_state_root, add_worker, booted, ensure};
use super::*;
use crate::mcp::BridgeAction;
use crate::project_library::wire::{AssetParams, Library};
use crate::project_library::NewVersion;

struct Fixture {
    _home: tempfile::TempDir,
    _state: tempfile::TempDir,
    files: tempfile::TempDir,
    state: AppState,
    project_id: String,
    owner: String,
    worker: String,
}

impl Fixture {
    fn new() -> Self {
        let (home, repo) = a_repo();
        let (state_home, root) = a_state_root();
        let mut state = booted(&root);
        let project_id = added_project(&mut state, &repo);
        let owner = ensure(&mut state, &project_id);
        let worker = add_worker(&mut state, &owner, json!({}));
        Self {
            _home: home,
            _state: state_home,
            files: tempfile::tempdir().unwrap(),
            state,
            project_id,
            owner,
            worker,
        }
    }

    fn act(&mut self, action: BridgeAction) -> Result<Value, String> {
        self.state.agent_action(&self.owner, &self.worker, action)
    }

    fn file(&self, name: &str, content: &[u8]) -> String {
        let path = self.files.path().join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, content).unwrap();
        path.to_str().unwrap().to_owned()
    }

    fn publish(&mut self, content: &[u8], asset_id: Option<&str>) -> Value {
        let path = self.file("brief.md", content);
        self.act(asset(path, asset_id, None)).unwrap()
    }

    fn library(&self) -> Library {
        self.state.project_library.read(&self.project_id).unwrap()
    }

    fn bytes(&self, asset_id: &str, version: u64) -> Vec<u8> {
        let piece = self
            .state
            .project_library
            .asset_piece(&AssetParams {
                project_id: self.project_id.clone(),
                asset_id: asset_id.into(),
                version,
                offset: 0,
                length: None,
            })
            .unwrap();
        crate::encoding::b64decode(&piece.content_b64).unwrap()
    }

    /// The project's library folder, with an asset published into it.
    #[cfg(unix)]
    fn library_home(&mut self) -> std::path::PathBuf {
        self.publish(b"one", None);
        let home = self.state.project_library.project_home(&self.project_id);
        std::fs::create_dir_all(home.join("pages")).unwrap();
        home
    }

    /// Move `folder` out of the library, with a file of the user's in it, and
    /// leave a link to it in its place.
    #[cfg(unix)]
    fn linked_outside(&self, folder: &std::path::Path) -> std::path::PathBuf {
        let outside = self.files.path().join("outside");
        std::fs::rename(folder, &outside).unwrap();
        std::fs::write(outside.join("kept"), "kept").unwrap();
        std::os::unix::fs::symlink(&outside, folder).unwrap();
        outside
    }

    #[cfg(unix)]
    fn delete_project(&mut self) -> Value {
        self.state.handle(req(
            "project.delete",
            json!({ "project_id": self.project_id, "confirm": true }),
        ))
    }
}

fn asset(path: String, asset_id: Option<&str>, task_id: Option<&str>) -> BridgeAction {
    BridgeAction::PublishAsset {
        path,
        asset_id: asset_id.map(str::to_owned),
        name: None,
        task_id: task_id.map(str::to_owned),
        note: None,
    }
}

#[tokio::test]
async fn every_version_outlives_the_file_it_came_from() {
    let mut fx = Fixture::new();
    let first = fx.publish(b"# One", None);
    let id = first["asset_id"].as_str().unwrap().to_owned();
    assert_eq!(first["version"]["version"], 1, "{first}");
    assert_eq!(first["version"]["agent_id"], fx.worker);

    let second = fx.publish(b"# Two", Some(&id));
    assert_eq!(second["version"]["version"], 2, "{second}");
    std::fs::remove_file(fx.files.path().join("brief.md")).unwrap();

    assert_eq!(fx.bytes(&id, 1), b"# One");
    assert_eq!(fx.bytes(&id, 2), b"# Two");
}

#[tokio::test]
async fn the_first_asset_brings_the_assets_page_and_removing_it_keeps_the_versions() {
    let mut fx = Fixture::new();
    let id = fx.publish(b"one", None)["asset_id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(fx.library().pages[0].id, "assets");

    fx.act(BridgeAction::RemovePage {
        page_id: "assets".into(),
    })
    .unwrap();
    fx.publish(b"two", Some(&id));

    let library = fx.library();
    assert!(library.pages.is_empty(), "a removed page came back");
    assert_eq!(library.assets[0].versions.len(), 2);
    assert_eq!(fx.bytes(&id, 1), b"one");
}

#[tokio::test]
async fn an_agent_adds_a_second_page_from_a_folder() {
    let mut fx = Fixture::new();
    fx.publish(b"one", None);
    fx.file(
        "plan/page.json",
        br#"{"api":1,"id":"launch-plan","title":"Launch plan"}"#,
    );
    fx.file("plan/index.html", b"<h1>Launch</h1>");
    let path = fx.files.path().join("plan").to_str().unwrap().to_owned();

    let published = fx.act(BridgeAction::PublishPage { path }).unwrap();

    assert!(published["page"]["source"].get("folder").is_none());
    let pages = fx.library().pages;
    assert_eq!(
        published["page"]["version"], pages[1].version,
        "{published}"
    );
    let ids: Vec<_> = pages.into_iter().map(|it| it.id).collect();
    assert_eq!(ids, ["assets", "launch-plan"]);
}

#[tokio::test]
async fn an_asset_names_only_a_task_of_its_own_project() {
    let mut fx = Fixture::new();
    let (_other_home, other_repo) = a_repo();
    let other = added_project(&mut fx.state, &other_repo);
    let mut filed = |project: &str| {
        let made = fx.state.handle(req(
            "tasks.create",
            json!({ "project_id": project, "title": "Draw it" }),
        ));
        made["result"]["task"]["id"].as_str().unwrap().to_owned()
    };
    let (own, foreign) = (filed(&fx.project_id.clone()), filed(&other));
    let path = fx.file("a.txt", b"a");

    let refused = fx
        .act(asset(path.clone(), None, Some(&foreign)))
        .unwrap_err();
    assert!(refused.contains("unknown task_id"), "{refused}");
    assert!(fx.library().assets.is_empty());

    let made = fx.act(asset(path, None, Some(&own))).unwrap();
    assert_eq!(made["version"]["task"]["title"], "Draw it", "{made}");
}

#[cfg(unix)]
#[tokio::test]
async fn a_link_is_never_followed_into_the_library() {
    let mut fx = Fixture::new();
    let target = fx.file("secret.txt", b"not yours");
    let link = fx.files.path().join("link.txt");
    std::os::unix::fs::symlink(target, &link).unwrap();
    let refused = fx.act(asset(link.to_str().unwrap().into(), None, None));
    assert!(refused.is_err());
    assert!(fx.library().assets.is_empty());
}

/// A page folder is read file by file, and each is checked by itself.
#[cfg(unix)]
#[tokio::test]
async fn a_page_folder_that_links_to_a_file_is_refused() {
    let whole: [(&str, &[u8]); 4] = [
        (
            "page.json",
            br#"{"api":1,"id":"plan","title":"Plan","styles":["style.css"],"scripts":["page.js"]}"#,
        ),
        ("index.html", b"<h1>Plan</h1>"),
        ("style.css", b"h1{}"),
        ("page.js", b"go()"),
    ];
    let mut fx = Fixture::new();
    for (name, content) in whole {
        fx.file(&format!("plan/{name}"), content);
    }
    let folder = fx.files.path().join("plan");
    let path = folder.to_str().unwrap().to_owned();
    for (name, _) in whole {
        let kept = fx.files.path().join(name);
        std::fs::rename(folder.join(name), &kept).unwrap();
        std::os::unix::fs::symlink(&kept, folder.join(name)).unwrap();
        let refused = fx.act(BridgeAction::PublishPage { path: path.clone() });
        assert!(refused.is_err(), "{name}");
        assert!(fx.library().pages.is_empty(), "{name}");
        std::fs::rename(&kept, folder.join(name)).unwrap();
    }
    fx.act(BridgeAction::PublishPage { path }).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn deleting_the_project_follows_no_link_out_of_its_library() {
    for part in ["assets", "pages"] {
        let mut fx = Fixture::new();
        let home = fx.library_home();
        let outside = fx.linked_outside(&home.join(part));
        let deleted = fx.delete_project();
        assert_eq!(deleted["ok"], true, "{part}: {deleted}");
        assert!(std::fs::symlink_metadata(&home).is_err(), "{part}");
        assert!(outside.join("kept").exists(), "{part}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn a_project_whose_library_folder_is_a_link_is_not_deleted() {
    let mut fx = Fixture::new();
    let home = fx.library_home();
    let outside = fx.linked_outside(&home);

    let refused = fx.delete_project();
    assert_eq!(refused["ok"], false, "{refused}");
    let error = refused["error"].as_str().unwrap();
    assert!(error.contains("is a link"), "{error}");
    assert!(error.contains(home.to_str().unwrap()), "{error}");
    assert!(fx.state.projects.get(&fx.project_id).is_some());
    assert!(fx.state.project_deletion_records().unwrap().is_empty());
    assert_eq!(std::fs::read_link(&home).unwrap(), outside);
    for kept in ["kept", "assets", "library.json"] {
        assert!(outside.join(kept).exists(), "{kept}");
    }

    std::fs::remove_file(&home).unwrap();
    let deleted = fx.delete_project();
    assert_eq!(deleted["ok"], true, "{deleted}");
    assert!(fx.state.projects.get(&fx.project_id).is_none());
    assert!(outside.join("kept").exists());
}

#[tokio::test]
async fn deleting_the_project_removes_its_library_and_no_other() {
    let mut fx = Fixture::new();
    fx.publish(b"one", None);
    let home = fx.state.project_library.project_home(&fx.project_id);
    let (_other_home, other_repo) = a_repo();
    let other = added_project(&mut fx.state, &other_repo);
    let content = b"another project's";
    let others = NewVersion {
        asset_id: None,
        name: None,
        file_name: "brief.md".into(),
        mime: "text/markdown".into(),
        content: content.to_vec(),
        agent_id: "agent-1".into(),
        task: None,
        note: None,
        created_at: "2026-12-23T00:00:00Z".into(),
    };
    let library = fx.state.project_library.clone();
    let kept = library.publish_asset(&other, others).unwrap();
    assert!(home.exists());

    let deleted = fx.state.handle(req(
        "project.delete",
        json!({ "project_id": fx.project_id, "confirm": true }),
    ));
    assert_eq!(deleted["ok"], true, "{deleted}");
    assert!(!home.exists());
    let piece = library
        .asset_piece(&AssetParams {
            project_id: other,
            asset_id: kept.id,
            version: 1,
            offset: 0,
            length: None,
        })
        .unwrap();
    assert_eq!(
        crate::encoding::b64decode(&piece.content_b64).unwrap(),
        content
    );
}

/// Everything the wire answers of the library as it stands: what a browser
/// showing the project could ask for.
fn wire_answers(fx: &mut Fixture) -> Value {
    let project_id = fx.project_id.clone();
    let mut ask = |method: &str, mut params: Value| {
        params["project_id"] = json!(project_id);
        let reply = fx.state.handle(req(method, params));
        assert_eq!(reply["ok"], true, "{method}: {reply}");
        reply["result"].clone()
    };
    let library = ask("project.library", json!({}));
    let ids = |list: &Value| list.as_array().unwrap().clone();
    let pages: Vec<_> = ids(&library["pages"])
        .iter()
        .map(|page| ask("project.page", json!({ "page_id": page["id"] })))
        .collect();
    let mut files = vec![];
    for asset in ids(&library["assets"]) {
        for version in ids(&asset["versions"]) {
            files.push(ask(
                "project.asset_read",
                json!({ "asset_id": asset["id"], "version": version["version"], "offset": 0 }),
            ));
        }
    }
    json!({ "library": library, "pages": pages, "files": files })
}

/// What `spa/test/browser/projectPages.test.js` shows in a browser: the
/// library after a first version, after its next one and a second page, and
/// after another page took the second one's id.
#[tokio::test]
async fn project_library_wire_probe() {
    let mut fx = Fixture::new();
    let filed = fx.state.handle(req(
        "tasks.create",
        json!({ "project_id": fx.project_id, "title": "Draw the launch hero" }),
    ));
    let task_id = filed["result"]["task"]["id"].as_str().unwrap().to_owned();
    let designs = Path::new(env!("CARGO_MANIFEST_DIR")).join("../design/landing-review");
    let picture = |name: &str| std::fs::read(designs.join(name)).unwrap();
    let hero = |path: String, asset_id: Option<String>, note: &str| BridgeAction::PublishAsset {
        path,
        asset_id,
        name: Some("Launch hero".into()),
        task_id: Some(task_id.clone()),
        note: Some(note.into()),
    };

    fx.publish(b"# Launch brief\n\nOne page, two pictures.\n", None);
    let archive = fx.file("sources.bin", &[0, 159, 146, 150]);
    fx.act(asset(archive, None, None)).unwrap();
    let first = fx.file("hero-first.png", &picture("phone-activity.png"));
    let made = fx.act(hero(first, None, "First pass")).unwrap();
    let before = wire_answers(&mut fx);

    let next = fx.file("hero-second.png", &picture("phone-hero.png"));
    let hero_id = made["asset_id"].as_str().map(str::to_owned);
    fx.act(hero(next, hero_id, "Warmer")).unwrap();
    // The starter as `buildctl pages init` writes it: no line of Build changes
    // for a second page.
    let plan = fx.files.path().join("plan").to_str().unwrap().to_owned();
    crate::page_kit::run(&["init".into(), plan.clone()]).unwrap();
    fx.act(BridgeAction::PublishPage { path: plan }).unwrap();
    let after = wire_answers(&mut fx);

    assert_eq!(after["pages"].as_array().unwrap().len(), 2, "{after}");
    fx.act(BridgeAction::RemovePage {
        page_id: "my-page".into(),
    })
    .unwrap();
    fx.file(
        "another/page.json",
        br#"{"api":1,"id":"my-page","title":"Another page"}"#,
    );
    fx.file("another/index.html", b"<h1>Another page entirely</h1>");
    let another = fx.files.path().join("another").to_str().unwrap().to_owned();
    fx.act(BridgeAction::PublishPage { path: another }).unwrap();
    let replaced = wire_answers(&mut fx);

    println!(
        "PROJECT_LIBRARY_WIRE={}",
        json!({ "before": before, "after": after, "replaced": replaced })
    );
}

fn editor(fx: &mut Fixture, root: &Path) -> Value {
    let path = root.join(".build-pages/editor");
    std::fs::create_dir_all(&path).unwrap();
    std::fs::write(
        path.join("page.json"),
        r#"{"api":1,"id":"editor","title":"Editor","scripts":["app.js"]}"#,
    )
    .unwrap();
    std::fs::write(path.join("index.html"), "<h1>Editor</h1>").unwrap();
    std::fs::write(path.join("app.js"), "run()").unwrap();
    fx.act(BridgeAction::PublishPage {
        path: path.to_str().unwrap().into(),
    })
    .unwrap()["page"]
        .clone()
}

#[tokio::test]
async fn editor_remembers_its_project_source_and_published_code() {
    let mut fx = Fixture::new();
    let source = fx.state.projects.get(&fx.project_id).unwrap().sources[0].clone();
    let page = editor(&mut fx, &source.path);
    assert_eq!(page["source"]["source_id"], source.id);
    assert_eq!(page["source"]["source_path"], json!(source.path));
    assert_eq!(page["source"]["folder"], ".build-pages/editor");
    assert!(page["source"].get("workspace_id").is_none());
    std::fs::remove_dir_all(source.path.join(".build-pages/editor")).unwrap();
    let result = fx.state.handle(req(
        "project.page",
        json!({"project_id":fx.project_id,"page_id":"editor"}),
    ));
    let document = &result["result"];
    assert_eq!(document["source"], page["source"]);
    assert_eq!(
        document["files"][2],
        json!({"path":"app.js", "text":"run()"})
    );
}

#[tokio::test]
async fn editor_uses_the_publishing_workspace_and_refuses_a_stale_save() {
    let mut fx = Fixture::new();
    let id = super::project_agent::workspace(&mut fx.state, &fx.project_id, "config");
    let dir = fx.state.workspaces.get(&id).unwrap().directories[0].clone();
    let page = editor(&mut fx, &dir.path);
    let source = &page["source"];
    assert_eq!(source["source_id"], dir.source_id);
    assert_eq!(source["workspace_id"], id);
    assert_eq!(source["source_path"], json!(dir.source_path));
    assert_eq!(source["folder"], ".build-pages/editor");
    let scope = json!({"workspace_id":source["workspace_id"],"source_id":source["source_id"]});
    let tree = fx.state.handle(req("fs.tree", scope.clone()));
    assert!(tree["result"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|file| file["name"] == ".build-pages"));
    let mut code = scope.clone();
    code["path"] = json!(".build-pages/editor/app.js");
    let answer = fx.state.handle(req("fs.read", code));
    assert_eq!(
        answer["result"]["content_b64"],
        crate::encoding::b64encode(b"run()")
    );
    let mut create = scope.clone();
    create["name"] = json!("settings.json");
    create["parent"] = json!("..");
    assert_eq!(
        fx.state.handle(req("fs.createFile", create.clone()))["ok"],
        false
    );
    create["parent"] = json!("");
    let created = fx.state.handle(req("fs.createFile", create));
    assert_eq!(created["ok"], true, "{created}");
    let mut scope = scope;
    scope["path"] = json!("settings.json");
    let read = fx.state.handle(req("fs.read", scope.clone()));
    scope["expected_revision"] = read["result"]["revision"].clone();
    scope["content_b64"] = json!(crate::encoding::b64encode(b"{}"));
    let saved = fx.state.handle(req("fs.write", scope.clone()));
    assert_eq!(saved["ok"], true, "{saved}");
    assert!(!dir.source_path.join("settings.json").exists());
    scope["expected_revision"] = saved["result"]["revision"].clone();
    let file = dir.path.join("settings.json");
    std::fs::write(&file, r#"{"n":1}"#).unwrap();
    let refused = fx.state.handle(req("fs.write", scope));
    assert!(
        refused["error"]
            .as_str()
            .unwrap()
            .contains("revision conflict"),
        "{refused}"
    );
    assert_eq!(std::fs::read_to_string(file).unwrap(), r#"{"n":1}"#);
}

#[tokio::test]
async fn editor_outside_a_source_uses_the_callers_workspace_without_a_live_folder() {
    let mut fx = Fixture::new();
    let id = super::project_agent::workspace(&mut fx.state, &fx.project_id, "config");
    let owner = fx.state.handle(req(
        "workspace.ensure_conversation",
        json!({"workspace_id": id}),
    ));
    fx.owner = owner["result"]["run_id"].as_str().unwrap().to_owned();
    let worker = fx
        .state
        .handle(req("agent.add", json!({"entity_id": fx.owner})));
    fx.worker = worker["result"]["agent"]["id"].as_str().unwrap().to_owned();
    let outside = tempfile::tempdir().unwrap();
    let page = editor(&mut fx, outside.path());
    let source = &page["source"];
    assert_eq!(source["workspace_id"], id);
    assert_eq!(
        source["source_id"],
        fx.state.workspaces.get(&id).unwrap().directories[0].source_id
    );
    assert!(source.get("folder").is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn editor_uses_the_physical_source_but_remembers_the_configured_path() {
    let mut fx = Fixture::new();
    let mut sources = fx
        .state
        .projects
        .get(&fx.project_id)
        .unwrap()
        .sources
        .clone();
    let docs = fx.files.path().join("docs");
    let alias = fx.files.path().join("linked-docs");
    std::fs::create_dir(&docs).unwrap();
    std::os::unix::fs::symlink(&docs, &alias).unwrap();
    sources.push(crate::app::projects::ProjectSource::added(
        "source-2".into(),
        "Docs".into(),
        "docs".into(),
        alias.clone(),
        false,
        "main".into(),
    ));
    assert!(fx.state.projects.set_sources(&fx.project_id, sources));
    let page = editor(&mut fx, &alias);
    let configured = &fx.state.projects.get(&fx.project_id).unwrap().sources[1];
    assert_eq!(page["source"]["source_id"], "source-2");
    assert_eq!(page["source"]["source_path"], json!(configured.path));
    assert_eq!(page["source"]["folder"], ".build-pages/editor");
}
