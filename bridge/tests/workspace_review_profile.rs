//! Baseline over the in-process RPC handler, disposable repositories and a
//! disposable SQLite store. Run alone and with --nocapture to collect samples.
mod project_bridge;

use project_bridge::{git, init_repo, private_path, Bridge};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const PAIRS: usize = 20;
static FIXTURE: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn repo_with_origin(root: &Path, files: usize) -> PathBuf {
    std::fs::create_dir(root).unwrap();
    let upstream = init_repo(root);
    git(
        &upstream,
        &["config", "receive.denyCurrentBranch", "updateInstead"],
    );
    for number in 0..files {
        let mut contents = [b'x'; 4096];
        contents[..8].copy_from_slice(&(number as u64).to_le_bytes());
        std::fs::write(upstream.join(format!("file-{number:05}")), contents).unwrap();
    }
    if files > 0 {
        commit(&upstream);
    }
    git(root, &["clone", "--quiet", "repo", "source"]);
    let source = root.join("source");
    git(&source, &["config", "--local", "user.name", "Fixture"]);
    git(
        &source,
        &["config", "--local", "user.email", "fixture@example.test"],
    );
    source
}

fn commit(path: &Path) {
    git(path, &["add", "."]);
    git(
        path,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.test",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-m",
            "fixture change",
        ],
    );
}

fn head(path: &Path, reference: &str) -> String {
    git2::Repository::open(path)
        .unwrap()
        .refname_to_id(reference)
        .unwrap()
        .to_string()
}

