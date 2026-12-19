use super::*;
use crate::app::facts::entity_facts;
use crate::changes::{project_source_entity_id, FactsRequest};

const NEXT_PASS: i64 = START_MS + 5 * MINUTE_MS;

fn add_origin(checkout: &std::path::Path, root: &std::path::Path, name: &str) -> PathBuf {
    git_in(root, &["clone", "-q", checkout.to_str().unwrap(), name]);
    let origin = root.join(name);
    git_in(
        checkout,
        &["remote", "add", "origin", origin.to_str().unwrap()],
    );
    origin
}

fn set_origin(checkout: &std::path::Path, origin: &std::path::Path) {
    git_in(
        checkout,
        &["remote", "set-url", "origin", origin.to_str().unwrap()],
    );
}

fn single_source() -> (Fixture, PathBuf, PathBuf) {
    let fixture = fixture();
    let checkout = fixture.source().path.clone();
    let origin = add_origin(&checkout, fixture._dir.path(), "origin");
    git_in(&checkout, &["config", "branch.main.remote", "origin"]);
    git_in(
        &checkout,
        &["config", "branch.main.merge", "refs/heads/main"],
    );
    (fixture, checkout, origin)
}

fn source_fact(project: &str, source: &crate::app::projects::ProjectSource) -> FactsRequest {
    FactsRequest {
        entity_id: project_source_entity_id(project, &source.id, source.path.to_str().unwrap()),
        git: true,
        ..FactsRequest::default()
    }
}

