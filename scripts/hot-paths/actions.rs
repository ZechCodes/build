fn profile_seed(many: bool) -> Busy {
    let n = if many { 200 } else { 4 };
    Busy::with_seed_size(
        2,
        "",
        if many { 128 } else { 32 },
        BusySeed {
            conversations: n,
            worktrees: 4,
            tasks: if many { 700 } else { 20 },
            maintenance_interval: Some(Duration::from_secs(180)),
        },
        |app, owners, _| {
            for (owner, _) in owners {
                app.board
                    .attention_mut()
                    .interact(owner, "2026-10-20T12:00:00Z");
            }
        },
    )
    .0
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn profile_actions() {
    use crate::http::runtime::tests::subscriptions::stream_bounds::Probe;
    use crate::probe::cpu;
    use crate::rtc::{IcePolicy, WebrtcPeerFactory};
    let many = std::env::var_os("LARGE").is_some();
    let busy = profile_seed(many);
    let handler = || AppState::handler(busy.state.clone());
    let intake = FrameIntake::new(handler(), crate::transport::generate_transport_keypair());
    let (project, repo) = {
        let mut app = busy.state.lock().unwrap();
        app.set_authorized_peer_factory(
            WebrtcPeerFactory::new(intake.clone(), IcePolicy::default()),
            tokio::runtime::Handle::current(),
            Default::default(),
        );
        (
            app.project_at(0).id.clone(),
            app.project_at(0).repo_path.clone(),
        )
    };
    let http = Probe::new(handler()).await;
    let mut peer = crate::peer::Endpoint::open("probe-a", intake.clone()).await;
    let mut other = crate::peer::Endpoint::open("probe-b", intake).await;
    if std::env::var_os("PRESSURE").is_some() {
        std::fs::write(repo.join("probe.webm"), vec![0u8; 2_097_152]).unwrap();
        for bytes in [262144usize, 1048576] {
            let params = json!({"project_id":project, "path":"probe.webm",
                "range":{"offset":0,"bytes":bytes,"raw":true}});
            for rtc in [true, false] {
                busy.samples.clear();
                if rtc {
                    peer.pressure(bytes, &params).await;
                } else {
                    http.pressure(bytes, &params).await;
                }
                println!(
                    "HP phases pressure {bytes} {rtc} {}",
                    busy.samples.snapshot()
                );
            }
        }
        return;
    }
    let (owner, agent) = &busy.owners[0];
    let task = &busy.tasks[0];
    let cases = busy_rpc_cases(&busy);
    let empty = json!({});
    let mut post = cases[1].1.clone();
    post.as_object_mut().unwrap().remove("entity_id");
    let lines = if many { 220 } else { 24 };
    std::fs::write(
        repo.join("sample.txt"),
        ("x".repeat(48) + "\n").repeat(lines),
    )
    .unwrap();
    for i in 1..(if many { 240 } else { 16 }) {
        std::fs::write(repo.join(format!("entry-{i}.txt")), b"").unwrap();
    }
    let requests = [
        (
            "project.list",
            empty.clone(),
            "/v1/projects".into(),
            Value::Null,
        ),
        ("board.list", empty.clone(), "/v1/board".into(), Value::Null),
        (
            "thread.page",
            json!({"entity_id":owner,"agent_id":agent}),
            format!("/v1/entities/{owner}/message-queries"),
            json!({"agent_id":agent}),
        ),
        (
            "tasks.list",
            json!({"project_id":project,"summary":true,"limit":500}),
            format!("/v1/projects/{project}/task-queries"),
            json!({"summary":true,"limit":500}),
        ),
        (
            "tasks.get",
            json!({"task_id":task}),
            format!("/v1/tasks/{task}"),
            Value::Null,
        ),
        (
            "fs.tree",
            json!({"project_id":project}),
            "/v1/files/tree-queries".into(),
            json!({"project_id":project}),
        ),
        (
            "fs.read",
            json!({"project_id":project,"path":"sample.txt"}),
            "/v1/files/content-queries".into(),
            json!({"project_id":project,"path":"sample.txt"}),
        ),
        (
            "git.diff",
            json!({"project_id":project,"paths":["sample.txt"]}),
            "/v1/git/diff-queries".into(),
            json!({"project_id":project,"paths":["sample.txt"]}),
        ),
        (
            "fs.list",
            json!({"path":repo}),
            "/v1/filesystem/directory-queries".into(),
            json!({"path":repo}),
        ),
        (
            "git.show",
            cases[4].1.clone(),
            "/v1/git/commit-queries".into(),
            cases[4].1.clone(),
        ),
        (
            "workspace.get",
            json!({"workspace_id":owner}),
            format!("/v1/workspaces/{owner}/detail-queries"),
            empty.clone(),
        ),
        (
            "workspace.list",
            json!({"project_id":project}),
            "/v1/workspace-queries".into(),
            json!({"project_id":project}),
        ),
        (
            "term.list",
            json!({"project_id":project}),
            "/v1/terminal-roster-queries".into(),
            json!({"project_id":project}),
        ),
        (
            "thread.post",
            cases[1].1.clone(),
            format!("/v1/entities/{owner}/messages"),
            post,
        ),
    ];
    if let Ok(mode) = std::env::var("TRIPS") {
        use std::io::Write;
        println!("HP ready");
        std::io::stdout().flush().unwrap();
        for line in std::io::stdin().lines() {
            let line = line.unwrap();
            let Some((name, params, path, body)) = requests.iter().find(|row| row.0 == line) else {
                println!("HP skip");
                std::io::stdout().flush().unwrap();
                continue;
            };
            busy.samples.clear();
            let t = Instant::now();
            let ok = if mode == "rtc" {
                peer.ask(name, params.clone()).await["ok"] == true
            } else {
                http.run(path, body).await.0
            };
            let elapsed = t.elapsed();
            let phases = busy.samples.snapshot();
            let ms = |phase: &str| phases[*name][phase]["sum_ms"].as_f64().unwrap_or_default();
            let wait = [
                "frame.queued",
                "frame.permit_wait",
                "frame.lock_wait",
                "frame.scope_wait",
                "frame.pool_wait",
                "frame.spawn_wait",
                "read.sql_wait",
                "read.class_wait",
                "read.bulk_wait",
            ]
            .iter()
            .map(|k| ms(k))
            .sum::<f64>();
            println!(
                "HP trip {} {} {} {}",
                ok,
                elapsed.as_secs_f64() * 1000.,
                ms("frame.total"),
                wait
            );
            std::io::stdout().flush().unwrap();
        }
        return;
    }
    for (method, params, path, body) in requests {
        if std::env::var_os("WIRE").is_some() {
            break;
        }
        for rtc in [false, true] {
            busy.samples.clear();
            let n = if method == "thread.post" { 24 } else { 110 };
            let mut rows = vec![];
            let start_cpu = cpu();
            for _ in 0..n {
                let p = params.clone();
                let t = Instant::now();
                let (ok, size, elapsed) = if rtc {
                    let answer = peer.ask(method, p).await;
                    let elapsed = t.elapsed();
                    (
                        answer["ok"] == true,
                        serde_json::to_vec(&answer).unwrap().len(),
                        elapsed,
                    )
                } else {
                    let (ok, size) = http.run(&path, &body).await;
                    (ok, size, t.elapsed())
                };
                if !ok {
                    println!("HP refused {method} {rtc}");
                    break;
                }
                rows.push((elapsed.as_nanos(), size));
            }
            let spent = cpu() - start_cpu;
            println!(
                "HP calls {method} {rtc} {spent} {} {}",
                json!(rows),
                busy.samples.snapshot()
            );
        }
    }
    if std::env::var_os("WIRE").is_some() {
        for bytes in [1024usize, 262144, 1048576, 2097152] {
            let page = json!({"probe":0,"id":1,"ok":true,"result":{"content_b64":"x".repeat(bytes.div_ceil(3)*4)}});
            for _ in 0..105 {
                for split in [false, true] {
                    tokio::time::timeout(
                        Duration::from_secs(10),
                        peer.pair(&mut other, split, page.clone()),
                    )
                    .await
                    .unwrap();
                }
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn profile_seen() {
    use crate::probe::{SIGNAL, WAIT};
    for many in [false, true] {
        let busy = profile_seed(many);
        let store = busy.state.lock().unwrap().store.clone().unwrap();
        let handler = AppState::handler(busy.state.clone());
        let cases = busy_rpc_cases(&busy);
        let owner = &busy.owners[0].0;
        for named in [false, true] {
            let params = if named {
                cases[0].1.clone()
            } else {
                json!({"entity_id":owner})
            };
            let call_seen = || {
                let r = handler.call(
                    crate::carrier::SessionSender::detached("seen"),
                    req("entity.seen", params.clone()),
                );
                assert_eq!(r["ok"], true);
            };
            call_seen();
            let count = store.load_attention().len();
            for contended in [false, true] {
                busy.samples.clear();
                for _ in 0..105 {
                    let (signal, wait) = std::sync::mpsc::channel();
                    let lock = store.writer_for_test();
                    let before = lock.total_changes();
                    let held = contended.then_some(lock);
                    std::thread::scope(|s| {
                        let w = s.spawn(|| {
                            SIGNAL.set(Some(signal));
                            WAIT.set(Duration::ZERO);
                            let t = Instant::now();
                            call_seen();
                            (t.elapsed(), WAIT.get())
                        });
                        wait.recv_timeout(Duration::from_secs(2)).unwrap();
                        let other = s.spawn(|| {
                            let timer = crate::timing::FrameClock::new().frame("thread.post");
                            let p = json!({"entity_id":busy.owners[1].0});
                            let t = Instant::now();
                            drop(
                                busy.state
                                    .dispatch_lock(&timer, "thread.post", &p, None)
                                    .unwrap(),
                            );
                            t.elapsed()
                        });
                        if contended {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        drop(held);
                        let (wall, writer) = w.join().unwrap();
                        let second = other.join().unwrap();
                        let rows = store.writer_for_test().total_changes() - before;
                        println!(
                            "HP seen {count} {named} {contended} {} {} {} {rows}",
                            wall.as_nanos(),
                            writer.as_nanos(),
                            second.as_nanos()
                        );
                    });
                }
                println!(
                    "HP phases {count} {named} {contended} {}",
                    busy.samples.snapshot()
                );
            }
        }
    }
}
