use super::*;

/// Retiring task creation does not make existing records disposable. A
/// restart must still load their metadata through the read-only compatibility
/// surface and leave an associated checkout on disk.
#[test]
fn legacy_task_and_run_load_without_removing_their_checkout() {
    let (dir, repo) = init_repo();
    let checkout = add_external_worktree(&repo, dir.path(), "legacy-run", "legacy-run");
    let store = crate::store::Store::new(dir.path().join("store")).expect("store opens");
    store
        .save_task_plan(&drafting_plan("plan-1", &repo))
        .unwrap();
    store
        .save_run(&building_run("run-1", &repo, &checkout))
        .unwrap();

    let mut state = qa_state(&repo, dir.path());
    let task = state.handle(req("task.get", json!({ "task_id": "plan-1" })));
    assert_eq!(task["ok"], true, "{task:?}");
    assert_eq!(task["result"]["task_id"], "plan-1", "{task:?}");
    assert_eq!(task["result"]["goal"], "drafting", "{task:?}");

    assert!(
        checkout.is_dir(),
        "loading legacy state preserves its checkout"
    );
}

#[test]
fn corrupt_run_record_fails_boot_naming_the_file() {
    let (dir, repo) = init_repo();
    let runs_dir = dir.path().join("store").join("runs");
    std::fs::create_dir_all(&runs_dir).unwrap();
    std::fs::write(runs_dir.join("run-bad.json"), "{ not json").unwrap();
    let context =
        HarnessContext::resolved(dir.path().join("test-mcp.sock"), dir.path().to_path_buf())
            .unwrap();
    let err = AppState::new_configured(repo.clone(), dir.path().join("wt"), "main", true, context)
        .with_task_store(dir.path().join("store"))
        .err()
        .expect("boot should fail on a corrupt record");
    assert!(err.contains("run-bad.json"), "{err}");
}

struct AttentionBootFixture {
    dir: tempfile::TempDir,
    repo: std::path::PathBuf,
    store: crate::store::Store,
    expected: std::collections::HashMap<String, crate::attention::Attention>,
}

impl AttentionBootFixture {
    fn new() -> Self {
        let (dir, repo) = init_repo();
        let mut seeded = qa_state(&repo, dir.path());
        let owners = [
            adopted_run(&mut seeded, &repo, dir.path(), "attention-first"),
            adopted_run(&mut seeded, &repo, dir.path(), "attention-second"),
        ];
        let store = seeded.attached_store_for_test().unwrap();
        let loaded = store.load_attention();
        let expected = owners
            .iter()
            .map(|owner| {
                let record = &loaded[owner];
                assert!(record.last_interaction_at.is_some());
                assert!(record.resume_at.is_some());
                (owner.clone(), record.clone())
            })
            .collect();
        store
            .save_attention(&expected, &owners.into_iter().collect())
            .unwrap();
        Self {
            dir,
            repo,
            store,
            expected,
        }
    }

    fn boot(&self) -> Result<AppState, String> {
        let dir = self.dir.path();
        let context =
            HarnessContext::resolved(dir.join("test-mcp.sock"), dir.to_path_buf()).unwrap();
        AppState::new_configured(self.repo.clone(), dir.join("wt"), "main", true, context)
            .with_task_store(dir.join("store"))
    }

    fn rows(&self) -> Vec<(String, rusqlite::types::Value)> {
        let connection = self.store.writer_for_test();
        let mut statement = connection
            .prepare("SELECT entity_id, record FROM attention")
            .unwrap();
        let rows = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap();
        rows.collect::<rusqlite::Result<Vec<_>>>().unwrap()
    }

    fn assert_recovered(&self, except: Option<&str>) {
        let mut recovered = self.boot().unwrap();
        recovered.initialize_snapshot_projection();
        let saved = recovered
            .attached_store_for_test()
            .unwrap()
            .load_attention();
        let board = recovered
            .read_view
            .load()
            .get_owned("board.list", "")
            .unwrap();
        let runs = board["runs"].as_array().unwrap();
        for (owner, record) in &self.expected {
            let live = recovered.board.attention().attention(owner);
            if except == Some(owner.as_str()) {
                assert!(live
                    .and_then(|record| record.last_interaction_at.as_ref())
                    .is_none());
                continue;
            }
            for actual in [live.unwrap(), &saved[owner]] {
                assert_eq!(actual.last_interaction_at, record.last_interaction_at);
                assert_eq!(actual.resume_at, record.resume_at);
            }
            let row = runs.iter().find(|row| row["run_id"] == **owner).unwrap();
            assert_eq!(row["attention"], recovered.attention_json(owner));
            assert_eq!(row["attention"]["interacted"], true);
        }
    }
}