fn rows(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

struct Profile {
    counts: bool,
    trace: PathBuf,
}

impl Profile {
    fn call(
        &self,
        bridge: &Bridge,
        case: &str,
        pair: usize,
        method: &str,
        variant: &str,
        params: Value,
    ) -> Value {
        let before = bridge.ok("bridge.stats", json!({}));
        if self.counts {
            std::fs::write(&self.trace, []).unwrap();
        }
        let start = Instant::now();
        let result = bridge.ok(method, params);
        let wall_ms = start.elapsed().as_secs_f64() * 1000.0;
        let after = bridge.ok("bridge.stats", json!({}));
        let mut sample = json!({"case":case,"pair":pair,"action":method,"variant":variant,"wall_ms":wall_ms,
            "load":std::fs::read_to_string("/proc/loadavg").unwrap().split_whitespace().next()});
        sample["stages"] = delta(
            &before["workspace_review_stages"][method],
            &after["workspace_review_stages"][method],
        );
        sample["frame"] = delta(&before["methods"][method], &after["methods"][method]);
        assert!(sample["stages"]["dispatch"]["count"].as_u64().is_some());
        assert!(sample["stages"]["worker"]["count"].as_u64().is_some());
        assert!(sample["stages"]["settlement"]["count"].as_u64().is_some());
        let expected_seeds = check_stage_counts(&sample["stages"], case, pair, method, variant);
        if self.counts {
            let mut git = self.git_counts();
            assert_eq!(git["fsck_succeeded"], expected_seeds, "{case} {variant}");
            git["timed_direct"] =
                json!(sample["stages"]["git_start"]["count"].as_u64().unwrap_or(0));
            sample["git"] = git;
        }
        println!("WORKSPACE_REVIEW_PROFILE {sample}");
        result
    }

    fn git_counts(&self) -> Value {
        let mut names = std::collections::BTreeMap::new();
        let mut successful = std::collections::BTreeSet::new();
        for line in std::fs::read_to_string(&self.trace).unwrap().lines() {
            let event: Value = serde_json::from_str(line).unwrap();
            let sid = || event["sid"].as_str().unwrap().to_owned();
            match event["event"].as_str() {
                Some("cmd_name") => {
                    names.insert(sid(), event["name"].as_str().unwrap().to_owned());
                }
                Some("exit") if event["code"] == 0 => {
                    successful.insert(sid());
                }
                _ => {}
            }
        }
        let mut commands = std::collections::BTreeMap::<String, usize>::new();
        let mut descendants = 0;
        let mut fsck_succeeded = 0;
        for (sid, name) in names {
            if sid.contains('/') {
                descendants += 1;
            } else {
                if name == "fsck" && successful.contains(&sid) {
                    fsck_succeeded += 1;
                }
                *commands.entry(name).or_default() += 1;
            }
        }
        json!({"direct":commands.values().sum::<usize>(),"descendants":descendants,
            "commands":commands,"fsck_succeeded":fsck_succeeded})
    }
}

fn check_stage_counts(stages: &Value, case: &str, pair: usize, method: &str, variant: &str) -> u64 {
    let count = |name: &str| stages[name]["count"].as_u64().unwrap_or(0);
    let expected_seeds = match variant {
        "first_receiver" if case.starts_with("disjoint") => 2,
        "first_receiver" => 1,
        _ => 0,
    };
    assert_eq!(count("receiver_seed"), expected_seeds, "{case} {variant}");
    if method == "workspace.create" && matches!(case, "fetch-cold" | "fetch-recent") {
        assert_eq!(
            count("fetch"),
            u64::from(case == "fetch-cold"),
            "{case} {pair}"
        );
    }
    if method == "workspace.delete" {
        assert_eq!(
            count("process_retirement"),
            if case == "small-live" { 2 } else { 0 },
            "{case}"
        );
    }
    expected_seeds
}

fn delta(before: &Value, after: &Value) -> Value {
    let Some(stages) = after.as_object() else {
        return json!({});
    };
    stages.iter().filter_map(|(stage, row)| {
        let count = row["count"].as_u64()?.checked_sub(before[stage]["count"].as_u64().unwrap_or(0))?;
        (count > 0).then(|| (stage.clone(), json!({"count":count,
            "ms": row["sum_ms"].as_f64().unwrap() - before[stage]["sum_ms"].as_f64().unwrap_or(0.0)})))
    }).collect::<serde_json::Map<_, _>>().into()
}

struct Case {
    name: &'static str,
    project: Value,
    source_count: usize,
    git_count: usize,
    live: bool,
    remote_merge: bool,
}

impl Case {
    fn register(
        bridge: &Bridge,
        root: &Path,
        name: &'static str,
        files: usize,
        layout: &str,
    ) -> Self {
        let root = root.join(name);
        std::fs::create_dir(&root).unwrap();
        let source = repo_with_origin(&root.join("first"), files);
        let mut sources = vec![json!({"path":source,"name":"First","base_branch":"main"})];
        if matches!(layout, "shared" | "mixed") {
            let linked = root.join("linked");
            git(
                &source,
                &["worktree", "add", "-b", "other", linked.to_str().unwrap()],
            );
            // Keep the two reviewed refs distinct while retaining the common Git directory.
            git(&source, &["push", "-u", "origin", "other"]);
            sources.push(json!({"path":linked,"name":"Linked","base_branch":"other"}));
        }
        if matches!(layout, "disjoint" | "mixed") {
            let other = repo_with_origin(&root.join("second"), files);
            git(&other, &["checkout", "-b", "other"]);
            git(&other, &["push", "-u", "origin", "other"]);
            sources.push(json!({"path":other,"name":"Second","base_branch":"other"}));
        }
        let git_count = sources.len();
        if git_count > 1 {
            let plain = root.join("plain");
            std::fs::create_dir(&plain).unwrap();
            for number in 0..32 {
                std::fs::write(plain.join(format!("note-{number}")), [b'x'; 4096]).unwrap();
            }
            sources.push(json!({"path":plain,"name":"Notes"}));
        }
        let created = bridge.ok("project.create", json!({"name":name,"sources":sources}));
        Self {
            name,
            project: created["project_id"].clone(),
            source_count: sources.len(),
            git_count,
            live: name == "small-live",
            remote_merge: name == "disjoint-remote",
        }
    }

    fn sample(&self, bridge: &Bridge, profile: &Profile, pair: usize) {
        let call = |method, variant, params| {
            profile.call(bridge, self.name, pair, method, variant, params)
        };
        let workspace = call(
            "workspace.create",
            "primary",
            json!({"project_id":self.project,
            "name":format!("sample-{pair}"),"isolation":"worktree"}),
        );
        assert_eq!(rows(&workspace["directories"]).len(), self.source_count);
        let open = json!({"workspace_id":workspace["workspace_id"],
            "request_id":format!("sample-{}-{pair}", self.name),"title":"Profile fixture","description":"Disposable review for the action baseline."});
        let receiver = if pair == 0 {
            "first_receiver"
        } else {
            "existing_receiver"
        };
        let opened = call("tasks.review.open", receiver, open.clone());
        let replay = call("tasks.review.open", "replay", open);
        assert_eq!(opened["task"]["id"], replay["task"]["id"]);
        let bindings = rows(&opened["review"]["bindings"]);
        assert_eq!(bindings.len(), self.git_count);
        let task = &opened["task"]["id"];
        let version = &opened["review"]["version"];
        let refreshed = call(
            "tasks.review.refresh",
            "unchanged",
            json!({"task_id":task,"expected_version":version}),
        );
        assert_eq!(refreshed["review"]["version"], *version);
        let updated: Vec<_> = bindings
            .iter()
            .map(|binding| {
                let working = Path::new(binding["working_repository"].as_str().unwrap());
                std::fs::write(working.join(format!("change-{pair}")), "committed change\n")
                    .unwrap();
                commit(working);
                json!({"directory_id":binding["directory_id"],"expected_head":head(working,"HEAD"),
                "expected_received_head":binding["last_received_head"]})
            })
            .collect();
        let pushed = call(
            "tasks.review.push",
            "primary",
            json!({"task_id":task,"expected_version":version,"sources":updated}),
        );
        assert_eq!(pushed["review"]["version"], version.as_u64().unwrap() + 1);
        assert!(rows(&pushed["sources"])
            .iter()
            .all(|source| source["status"] == "published"));
        // Publish through Git itself to exercise the refresh that captures
        // a new revision, separately from the no-op refresh above.
        let binding = &bindings[0];
        let working = Path::new(binding["working_repository"].as_str().unwrap());
        std::fs::write(working.join("external.txt"), format!("external {pair}")).unwrap();
        commit(working);
        let refspec = format!("HEAD:{}", binding["receiving_ref"].as_str().unwrap());
        git(
            working,
            &["push", binding["remote_name"].as_str().unwrap(), &refspec],
        );
        let changed = call(
            "tasks.review.refresh",
            "changed",
            json!({
                "task_id":task,"expected_version":pushed["review"]["version"]
            }),
        );
        assert_eq!(
            changed["review"]["version"],
            pushed["review"]["version"].as_u64().unwrap() + 1
        );
        let selected: Vec<_> = bindings.iter().map(|binding| {
            let source = Path::new(binding["source_repository"].as_str().unwrap());
            let base = binding["base_branch_ref"].as_str().unwrap();
            let mut selection = json!({"directory_id":binding["directory_id"],"expected_base_head":head(source,base)});
            if self.remote_merge {
                selection["push"] = json!({"remote":"origin","branch":base.strip_prefix("refs/heads/").unwrap()});
            }
            selection
        }).collect();
        let merged = call(
            "tasks.review.merge",
            "primary",
            json!({"task_id":task,
            "expected_version":changed["review"]["version"],
            "snapshot_id":rows(&changed["review"]["snapshots"]).last().unwrap()["id"],"sources":selected}),
        );
        assert_eq!(
            merged["review"]["pull_request"]["status"], "merged",
            "{merged}"
        );
        if self.remote_merge {
            let published = rows(&merged["review"]["actions"])
                .iter()
                .flat_map(|action| rows(&action["steps"]))
                .filter(|step| step["kind"] == "push" && step["status"] == "succeeded")
                .count();
            assert_eq!(published, self.git_count, "{merged}");
        }
        if self.live {
            for _ in 0..2 {
                bridge.ok(
                    "term.create",
                    json!({"workspace_id":workspace["workspace_id"]}),
                );
            }
        }
        call(
            "workspace.delete",
            "primary",
            json!({"workspace_id":workspace["workspace_id"]}),
        );
    }
}

#[test]
#[ignore = "profiling: disposable RPC fixtures, counts pass followed by timing pass"]
fn workspace_review_stage_profile() {
    let _fixture = FIXTURE.lock().unwrap_or_else(|error| error.into_inner());
    let temporary = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(temporary.path()).unwrap();
    isolate_git(&root);
    let counts = std::env::var_os("WORKSPACE_REVIEW_PROFILE_COUNTS").is_some();
    let profile = Profile {
        counts,
        trace: root.join("git-events"),
    };
    if counts {
        std::env::set_var("GIT_TRACE2_EVENT", &profile.trace);
    }
    let bridge = Bridge::boot(&root);
    for (names, files, layouts) in [
        (["small", "large"], [0, 2048], ["single", "single"]),
        (["disjoint", "shared"], [0, 0], ["disjoint", "shared"]),
        (
            ["single-directory", "disjoint-many"],
            [0, 0],
            ["single", "disjoint"],
        ),
        (["small-idle", "small-live"], [0, 0], ["single", "single"]),
        (
            ["disjoint-local", "disjoint-remote"],
            [0, 0],
            ["disjoint", "disjoint"],
        ),
    ] {
        let cases = [0, 1].map(|i| Case::register(&bridge, &root, names[i], files[i], layouts[i]));
        for pair in 0..if counts { 2 } else { PAIRS + 1 } {
            let order = if pair % 2 == 0 { [0, 1] } else { [1, 0] };
            for index in order {
                cases[index].sample(&bridge, &profile, pair);
            }
        }
    }
    cut_freshness(&bridge, &profile, &root);
    if counts {
        archive_during_push(&bridge, &root);
    }
}

fn isolate_git(root: &Path) {
    let home = root.join("home");
    std::fs::create_dir(&home).unwrap();
    std::env::set_var("HOME", home);
    let bin = private_path(root);
    let nice = ["/usr/bin/nice", "/bin/nice"]
        .into_iter()
        .find(|path| Path::new(path).is_file())
        .expect("the fixture needs nice for receiver seeding");
    std::os::unix::fs::symlink(nice, bin.join("nice")).unwrap();
    std::env::set_var("PATH", bin);
    std::env::set_var("SHELL", "/bin/sh");
    std::env::set_var("GIT_CONFIG_SYSTEM", "/dev/null");
    std::env::set_var("GIT_CONFIG_GLOBAL", "/dev/null");
    std::env::remove_var("GIT_TRACE2_PARENT_SID");
    std::env::remove_var("GIT_TRACE2_EVENT");
}

#[test]
#[ignore = "profiling: one paired observation per fixture and executable"]
fn review_open_comparison_profile() {
    let _fixture = FIXTURE.lock().unwrap_or_else(|error| error.into_inner());
    let temporary = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(temporary.path()).unwrap();
    isolate_git(&root);
    let pair: usize = std::env::var("WORKSPACE_REVIEW_OPEN_PROFILE_PAIR")
        .map_or(0, |value| value.parse().unwrap());
    let profile = Profile {
        counts: std::env::var_os("WORKSPACE_REVIEW_PROFILE_COUNTS").is_some(),
        trace: root.join("git-events"),
    };
    if profile.counts {
        std::env::set_var("GIT_TRACE2_EVENT", &profile.trace);
    }
    let bridge = Bridge::boot(&root);
    let mut cases = [("open-single", "single"), ("open-independent", "disjoint")];
    if pair % 2 == 1 {
        cases.reverse();
    }
    for (name, layout) in cases {
        let case = Case::register(&bridge, &root, name, 0, layout);
        let request = |name| {
            let workspace = bridge.ok(
                "workspace.create",
                json!({"project_id":case.project,
                "name":name,"isolation":"worktree"}),
            );
            json!({"workspace_id":workspace["workspace_id"],"request_id":name,
                "title":"Opening comparison","description":"Disposable opening benchmark."})
        };
        bridge.ok("tasks.review.open", request("seed"));
        let measured = profile.call(
            &bridge,
            name,
            pair,
            "tasks.review.open",
            "existing_receiver",
            request("measure"),
        );
        assert_eq!(rows(&measured["review"]["bindings"]).len(), case.git_count);
    }
}

#[test]
fn review_open_keeps_partial_preparation() {
    let _fixture = FIXTURE.lock().unwrap_or_else(|error| error.into_inner());
    check_partial_preparation("disjoint", false);
    check_partial_preparation("mixed", true);
}

fn check_partial_preparation(layout: &str, fail_first: bool) {
    use build_bridge::reviews::model::{ReviewOpeningState, ReviewPreparationState};
    use build_bridge::store::Store;

    let temporary = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(temporary.path()).unwrap();
    isolate_git(&root);
    let bridge = Bridge::boot(&root);
    let store = Store::new(root.join("store")).unwrap();
    let case = Case::register(&bridge, &root, "open-failure", 0, layout);
    let workspace = bridge.ok(
        "workspace.create",
        json!({"project_id":case.project,
        "name":"opening-failure","isolation":"worktree"}),
    );
    let directories = rows(&workspace["directories"]);
    let sibling = case.git_count - 1;
    let succeeded = if fail_first { sibling } else { 0 };
    let succeeded_id = directories[succeeded]["id"].as_str().unwrap();
    let gates = gate_opening_fetches(&root, directories, sibling, fail_first);
    let request = json!({"workspace_id":workspace["workspace_id"],"request_id":"opening-failure",
        "title":"Partial preparation probe","description":"Disposable review with a second directory failure."});
    let job = bridge.call_on_thread("tasks.review.open", request.clone());
    let wait_for = |ready: &dyn Fn() -> bool| {
        let deadline = Instant::now() + Duration::from_secs(12);
        while !ready() && !job.is_finished() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        ready()
    };
    let both_started =
        wait_for(&|| gates.join("first.started").exists() && gates.join("second.started").exists());
    std::fs::remove_file(gates.join("first.pause")).unwrap();
    let progress_while_paused = both_started
        && if fail_first {
            wait_for(&|| gates.join("first.failed").exists())
                && !job.is_finished()
                && store
                    .load_unfinished_review_openings()
                    .unwrap()
                    .iter()
                    .any(|opening| opening.state == ReviewOpeningState::Preparing)
        } else {
            wait_for(&|| {
                store
                    .load_unfinished_review_openings()
                    .unwrap()
                    .iter()
                    .any(|opening| opening.bindings[0].preparation == ReviewPreparationState::Ready)
            })
        };
    std::fs::remove_file(gates.join("second.pause")).unwrap();
    let failed = job.join().unwrap();
    assert!(
        both_started,
        "independent directories did not both reach their fetch gates: {failed}"
    );
    assert!(
        progress_while_paused,
        "opening did not preserve progress while the second directory waited"
    );
    assert_eq!(failed["ok"], false, "{failed}");
    let opening = assert_partial_journal(&store, succeeded, succeeded_id);
    let prepared = &opening.bindings[succeeded];
    let opened = bridge.ok("tasks.review.open", request);
    assert_eq!(opened["task"]["id"], opening.task.id);
    assert_eq!(
        opened["review"]["bindings"][succeeded]["last_received_head"],
        prepared.last_received_head.as_deref().unwrap()
    );
}

#[test]
fn review_open_refuses_moved_base_or_working_head() {
    let _fixture = FIXTURE.lock().unwrap_or_else(|error| error.into_inner());
    for moved in ["base", "head", "checkout"] {
        check_moved_opening_ref(moved);
    }
}

fn check_moved_opening_ref(moved: &str) {
    let temporary = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(temporary.path()).unwrap();
    isolate_git(&root);
    let bridge = Bridge::boot(&root);
    let case = Case::register(&bridge, &root, "moving-ref", 0, "single");
    let workspace = bridge.ok(
        "workspace.create",
        json!({"project_id":case.project,
        "name":"moving-ref","isolation":"worktree"}),
    );
    let work = Path::new(workspace["directories"][0]["path"].as_str().unwrap());
    let source = root.join("moving-ref/first/source");
    let next = std::process::Command::new("git")
        .current_dir(work)
        .args([
            "commit-tree",
            "HEAD^{tree}",
            "-p",
            "HEAD",
            "-m",
            "new commit",
        ])
        .output()
        .unwrap();
    assert!(
        next.status.success(),
        "{}",
        String::from_utf8_lossy(&next.stderr)
    );
    let next = String::from_utf8(next.stdout).unwrap();
    let (repository, reference) = if moved == "base" {
        (source.as_path(), "refs/heads/main")
    } else {
        (work, "HEAD")
    };
    let home = root.join("home");
    std::fs::write(
        home.join("moving-repo"),
        format!("{}\n", repository.display()),
    )
    .unwrap();
    std::fs::write(home.join("moving-ref"), format!("{reference}\n")).unwrap();
    std::fs::write(home.join("moving-oid"), next).unwrap();
    if moved == "checkout" {
        let repository = git2::Repository::open(work).unwrap();
        let original = repository.head().unwrap();
        std::fs::write(
            home.join("original-branch"),
            format!("{}\n", original.name().unwrap()),
        )
        .unwrap();
    }
    replace_git(
        &root,
        r#"
case " $* " in
  *" remote get-url --push --all "*)
    if [ -f "$HOME/destination-checked" ] && [ ! -f "$HOME/moved" ]; then
      read -r repo < "$HOME/moving-repo"
      read -r ref < "$HOME/moving-ref"
      read -r oid < "$HOME/moving-oid"
      if [ -f "$HOME/original-branch" ]; then
        read -r branch < "$HOME/original-branch"
        git -C "$repo" symbolic-ref HEAD "$branch" || exit 1
      else
        git -C "$repo" update-ref "$ref" "$oid" || exit 1
      fi
      : > "$HOME/moved"
    fi
    : > "$HOME/destination-checked"
    ;;
esac
"#,
    );
    let result = bridge.call("tasks.review.open", json!({"workspace_id":workspace["workspace_id"],
        "request_id":"moving-ref","title":"Moving ref probe","description":"Disposable review with a changed expected ref."}));
    assert!(home.join("moved").exists());
    assert_eq!(
        result["ok"], false,
        "opening accepted a moved {moved}: {result}"
    );
    let store = build_bridge::store::Store::new(root.join("store")).unwrap();
    let openings = store.load_unfinished_review_openings().unwrap();
    let [opening] = openings.as_slice() else {
        panic!("expected an unfinished opening")
    };
    assert!(store.load_review(&opening.task.id).unwrap().is_none());
    let binding = &opening.bindings[0];
    assert!(binding.last_received_head.is_none());
    let receiver = git2::Repository::open_bare(&binding.receiving_repository).unwrap();
    assert!(
        matches!(receiver.find_reference(&binding.receiving_ref), Err(error) if error.code() == git2::ErrorCode::NotFound),
        "refusal must leave the receiving ref absent"
    );
}

