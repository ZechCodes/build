//! Baseline over the in-process RPC handler, disposable repositories and a
//! disposable SQLite store. Run alone and with --nocapture to collect samples.
mod project_bridge;

use project_bridge::{git, init_repo, private_path, Bridge};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const PAIRS: usize = 20;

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
        let stages = &sample["stages"];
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
        if self.counts {
            let mut git = self.git_counts();
            assert_eq!(git["fsck_succeeded"], expected_seeds, "{case} {variant}");
            git["timed_direct"] = json!(count("git_start"));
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
        if layout == "shared" {
            let linked = root.join("linked");
            git(
                &source,
                &["worktree", "add", "-b", "other", linked.to_str().unwrap()],
            );
            // Keep the two reviewed refs distinct while retaining the common Git directory.
            git(&source, &["push", "-u", "origin", "other"]);
            sources.push(json!({"path":linked,"name":"Linked","base_branch":"other"}));
        } else if layout == "disjoint" {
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
    let temporary = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(temporary.path()).unwrap();
    let home = root.join("home");
    std::fs::create_dir(&home).unwrap();
    std::env::set_var("HOME", home);
    let bin = private_path(&root);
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
            profile.call(
                bridge,
                label,
                pair,
                "workspace.reclaim",
                "primary",
                json!({"workspace_id":workspace["workspace_id"]}),
            );
        }
    }
}

fn archive_during_push(bridge: &Bridge, root: &Path) {
    use std::os::unix::fs::PermissionsExt;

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
    let git_path = root.join("bin/git");
    let real_git = git_path.canonicalize().unwrap();
    std::fs::remove_file(&git_path).unwrap();
    std::fs::write(
        &git_path,
        format!(
            r#"#!/bin/sh
case " $* " in
  *" fetch "*)
    if [ -f "$HOME/pause-fetch" ]; then
      : > "$HOME/fetch-started"
      while [ -f "$HOME/pause-fetch" ]; do /bin/sleep 0.02; done
    fi
    ;;
esac
exec "{}" "$@"
"#,
            real_git.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&git_path, std::fs::Permissions::from_mode(0o700)).unwrap();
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