fn warm_facts(state: &Arc<AppMutex>, requests: &[FactsRequest]) {
    let handle = Arc::clone(&state.lock().unwrap().facts_handle);
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if entity_facts(&handle, requests)
            .iter()
            .all(|fact| fact.status_key.is_some())
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "checkout observations did not wake"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn assert_one_publication(fields: &HashMap<String, String>) {
    assert_eq!(fields["install_board_calls"], "0");
    assert_eq!(fields["status_board_calls"], "1");
}

#[test]
fn source_sync_observation_valueless_config_does_not_abort_the_batch() {
    let (fixture, checkouts) = periodic_fixture();
    let (checkout, _) = &checkouts[0];
    let config = checkout.join(".git/config");
    let mut body = std::fs::read_to_string(&config).unwrap();
    body.push_str("\n[checkout]\n\tdefaultRemote\n[init]\n\tdefaultBranch\n");
    std::fs::write(config, body).unwrap();
    let state = fixture.state.shared();

    AppState::sync_sources(&state, SyncPass::Due, START_MS);

    assert_published_sync_status(&state, START_MS);
}

#[test]
fn failed_fast_forward_fences_a_partially_written_checkout_with_equal_refs() {
    let (fixture, checkout, origin) = single_source();
    let request = source_fact(&fixture.project_id, fixture.source());
    let state = fixture.state.shared();
    AppState::sync_sources(&state, SyncPass::Due, START_MS);

    std::fs::write(origin.join("incoming.txt"), "incoming\n").unwrap();
    git_in(&origin, &["add", "incoming.txt"]);
    git_in(&origin, &["commit", "-qm", "incoming"]);
    git_in(&checkout, &["fetch", "-q", "origin"]);
    // Accept the new tracking tip without changing the checked-out base.
    std::fs::write(checkout.join("local.txt"), "local\n").unwrap();
    git_in(&checkout, &["add", "local.txt"]);
    AppState::sync_sources(&state, SyncPass::Due, NEXT_PASS);
    git_in(&checkout, &["reset", "-q", "HEAD", "--", "local.txt"]);
    std::fs::remove_file(checkout.join("local.txt")).unwrap();
    warm_facts(&state, std::slice::from_ref(&request));

    let local = head_of(&checkout, "main");
    let tracking = head_of(&checkout, "origin/main");
    let lock = checkout.join(".git/refs/heads/main.lock");
    std::fs::write(&lock, "").unwrap();
    let fields = service_hold(&state, SyncPass::Due, NEXT_PASS + 5 * MINUTE_MS);
    std::fs::remove_file(lock).unwrap();

    assert_eq!(head_of(&checkout, "main"), local);
    assert_eq!(head_of(&checkout, "origin/main"), tracking);
    assert!(
        git_output(&checkout, &["diff", "--cached", "--name-only"]).contains("incoming.txt"),
        "a failed checkout must have staged a file for the regression to apply"
    );
    assert_one_publication(&fields);
    let app = state.lock().unwrap();
    assert!(entity_facts(&app.facts_handle, &[request])[0]
        .status_key
        .is_none());
}

#[test]
fn upstream_remap_to_an_existing_ref_invalidates_warmed_git_facts() {
    let (fixture, checkout, _) = single_source();
    let request = source_fact(&fixture.project_id, fixture.source());
    let state = fixture.state.shared();
    AppState::sync_sources(&state, SyncPass::Due, START_MS);
    let tip = head_of(&checkout, "main");
    git_in(&checkout, &["update-ref", "refs/remotes/mirror/main", &tip]);
    AppState::sync_sources(&state, SyncPass::Due, NEXT_PASS);
    warm_facts(&state, std::slice::from_ref(&request));

    git_in(
        &checkout,
        &[
            "config",
            "remote.origin.fetch",
            "+refs/heads/*:refs/remotes/mirror/*",
        ],
    );
    assert_eq!(
        git_output(
            &checkout,
            &["rev-parse", "--symbolic-full-name", "main@{upstream}"]
        )
        .trim(),
        "refs/remotes/mirror/main"
    );
    let fields = service_hold(&state, SyncPass::Due, NEXT_PASS + 5 * MINUTE_MS);

    assert_eq!(head_of(&checkout, "main"), tip);
    assert_eq!(head_of(&checkout, "origin/main"), tip);
    assert_eq!(head_of(&checkout, "mirror/main"), tip);
    assert_one_publication(&fields);
    let app = state.lock().unwrap();
    assert!(entity_facts(&app.facts_handle, &[request])[0]
        .status_key
        .is_none());
}

#[test]
fn same_tip_push_destination_change_invalidates_warmed_git_facts() {
    let (fixture, checkout, origin) = single_source();
    git_in(
        &checkout,
        &["remote", "add", "mirror", origin.to_str().unwrap()],
    );
    git_in(&checkout, &["fetch", "-q", "mirror"]);
    let request = source_fact(&fixture.project_id, fixture.source());
    let state = fixture.state.shared();
    AppState::sync_sources(&state, SyncPass::Due, START_MS);
    warm_facts(&state, std::slice::from_ref(&request));
    let refs = git_output(&checkout, &["show-ref"]);

    git_in(&checkout, &["config", "branch.main.pushRemote", "mirror"]);
    let fields = service_hold(&state, SyncPass::Due, NEXT_PASS);

    assert_eq!(git_output(&checkout, &["show-ref"]), refs);
    assert_one_publication(&fields);
    let app = state.lock().unwrap();
    assert!(entity_facts(&app.facts_handle, &[request])[0]
        .status_key
        .is_none());
}

#[test]
fn switching_head_between_existing_branches_invalidates_warmed_git_facts() {
    let (fixture, checkout, _) = single_source();
    let request = source_fact(&fixture.project_id, fixture.source());
    git_in(&checkout, &["branch", "topic"]);
    let state = fixture.state.shared();
    AppState::sync_sources(&state, SyncPass::Due, START_MS);
    warm_facts(&state, std::slice::from_ref(&request));
    git_in(&checkout, &["checkout", "-q", "topic"]);

    let fields = service_hold(&state, SyncPass::Due, NEXT_PASS);

    assert_one_publication(&fields);
    let app = state.lock().unwrap();
    assert!(entity_facts(&app.facts_handle, &[request])[0]
        .status_key
        .is_none());
}

#[test]
fn periodic_sync_invalidates_only_the_changed_sibling_in_both_orders() {
    for changed in 0..2 {
        let (mut fixture, first, first_origin) = single_source();
        let second = init_repo_named(fixture._dir.path(), "second");
        let second_origin = add_origin(&second, fixture._dir.path(), "second-origin");
        let mut sources = fixture.state.sources_for(&fixture.project_id).unwrap();
        sources.push(crate::app::projects::ProjectSource::added(
            "source-2".into(),
            "sibling".into(),
            "sibling".into(),
            second.clone(),
            true,
            "main".into(),
        ));
        assert!(fixture
            .state
            .projects
            .set_sources(&fixture.project_id, sources.clone()));
        let requests = sources
            .iter()
            .map(|source| source_fact(&fixture.project_id, source))
            .collect::<Vec<_>>();
        let state = fixture.state.shared();
        AppState::sync_sources(&state, SyncPass::Due, START_MS);
        warm_facts(&state, &requests);

        let (checkout, origin) = [(first, first_origin), (second, second_origin)]
            .into_iter()
            .nth(changed)
            .unwrap();
        let replacement = fixture._dir.path().join("replacement");
        git_in(
            fixture._dir.path(),
            &["clone", "-q", origin.to_str().unwrap(), "replacement"],
        );
        set_origin(&checkout, &replacement);
        let fields = service_hold(&state, SyncPass::Due, NEXT_PASS);

        assert_one_publication(&fields);
        let app = state.lock().unwrap();
        let facts = entity_facts(&app.facts_handle, &requests);
        assert!(
            facts[changed].status_key.is_none(),
            "changed sibling {changed} retained old facts"
        );
        assert!(
            facts[1 - changed].status_key.is_some(),
            "unchanged sibling lost warm facts"
        );
        assert_eq!(
            accepted_origin(&app, &fixture.project_id, changed),
            json!(replacement)
        );
    }
}

#[test]
fn matching_live_origin_does_not_lose_pending_maintenance_publication() {
    let (fixture, checkout, original) = single_source();
    let replacement = add_replacement(&fixture, &original);
    let state = fixture.state.shared();
    AppState::sync_sources(&state, SyncPass::Due, START_MS);
    set_origin(&checkout, &replacement);
    let input = state.lock().unwrap().capture_maintenance_inputs();
    let results = input.load();
    let projection = state
        .lock()
        .unwrap()
        .install_maintenance_results(results)
        .unwrap();
    let pending = projection.assemble();
    {
        let app = state.lock().unwrap();
        assert_eq!(
            accepted_origin(&app, &fixture.project_id, 0),
            json!(original)
        );
        assert_eq!(live_origin(&app, &fixture.project_id), json!(replacement));
    }

    assert_one_publication(&service_hold(&state, SyncPass::Due, NEXT_PASS));
    let app = state.lock().unwrap();
    assert_published_origins(&app, &replacement);
    let accepted = app.read_view.load();
    app.publish_prepared_snapshot_projection(pending);
    assert!(Arc::ptr_eq(&accepted, &app.read_view.load()));
    assert_published_origins(&app, &replacement);
}

#[test]
fn equal_sync_observation_fences_older_maintenance_origin() {
    let (fixture, checkout, original) = single_source();
    let replacement = add_replacement(&fixture, &original);
    let state = fixture.state.shared();
    AppState::sync_sources(&state, SyncPass::Due, START_MS);
    set_origin(&checkout, &replacement);
    let old_input = state.lock().unwrap().capture_maintenance_inputs();
    let delayed = old_input.load();

    set_origin(&checkout, &original);
    let fields = service_hold(&state, SyncPass::Due, NEXT_PASS);
    assert_eq!(fields["status_board_calls"], "0");
    let mut app = state.lock().unwrap();
    let pending = app.install_maintenance_results(delayed).unwrap().assemble();
    app.publish_prepared_snapshot_projection(pending);

    assert_eq!(live_origin(&app, &fixture.project_id), json!(original));
    assert_eq!(
        accepted_origin(&app, &fixture.project_id, 0),
        json!(original)
    );
}

#[test]
fn failed_fetch_with_a_new_origin_uses_observed_aliases() {
    let (fixture, checkout, _) = single_source();
    let request = source_fact(&fixture.project_id, fixture.source());
    let missing = fixture._dir.path().join("missing-origin");
    let state = fixture.state.shared();
    AppState::sync_sources(&state, SyncPass::Due, START_MS);
    warm_facts(&state, std::slice::from_ref(&request));

    set_origin(&checkout, &missing);
    let (fields, canonicalizations) = crate::app::workspaces::count_path_canonicalizations(|| {
        service_hold(&state, SyncPass::Due, NEXT_PASS)
    });

    assert_eq!(canonicalizations, 0);
    assert_one_publication(&fields);
    let app = state.lock().unwrap();
    assert!(entity_facts(&app.facts_handle, &[request])[0]
        .status_key
        .is_none());
    assert_published_origins(&app, &missing);
}

#[test]
fn identical_sync_status_does_not_mark_project_observations() {
    let (fixture, _, _) = single_source();
    let state = fixture.state.shared();
    AppState::sync_sources(&state, SyncPass::Due, START_MS);
    let before = state
        .lock()
        .unwrap()
        .projects
        .observation_project_changes()
        .revision();

    let fields = service_hold(&state, SyncPass::Due, START_MS);

    assert_eq!(fields["status_board_calls"], "0");
    let after = state
        .lock()
        .unwrap()
        .projects
        .observation_project_changes()
        .revision();
    assert_eq!(after, before);
}

fn assert_published_origins(app: &AppState, origin: &std::path::Path) {
    let view = app.read_view.load();
    let facts = entity_facts(
        &app.facts_handle,
        &[FactsRequest {
            entity_id: crate::changes::BOARD_ITEM_ID.into(),
            lists: BoardLists::PROJECTS,
            ..Default::default()
        }],
    );
    let pushed = facts[0].state.as_ref().unwrap();
    for (method, key) in [
        ("project.list", "projects"),
        ("environment.list", "environments"),
    ] {
        let published = view.get(method, "").unwrap();
        assert_eq!(published[key][0]["sources"][0]["remote"], json!(origin));
        assert_eq!(pushed[key], published[key]);
    }
}

fn add_replacement(fixture: &Fixture, original: &std::path::Path) -> PathBuf {
    git_in(
        fixture._dir.path(),
        &["clone", "-q", original.to_str().unwrap(), "replacement"],
    );
    fixture._dir.path().join("replacement")
}

fn live_origin(app: &AppState, project: &str) -> Value {
    app.project_json_observed(project).unwrap()["sources"][0]["remote"].clone()
}

fn accepted_origin(app: &AppState, project: &str, source: usize) -> Value {
    let view = app.read_view.load();
    let projects = view.get("project.list", "").unwrap();
    let row = projects["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["project_id"] == project)
        .unwrap();
    row["sources"][source]["remote"].clone()
}

fn git_output(path: &std::path::Path, args: &[&str]) -> String {
    let output = git_command(path, args).output().unwrap();
    assert!(output.status.success(), "git {args:?} failed");
    String::from_utf8(output.stdout).unwrap()
}
