//! #1995: every read a client may send is answered by a handler of its own,
//! over HTTPS and over a shared WebRTC wire. The two carriers sort requests
//! with one classifier, and a read it sends where nothing knows the method is
//! refused as unknown however well its handler works.

use super::reconnect_storm::WebRtcClient;
use super::session_control::{reconnect_state, HeldApp, HttpClient, PROMPT};
use super::*;
use crate::api::effects::{external_reads, requires_write_scope};
use crate::app::AppMutex;
use crate::carrier::FrameIntake;
use crate::github::GithubCli;

/// The reads that ask this machine, and so never wait for the app.
const MACHINE_READS: [&str; 4] = [
    "bridge.rift_install_status",
    "transcription.engine_status",
    "transcription.settings",
    "transcription.status",
];

/// Both ways in to one bridge.
struct Entries {
    intake: Arc<FrameIntake>,
    http: HttpClient,
    rtc: WebRtcClient,
}

impl Entries {
    async fn open(state: &Arc<AppMutex>) -> Self {
        let keys = crate::transport::generate_transport_keypair();
        let intake = FrameIntake::with_pool(AppState::handler(state.clone()), keys.clone(), 1, 1);
        let http = HttpClient::open(&intake.execution());
        let rtc = WebRtcClient::open(&intake, &keys, 0).await;
        Self { intake, http, rtc }
    }