fn assert_partial_journal(
    store: &build_bridge::store::Store,
    succeeded: usize,
    succeeded_id: &str,
) -> build_bridge::reviews::model::ReviewOpening {
    use build_bridge::reviews::model::{ReviewOpeningState, ReviewPreparationState};

    let openings = store.load_unfinished_review_openings().unwrap();
    let [opening] = openings.as_slice() else {
        panic!("expected one unfinished opening")
    };
    assert_eq!(opening.state, ReviewOpeningState::Failed);
    assert!(opening
        .error
        .as_deref()
        .unwrap()
        .contains("fixture refused a directory"));
    assert!(store.load_review(&opening.task.id).unwrap().is_none());
    for (index, binding) in opening.bindings.iter().enumerate() {
        let expected = if index == succeeded {
            ReviewPreparationState::Ready
        } else {
            ReviewPreparationState::Planned
        };
        assert_eq!(binding.preparation, expected);
    }
    let prepared = &opening.bindings[succeeded];
    assert_eq!(prepared.directory_id, succeeded_id);
    assert_eq!(
        head(&prepared.receiving_repository, &prepared.receiving_ref),
        prepared.last_received_head.as_deref().unwrap()
    );

    opening.clone()
}

fn gate_opening_fetches(
    root: &Path,
    directories: &[Value],
    sibling: usize,
    fail_first: bool,
) -> PathBuf {
    let gates = root.join("home");
    for (gate, index) in [("first", 0), ("second", sibling)] {
        let directory = &directories[index];
        let path = directory["path"].as_str().unwrap();
        std::fs::write(gates.join(format!("{gate}.path")), format!("{path}\n")).unwrap();
        std::fs::write(gates.join(format!("{gate}.pause")), []).unwrap();
    }
    let failing_gate = if fail_first { "first" } else { "second" };
    std::fs::write(gates.join(format!("{failing_gate}.fail")), []).unwrap();
    replace_git(
        root,
        r#"
case " $* " in
  *" fetch "*)
    for gate in first second; do
      if [ -f "$HOME/$gate.pause" ]; then
        read -r path < "$HOME/$gate.path"
        case " $* " in
          *" -- $path "*)
            : > "$HOME/$gate.started"
            while [ -f "$HOME/$gate.pause" ]; do /bin/sleep 0.02; done
            if [ -f "$HOME/$gate.fail" ]; then
              : > "$HOME/$gate.failed"
              echo 'fixture refused a directory' >&2
              exit 1
            fi
            ;;
        esac
      fi
    done
    ;;
