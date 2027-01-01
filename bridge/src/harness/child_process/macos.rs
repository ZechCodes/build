#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const ROOT: &str = "BUILD_TEST_SUPERVISOR_DIR";
    const MODE: &str = "BUILD_TEST_SUPERVISOR_MODE";

    #[test]
    fn fixture() {
        let Some(root) = std::env::var_os(ROOT) else {
            return;
        };
        let mode = std::env::var(MODE).unwrap();
        let mut sleeper = crate::core_dump::command("/bin/sleep");
        sleeper.arg("8");
        if mode == "detached" {
            sleeper.process_group(0);
        }
        // The supervisor owns cleanup even if this process exits first.
        let child = sleeper.spawn().unwrap();
        let path = std::path::Path::new(&root);
        std::fs::write(path.join("tmp"), child.id().to_string()).unwrap();
        std::fs::rename(path.join("tmp"), path.join("ready")).unwrap();
        if mode == "killed" {
            rustix::process::kill_process(rustix::process::getpid(), rustix::process::Signal::KILL)
                .unwrap();
        }
        drop(child.wait_with_output());
    }

    fn until(condition: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(4);
        while !condition() {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn fixture_tree(mode: &str) {
        let root = tempfile::tempdir().unwrap();
        let (lease, mut bridge) = io::pipe().unwrap();
        bridge.write_all(b"unread input").unwrap();
        let mut agent = crate::core_dump::command(std::env::current_exe().unwrap());
        agent
            .args(["--exact", &format!("{}::fixture", module_path!().split_once("::").unwrap().1)])
            .env(ROOT, root.path())
            .env(MODE, mode)
            .stdin(lease.try_clone().unwrap());
        let supervisor = std::thread::spawn(move || supervise(&mut agent, &lease, true));
        let ready = root.path().join("ready");
        until(|| ready.is_file());
        let pid = std::fs::read_to_string(ready).unwrap().parse().unwrap();
        if mode == "detached" {
            assert!(crate::process_identity::start_time(pid).is_some());
            drop(bridge);
        }
        until(|| supervisor.is_finished());
        assert_eq!(supervisor.join().unwrap().is_ok(), mode == "detached");
        until(|| crate::process_identity::start_time(pid).is_none());
    }

    #[test]
    fn closed_lease_with_unread_input_stops_child_in_another_group() {
        fixture_tree("detached");
    }

    #[test]
    fn killed_agent_stops_its_group_with_bridge_still_alive() {
        fixture_tree("killed");
    }

    #[test]
    fn parent_watch_rejects_unrelated_pid() {
        assert!(watch_parent(std::process::id() as i32).is_err());
    }
}