#[test]
fn partial_attention_read_fails_boot_before_seeding_or_pruning() {
    let fixture = AttentionBootFixture::new();
    let original_rows = fixture.rows();
    assert_eq!(original_rows.len(), 2);
    let second = &original_rows[1].0;
    // Preserve the JSON bytes while making the second TEXT read fail.
    assert_eq!(
        fixture
            .store
            .writer_for_test()
            .execute(
                "UPDATE attention SET record = CAST(record AS BLOB) WHERE entity_id = ?1",
                [second],
            )
            .unwrap(),
        1
    );
    let faulty_rows = fixture.rows();
    assert_eq!(faulty_rows[0], original_rows[0]);
    assert!(matches!(&faulty_rows[1].1, rusqlite::types::Value::Blob(_)));

    let error = fixture
        .boot()
        .err()
        .expect("boot accepted a partial attention map");
    assert!(error.contains("load attention"), "{error}");
    assert_eq!(fixture.rows(), faulty_rows);

    fixture
        .store
        .writer_for_test()
        .execute(
            "UPDATE attention SET record = CAST(record AS TEXT) WHERE entity_id = ?1",
            [second],
        )
        .unwrap();
    assert_eq!(fixture.rows(), original_rows);
    fixture.assert_recovered(None);
}

#[test]
fn failed_attention_query_step_stops_boot_after_a_valid_row() {
    let fixture = AttentionBootFixture::new();
    let original_rows = fixture.rows();
    assert_eq!(original_rows.len(), 2);
    {
        let writer = fixture.store.writer_for_test();
        // SQLite reports integer overflow when the second row is stepped.
        // A view lets the test remove the fault without editing either record.
        writer
            .execute_batch(
                "ALTER TABLE attention RENAME TO saved_attention;
                 CREATE VIEW attention AS
                   SELECT entity_id,
                     CASE WHEN rowid = (SELECT max(rowid) FROM saved_attention)
                          THEN abs(-9223372036854775808) ELSE record END AS record
                   FROM saved_attention ORDER BY rowid;",
            )
            .unwrap();
        let mut query = writer
            .prepare("SELECT entity_id, record FROM attention")
            .unwrap();
        let mut rows = query.query([]).unwrap();
        assert!(rows.next().unwrap().is_some());
        let failure = rows.next().expect_err("the second SQL step should fail");
        assert!(
            failure.to_string().contains("integer overflow"),
            "{failure}"
        );
    }
    let error = fixture
        .boot()
        .err()
        .expect("boot accepted a failed attention query");
    assert!(
        error.contains("load attention") && error.contains("integer overflow"),
        "{error}"
    );
    fixture
        .store
        .writer_for_test()
        .execute_batch("DROP VIEW attention; ALTER TABLE saved_attention RENAME TO attention;")
        .unwrap();
    assert_eq!(fixture.rows(), original_rows);
    fixture.assert_recovered(None);
}

#[test]
fn malformed_attention_json_still_allows_boot() {
    let fixture = AttentionBootFixture::new();
    let rows = fixture.rows();
    let malformed = &rows[1].0;
    fixture
        .store
        .writer_for_test()
        .execute(
            "UPDATE attention SET record = '{' WHERE entity_id = ?1",
            [malformed],
        )
        .unwrap();
    fixture.assert_recovered(Some(malformed));
}

fn drafting_plan(id: &str, repo: &std::path::Path) -> PersistedPlan {
    PersistedPlan {
        id: id.into(),
        goal: "drafting".into(),
        project_path: repo.display().to_string(),
        base_branch: "main".into(),
        state: PlanState::Drafting,
        archived_at: None,
        implementation_intent: crate::plan::ImplementationIntent::None,
        implementation_activity: crate::plan::ImplementationActivity::Idle,
        plan_path: ".build/plan.md".into(),
        stages: Vec::new(),
        provider: AgentProvider::Claude,
        model: None,
        effort: None,
        agents: crate::agent::stored_agents(id),
        legacy_thread: crate::thread::Thread::default(),
        last_summary: None,
        last_error: None,
        created_at: "2026-07-01T10:00:00Z".into(),
        updated_at: "2026-07-01T10:00:00Z".into(),
        state_changed_at: None,
    }
}

pub(in crate::app::tests) fn building_run(
    id: &str,
    repo: &std::path::Path,
    worktree: &std::path::Path,
) -> PersistedRun {
    PersistedRun {
        id: id.into(),
        plan_id: Some("plan-1".into()),
        goal: "building".into(),
        project_path: repo.display().to_string(),
        base_branch: "main".into(),
        state: RunState::Building,
        branch: "legacy-run".into(),
        worktree_name: id.into(),
        worktree_path: worktree.display().to_string(),
        base_sha: None,
        stages: Vec::new(),
        current_stage_id: None,
        revising_stage_id: None,
        auto_advance: false,
        adopted: false,
        publication_attempt: None,
        provider: AgentProvider::Claude,
        model: None,
        effort: None,
        agents: crate::agent::stored_agents(id),
        legacy_thread: crate::thread::Thread::default(),
        pinned_agent_id: None,
        first_agent_level: None,
        last_summary: None,
        last_error: None,
        created_at: "2026-07-01T10:00:00Z".into(),
        updated_at: "2026-07-01T10:00:00Z".into(),
        state_changed_at: None,
    }
}