esac
"#,
    );
    gates
}

fn cut_freshness(bridge: &Bridge, profile: &Profile, root: &Path) {
    for pair in 0..if profile.counts { 1 } else { PAIRS } {
        let create = |label| {
            let name = format!("{label}-{pair}");
            let path = repo_with_origin(&root.join(&name), 0);
            bridge.ok(
                "project.create",
                json!({"name":name,"sources":[{"path":path}]}),
            )
        };
        let cold = create("fetch-cold");
        let recent = create("fetch-recent");
        let warmup = bridge.ok(
            "workspace.create",
            json!({"project_id":recent["project_id"],
            "name":"warmup","isolation":"worktree"}),
        );
        bridge.ok(
            "workspace.delete",
            json!({"workspace_id":warmup["workspace_id"]}),
        );
        let cases = [("fetch-cold", cold), ("fetch-recent", recent)];
        let order = if pair % 2 == 0 { [0, 1] } else { [1, 0] };
        for index in order {
            let (label, project) = &cases[index];
            let workspace = profile.call(
                bridge,
                label,
                pair,
                "workspace.create",
                "primary",
                json!({"project_id":project["project_id"],"name":"sample","isolation":"worktree"}),
            );
            bridge.ok(
                "workspace.delete",
                json!({"workspace_id":workspace["workspace_id"]}),
            );
        }
    }
}

