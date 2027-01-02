//! Icons belong to projects and agents, not worktrees or thread generations.
use super::project_agent::{added_project, project_agent, workspace};
use super::project_coordinator::{add_worker, booted};
use super::tracker::tracked;
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};

fn image(width: u32, height: u32) -> String {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder
        .add_text_chunk("Comment".to_owned(), "private location".to_owned())
        .unwrap();
    let mut writer = encoder.write_header().unwrap();
    writer
        .write_image_data(&vec![128; (width * height * 4) as usize])
        .unwrap();
    writer.finish().unwrap();
    STANDARD.encode(bytes)
}

fn animated_image() -> String {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, 128, 128);
    encoder.set_animated(2, 0).unwrap();
    let mut writer = encoder.write_header().unwrap();
    for value in [100, 200] {
        writer.write_image_data(&vec![value; 128 * 128]).unwrap();
    }
    writer.finish().unwrap();
    STANDARD.encode(bytes)
}

#[test]
fn icons_reject_bad_images_without_replacing_the_previous_choice() {
    let tmp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(tmp.path());
    let valid = image(128, 128);
    let result = app
        .icon_set(&project, None, "image", None, Some(&valid))
        .unwrap();
    let icon = &result["icon"];
    assert_eq!(app.icon_list().unwrap(), json!({"icons":[icon]}));
    assert!(icon.get("agent_id").is_none());
    assert!(icon.get("png_base64").is_none());
    let revision = icon["revision"].as_str().unwrap();
    let mut short = STANDARD.decode(&valid).unwrap();
    let mut trailing = short.clone();
    trailing.extend_from_slice(b"trailing bytes");
    short.truncate(short.len() - 20);
    for invalid in [
        animated_image(),
        STANDARD.encode(trailing),
        image(129, 128),
        image(127, 127),
        image(512, 512),
        STANDARD.encode("<svg/>"),
        STANDARD.encode(short),
        "https://example.org/icon.png".into(),
        STANDARD.encode(vec![0; 96 * 1024 + 1]),
    ] {
        assert!(app
            .icon_set(&project, None, "image", None, Some(&invalid))
            .is_err());
    }
    let read = app.icon_read(&project, None, revision).unwrap();
    let png = STANDARD
        .decode(read["png_base64"].as_str().unwrap())
        .unwrap();
    assert!(!String::from_utf8_lossy(&png).contains("private location"));
    let mut decoded = png::Decoder::new(std::io::Cursor::new(&png))
        .read_info()
        .unwrap();
    let mut pixels = vec![0; 128 * 128 * 4];
    decoded.next_frame(&mut pixels).unwrap();
    assert!(pixels.iter().all(|&v| v == 128));
    app.icon_set(&project, None, "emoji", Some("🌱"), None)
        .unwrap();
    assert!(app.icon_read(&project, None, revision).is_err());
    assert_eq!(
        app.icon_set(&project, None, "default", None, None).unwrap(),
        json!({"icon":null})
    );
    assert_eq!(app.icon_list().unwrap(), json!({"icons":[]}));
}

#[test]
fn icons_accept_exactly_one_emoji_and_disallow_mixed_choices() {
    let tmp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(tmp.path());
    for emoji in ["🌱", "🇨🇦", "👩🏽‍💻", "👍🏾", "❤️", "1️⃣"] {
        let icon = app
            .icon_set(&project, None, "emoji", Some(emoji), None)
            .unwrap();
        assert_eq!(icon["icon"]["emoji"], emoji);
    }
    for invalid in ["", "abc", "🇨", "🌱🌱", "🌱 ", "1", "☀️\n", "🌱\u{200d}👩"] {
        assert!(app
            .icon_set(&project, None, "emoji", Some(invalid), None)
            .is_err());
    }
    for kind in ["default", "image", "project", "harness", "url"] {
        assert!(app
            .icon_set(&project, None, kind, Some("🌱"), None)
            .is_err());
    }
    for kind in ["project", "harness", "emoji", "image", "url"] {
        assert!(app.icon_set(&project, None, kind, None, None).is_err());
    }
    assert!(app
        .icon_set(&project, None, "emoji", Some("🌱"), Some(&image(128, 128)))
        .is_err());
}