    async fn answers(&mut self, method: &str) -> [(&'static str, Value); 2] {
        let params = valid_params(method);
        let http = self.http.answer(method, params.clone(), PROMPT).await;
        let rtc = self.rtc.answer(&self.intake, method, params).await;
        [("HTTPS", http), ("WebRTC", rtc)]
    }
}

/// `term.list` keeps its older wire contract, which has no fixture.
fn valid_params(method: &str) -> Value {
    if method == "term.list" {
        json!({})
    } else {
        crate::api::v1::testing::fixture(method)["params"].clone()
    }
}

fn with_machine_services(app: AppState, root: &Path) -> AppState {
    app.with_transcription(root)
        .with_rift_installer(root, "this-device")
}

fn bridge(root: &Path) -> AppState {
    let app = AppState::new_unrooted(root.join("worktrees"), "main", true, "unused.sock")
        .with_github_cli(GithubCli::at(root.join("no-gh"), "this-device"));
    with_machine_services(app, root)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_read_reaches_a_handler_from_both_entries() {
    let root = tempfile::tempdir().unwrap();
    let mut entries = Entries::open(&bridge(root.path()).shared()).await;
    let mut unknown = Vec::new();
    for method in external_reads() {
        assert_eq!(requires_write_scope(method), Some(false), "{method}");
        for (entry, answer) in entries.answers(method).await {
            if answer["error_code"] == "unknown_method" {
                unknown.push(format!("{method} over {entry}"));
            }
        }
    }
    assert!(unknown.is_empty(), "no handler answers {unknown:#?}");
}

/// The handlers look at files, so they must not do it under the app's lock.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_the_machine_answers_never_waits_for_the_app() {
    let root = tempfile::tempdir().unwrap();
    let state = bridge(root.path()).shared();
    let mut entries = Entries::open(&state).await;
    let _app = HeldApp::hold(&state);
    for method in MACHINE_READS {
        for (entry, answer) in entries.answers(method).await {
            if method == "transcription.status" {
                assert_eq!(answer["error_code"], "not_found", "{entry}: {answer}");
            } else {
                assert_eq!(answer["ok"], true, "{method} over {entry}: {answer}");
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bridge_without_these_services_says_so() {
    let root = tempfile::tempdir().unwrap();
    let mut entries = Entries::open(&reconnect_state(root.path())).await;
    for method in MACHINE_READS {
        for (entry, answer) in entries.answers(method).await {
            assert_eq!(answer["error_code"], "unavailable", "{entry}: {answer}");
            let error = answer["error"].as_str().unwrap();
            assert!(
                error.starts_with("this bridge cannot "),
                "{method}: {error}"
            );
        }
    }
}

/// The lane and the app's own route give one answer, also when the project
/// that answers for the device cannot be copied by Rift.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_lane_answers_as_the_app_does() {
    let (dir, repo) = init_repo();
    let linked = dir.path().join("linked");
    crate::git_fixture::git_in(
        &repo,
        &["worktree", "add", "-b", "linked", linked.to_str().unwrap()],
    );
    let mut app = bridge(dir.path());
    app.add_project(linked, "main".into());
    app.add_project(repo, "main".into());
    let state = app.shared();
    let mut entries = Entries::open(&state).await;
    for method in MACHINE_READS {
        let own = state
            .lock()
            .unwrap()
            .dispatch_api(method, &valid_params(method));
        for (entry, answer) in entries.answers(method).await {
            match &own {
                Ok(own) => assert_eq!(&answer["result"], own, "{method} over {entry}"),
                Err(own) => assert_eq!(answer["error"], own.message(), "{method} over {entry}"),
            }
        }
    }
    let [(_, rift), _] = entries.answers("bridge.rift_install_status").await;
    let reason = rift["result"]["project_reason"].as_str().unwrap();
    assert!(reason.contains("linked worktree"), "{reason}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_project_deletion_leaves_these_reads_as_they_were() {
    let root = tempfile::tempdir().unwrap();
    let mut app = bridge(root.path());
    app.project_deletion_in_progress = true;
    let mut entries = Entries::open(&app.shared()).await;
    let refused = crate::app::rpc::PROJECT_DELETION_IN_PROGRESS;
    for method in MACHINE_READS {
        for (entry, answer) in entries.answers(method).await {
            assert_ne!(answer["error"], refused, "{method} over {entry}");
            assert_ne!(answer["error_code"], "unknown_method", "{method}");
        }
    }
    for method in ["webhooks.list", "webhooks.calls"] {
        for (entry, answer) in entries.answers(method).await {
            assert_eq!(answer["error"], refused, "{method} over {entry}");
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_icon_written_over_https_is_read_and_retired_over_webrtc() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, app, project_id) = super::tracker::tracked(root.path());
    let state = app.shared();
    let mut entries = Entries::open(&state).await;
    let png = crate::api::v1::testing::fixture("icon.read")["result"]["png_base64"].clone();
    let uploaded = entries
        .http
        .answer(
            "icon.set",
            json!({
                "project_id":project_id, "kind":"image", "png_base64":png
            }),
            PROMPT,
        )
        .await;
    assert_eq!(uploaded["ok"], true, "{uploaded}");
    let icon = &uploaded["result"]["icon"];
    assert!(icon.get("png_base64").is_none());
    let held = HeldApp::hold(&state);
    let listed = entries
        .rtc
        .answer(&entries.intake, "icon.list", json!({}))
        .await;
    assert_eq!(listed["result"]["icons"], json!([icon]));
    let params = json!({"project_id":project_id, "revision":icon["revision"]});
    let image = entries
        .rtc
        .answer(&entries.intake, "icon.read", params.clone())
        .await;
    assert_eq!(image["ok"], true, "{image}");
    assert!(image["result"]["png_base64"]
        .as_str()
        .unwrap()
        .starts_with("iVBORw0KGgo"));
    drop(held);
    let cleared = entries
        .rtc
        .answer(
            &entries.intake,
            "icon.set",
            json!({
                "project_id":project_id, "kind":"default"
            }),
        )
        .await;
    assert_eq!(cleared["result"], json!({"icon": null}));
    let stale = entries.http.answer("icon.read", params, PROMPT).await;
    assert_eq!(stale["error_code"], "not_found", "{stale}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn spaces_verified_openings_share_a_key_but_internal_calls_cannot_read_it() {
    use crate::execution::CallContext;
    let root = tempfile::tempdir().unwrap();
    let (_repo, app, project) = super::tracker::tracked(root.path());
    let mut app = app.with_secret_vault(root.path(), "device").unwrap();
    app.test_space_owner("device", "owner");
    assert!(app.route("space.key_get", &json!({}), None).is_err());
    let anonymous = CallContext::detached("s");
    assert!(app
        .route("space.key_get", &json!({}), Some(&anonymous))
        .is_err());
    let stranger = anonymous
        .clone()
        .with_verified_relay_device(Some("other".into()));
    assert!(app
        .route("space.key_get", &json!({}), Some(&stranger))
        .is_err());
    let state = app.shared();
    let mut entries = Entries::open(&state).await;
    state
        .lock()
        .unwrap()
        .test_space_owner("device", "new-owner");
    let refused = entries
        .http
        .answer("space.key_get", json!({}), PROMPT)
        .await;
    assert_eq!(refused["ok"], false);
    state.lock().unwrap().test_space_owner("device", "owner");
    let install = crate::api::v1::testing::fixture("space.key_install");
    let mut params = install["params"].clone();
    params["account_id"] = json!("owner");
    let result = entries
        .http
        .answer("space.key_install", params.clone(), PROMPT)
        .await;
    assert_eq!(result["ok"], true, "{}", result["error"]);
    let caller = anonymous.with_verified_relay_device(Some("device".into()));
    let reply = state
        .lock()
        .unwrap()
        .route("space.key_get", &json!({}), Some(&caller))
        .unwrap();
    let Ok(crate::app::DeferredWork::External(work)) = reply.into_work() else {
        panic!("missing key read");
    };
    let read = work().unwrap();
    assert!(read == params);
    let private = uuid::Uuid::new_v4().to_string();
    let assigned = entries
        .http
        .answer(
            "project.set_space",
            json!({"project_id":project,"space_id":private}),
            PROMPT,
        )
        .await;
    assert_eq!(assigned["result"]["space_id"], private, "{assigned}");
    let listed = entries
        .rtc
        .answer(&entries.intake, "project.list", json!({}))
        .await;
    assert_eq!(listed["result"]["projects"][0]["space_id"], private);
}