fn replace_git(root: &Path, before_git: &str) {
    use std::os::unix::fs::PermissionsExt;

    let git_path = root.join("bin/git");
    let real_git = git_path.canonicalize().unwrap();
    std::fs::remove_file(&git_path).unwrap();
    std::fs::write(
        &git_path,
        format!(
            "#!/bin/sh\n{before_git}\nexec \"{}\" \"$@\"\n",
            real_git.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&git_path, std::fs::Permissions::from_mode(0o700)).unwrap();
}

fn archive_during_push(bridge: &Bridge, root: &Path) {
    let producer = Case::register(bridge, root, "publishing-project", 0, "single");
    let unrelated = Case::register(bridge, root, "unrelated-project", 0, "single");
    let workspace = bridge.ok(
        "workspace.create",
        json!({"project_id":producer.project,
        "name":"archive-probe","isolation":"worktree"}),
    );
    let open = bridge.ok(
        "tasks.review.open",
        json!({"workspace_id":workspace["workspace_id"],
        "request_id":"archive-probe","title":"Archive probe","description":"Disposable review for the action baseline."}),
    );
    let binding = &open["review"]["bindings"][0];
    let work = Path::new(binding["working_repository"].as_str().unwrap());
    std::fs::write(work.join("probe.txt"), "change").unwrap();
    commit(work);

    // Pause the fixture's only Git fetch after the review job has claimed
    // the filesystem. All other Git commands use the same real executable.
    replace_git(
        root,
        r#"
case " $* " in
  *" fetch "*)
    if [ -f "$HOME/pause-fetch" ]; then
      : > "$HOME/fetch-started"
      while [ -f "$HOME/pause-fetch" ]; do /bin/sleep 0.02; done
    fi
    ;;
esac
"#,
    );
    let pause = root.join("home/pause-fetch");
    let started = root.join("home/fetch-started");
    std::fs::write(&pause, []).unwrap();

    let job = bridge.call_on_thread(
        "tasks.review.push",
        json!({
            "task_id":open["task"]["id"], "expected_version":open["review"]["version"],
            "sources":[{"directory_id":binding["directory_id"], "expected_head":head(work,"HEAD"),
                "expected_received_head":binding["last_received_head"]}]
        }),
    );
    let deadline = Instant::now() + Duration::from_secs(10);
    while !started.exists() && !job.is_finished() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    let archive = json!({"project_id":unrelated.project});
    let during = started
        .exists()
        .then(|| bridge.call("project.archive", archive.clone()));
    std::fs::remove_file(pause).unwrap();
    let pushed = job.join().unwrap();
    let during = during.expect("review fetch did not reach the fixture gate");
    assert_eq!(during["ok"], false, "{during}");
    assert_eq!(
        during["details"]["blockers"],
        json!(["wait for filesystem operations to finish"])
    );
    assert_eq!(pushed["ok"], true, "{pushed}");
    bridge.ok("project.archive", archive);
    println!("WORKSPACE_REVIEW_INTERFERENCE archive_during_push=conflict archive_after_push=ok");
}