#[test]
fn icons_survive_reset_and_restart_and_disappear_with_the_owner() {
    let tmp = tempfile::tempdir().unwrap();
    let (_repo, path) = init_repo();
    let reopen = || booted(tmp.path());
    let mut app = reopen();
    let project = added_project(&mut app, &path);
    let (owner, pin) = project_agent(&mut app, &project);
    let worker = add_worker(&mut app, &owner, json!({}));
    app.icon_set(&project, None, "emoji", Some("🌱"), None)
        .unwrap();
    app.icon_set(&project, Some(&pin), "harness", None, None)
        .unwrap();
    app.icon_set(&project, Some(&worker), "project", None, None)
        .unwrap();
    let result = app
        .icon_set(
            &project,
            Some(&worker),
            "image",
            None,
            Some(&image(128, 128)),
        )
        .unwrap();
    let revision = result["icon"]["revision"].as_str().unwrap();
    let before = app.icon_list().unwrap();
    assert_eq!(before["icons"].as_array().unwrap().len(), 3);
    let thread = app
        .agent_conversation(&owner, Some(&pin))
        .unwrap()
        .id
        .clone();
    let reset = app.handle(req(
        "conversation.reset",
        json!({
            "project_id":project, "entity_id":owner, "agent_id":pin,
            "conversation_id":pin, "expected_thread_id":thread,
        }),
    ));
    assert_eq!(reset["ok"], true, "{reset}");
    drop(app);
    let mut app = reopen();
    assert_eq!(app.icon_list().unwrap(), before);
    app.icon_read(&project, Some(&worker), revision).unwrap();
    let remove = app.handle(req(
        "agent.remove",
        json!({"entity_id":owner,"agent_id":worker}),
    ));
    assert_eq!(remove["ok"], true, "{remove}");
    assert!(app.icon_read(&project, Some(&worker), revision).is_err());
    assert_eq!(
        app.icon_list().unwrap()["icons"].as_array().unwrap().len(),
        2
    );
    let deleted = app.handle(req(
        "project.delete",
        json!({"project_id":project,"confirm":true,"tasks":"delete"}),
    ));
    assert_eq!(deleted["ok"], true, "{deleted}");
    assert_eq!(app.icon_list().unwrap(), json!({"icons":[]}));
}

#[test]
fn icons_scope_workspace_agents_to_their_project_and_survive_suspension() {
    let tmp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(tmp.path());
    let (_other, path) = init_repo();
    let other = added_project(&mut app, &path);
    let workspace = workspace(&mut app, &project, "build");
    let run = app.handle(req(
        "workspace.ensure_conversation",
        json!({"workspace_id":workspace}),
    ));
    let added = app.handle(req(
        "agent.add",
        json!({"entity_id":run["result"]["run_id"]}),
    ));
    let agent = added["result"]["agent"]["id"].as_str().unwrap();
    let result = app
        .icon_set(&project, Some(agent), "image", None, Some(&image(128, 128)))
        .unwrap();
    let revision = result["icon"]["revision"].as_str().unwrap();
    assert!(app.icon_read(&other, Some(agent), revision).is_err());
    assert!(app.icon_read(&project, None, revision).is_err());
    assert!(app
        .icon_set(&other, Some(agent), "project", None, None)
        .is_err());
    assert!(app
        .icon_set(&project, Some(""), "default", None, None)
        .is_err());
    assert!(app
        .icon_set("missing", None, "default", None, None)
        .is_err());

    let params = json!({"workspace_id": workspace});
    let suspended = app.handle(req("workspace.suspend", params.clone()));
    assert_eq!(suspended["ok"], true, "{suspended}");
    let refused = app.handle(req("workspace.delete", params.clone()));
    assert_eq!(refused["error_code"], "locked", "{refused}");
    app.icon_read(&project, Some(agent), revision).unwrap();
    let resumed = app.handle(req("workspace.resume", params.clone()));
    assert_eq!(resumed["ok"], true, "{resumed}");
    app.icon_read(&project, Some(agent), revision).unwrap();
    let deleted = app.handle(req("workspace.delete", params));
    assert_eq!(deleted["ok"], true, "{deleted}");
    assert!(app.icon_read(&project, Some(agent), revision).is_err());
    assert_eq!(app.icon_list().unwrap(), json!({"icons":[]}));
}

