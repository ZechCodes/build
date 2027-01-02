use super::*;
use std::io::Read;
use std::os::unix::net::UnixStream as Client;
use std::process::{Child, Command};
use std::time::Duration;
use tokio::net::UnixListener;

const HELPER: &str = "harness::pi_rpc::mcp::macos::tests::peer_fixture";
const STAGE: &str = "BUILD_TEST_PI_PEER_STAGE";
const SOCKET: &str = "BUILD_TEST_PI_PEER_SOCKET";

fn spawn(stage: &str, socket: &Path) -> Child {
    Command::new(std::env::current_exe().unwrap())
        .args(["--exact", HELPER])
        .env(STAGE, stage)
        .env(SOCKET, socket)
        .spawn()
        .unwrap()
}

#[test]
fn peer_fixture() {
    let Ok(stage) = std::env::var(STAGE) else {
        return;
    };
    let path = PathBuf::from(std::env::var_os(SOCKET).unwrap());
    match stage.as_str() {
        "supervisor" => assert!(spawn("pi", &path).wait().unwrap().success()),
        "pi" => assert!(spawn("proxy", &path).wait().unwrap().success()),
        "proxy" => {
            let mut client = Client::connect(path).unwrap();
            client
                .set_read_timeout(Some(Duration::from_secs(10)))
                .unwrap();
            assert_eq!(client.read(&mut [0]).unwrap(), 0);
        }
        _ => unreachable!(),
    }
}

async fn accept(listener: &UnixListener) -> UnixStream {
    tokio::time::timeout(Duration::from_secs(10), listener.accept())
        .await
        .unwrap()
        .unwrap()
        .0
}

#[tokio::test]
async fn authenticates_only_the_live_launch_chain_and_bound_socket() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("p");
    let listener = UnixListener::bind(&path).unwrap();
    let unrelated = Client::connect(&path).unwrap();
    let foreign_peer = accept(&listener).await;
    let exe = std::env::current_exe().unwrap();
    let files = PeerFiles::pin(&listener, &exe, &exe).unwrap();
    let mut supervisor = spawn("supervisor", &path);
    let launch = Launch::pin(files, supervisor.id()).unwrap();

    // Even the expected executable, run outside this Pi tree, gets no access.
    assert!(!launch.belongs_to_pi(&foreign_peer));
    drop(unrelated);

    let peer = accept(&listener).await;
    assert!(launch.belongs_to_pi(&peer));
    assert!(same_user(&peer, rustix::process::geteuid().as_raw()));
    assert!(!same_user(&peer, rustix::process::geteuid().as_raw() ^ 1));
    let mut wrong = launch.clone();
    wrong.files.pi = FileId::read(Path::new("/bin/sh")).unwrap();
    assert!(!wrong.belongs_to_pi(&peer));
    let mut wrong = launch.clone();
    wrong.files.bridge = FileId::read(Path::new("/bin/sh")).unwrap();
    assert!(!wrong.belongs_to_pi(&peer));
    let mut reused = launch.clone();
    reused.supervisor_id ^= 1;
    assert!(!reused.belongs_to_pi(&peer));

    let mut old = credentials(&peer).unwrap();
    old.token[7] ^= 1;
    assert!(!launch.matches_credentials(old));
    let mut wrong_image = credentials(&peer).unwrap();
    wrong_image.uuid[0] ^= 1;
    assert!(!launch.matches_credentials(wrong_image));

    std::fs::remove_file(&path).unwrap();
    let _replacement = UnixListener::bind(&path).unwrap();
    assert!(!launch.belongs_to_pi(&peer));
    drop(peer);
    assert!(supervisor.wait().unwrap().success());
    assert!(process(supervisor.id()).is_none());
}

#[tokio::test]
async fn rejects_closed_peer_and_missing_metadata() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("p");
    let listener = UnixListener::bind(&path).unwrap();
    let exe = std::env::current_exe().unwrap();
    let missing = root.path().join("missing");
    assert!(PeerFiles::pin(&listener, &exe, &missing).is_none());
    let files = PeerFiles::pin(&listener, &exe, &exe).unwrap();
    assert!(Launch::pin(files, u32::MAX).is_none());
    let client = Client::connect(&path).unwrap();
    let peer = accept(&listener).await;
    drop(client);
    assert!(credentials(&peer).is_none());
}