#[test]
fn icons_do_not_advance_activity_or_override_archive_guards() {
    let tmp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(tmp.path());
    let before = app.user_session();
    let upload = json!({"project_id": project, "kind":"image", "png_base64": image(128,128)});
    let saved = app.handle(req("icon.set", upload));
    assert_eq!(saved["ok"], true, "{saved}");
    let descriptor = &saved["result"]["icon"];
    assert_eq!(app.user_session(), before);
    let archive = app.handle(req("project.archive", json!({"project_id": project})));
    assert_eq!(archive["ok"], true, "{archive}");
    let refusal = app
        .icon_set(&project, None, "default", None, None)
        .unwrap_err();
    assert_eq!(refusal.code(), "project_archived");
    let image = app.handle(req(
        "icon.read",
        json!({"project_id":project, "revision":descriptor["revision"]}),
    ));
    assert_eq!(image["ok"], true, "{image}");
    assert_eq!(app.icon_list().unwrap()["icons"], json!([descriptor]));
}

#[test]
fn icons_upgrade_a_populated_database_without_changing_the_roster_or_history() {
    let tmp = tempfile::tempdir().unwrap();
    let (_repo, path) = init_repo();
    let mut app = booted(tmp.path());
    let project = added_project(&mut app, &path);
    let (owner, pin) = project_agent(&mut app, &project);
    let worker = add_worker(&mut app, &owner, json!({"name": "Reviewer"}));
    let posted = app.handle(req(
        "thread.post",
        json!({"entity_id": owner, "agent_id": worker, "body": "Before icons"}),
    ));
    assert_eq!(posted["ok"], true, "{posted}");
    drop(app);

    // Recreate the immediately preceding schema. Its version and all existing
    // tables are identical. Dropping the icon table also removes its index.
    let db = rusqlite::Connection::open(tmp.path().join("store/build.db")).unwrap();
    db.execute_batch("DROP TRIGGER identity_icons_retire_agent; DROP TABLE identity_icons;")
        .unwrap();
    assert!(db.prepare("SELECT 1 FROM identity_icons").is_err());
    drop(db);

    let mut app = booted(tmp.path());
    assert_eq!(app.icon_list().unwrap(), json!({"icons":[]}));
    let project_icon = app
        .icon_set(&project, None, "emoji", Some("🌱"), None)
        .unwrap();
    app.icon_set(&project, Some(&worker), "project", None, None)
        .unwrap();
    let icons = app.icon_list().unwrap();
    assert_eq!(icons["icons"].as_array().unwrap().len(), 2);
    drop(app);

    let mut app = booted(tmp.path());
    assert_eq!(app.icon_list().unwrap(), icons);
    assert_eq!(app.project_pin(&owner), Some(pin.as_str()));
    let kept = app.entity_agents(&owner).unwrap().by_id(&worker).unwrap();
    assert_eq!(kept.name.as_deref(), Some("Reviewer"));
    assert!(app
        .agent_conversation(&owner, Some(&worker))
        .unwrap()
        .first_user_line(40)
        .is_some_and(|line| line.contains("Before icons")));
    let remove = app.handle(req(
        "agent.remove",
        json!({"entity_id":owner,"agent_id":worker}),
    ));
    assert_eq!(remove["ok"], true, "{remove}");
    assert_eq!(
        app.icon_list().unwrap(),
        json!({"icons":[project_icon["icon"]]})
    );
}
