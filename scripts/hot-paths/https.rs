pub(crate) struct Probe(Bounds, Client, #[allow(dead_code)] SocketEvents);
impl Probe {
    pub(crate) async fn new(handler: FrameHandler) -> Self {
        let b = mount_probe(Arc::new(Pushes::default()), ExecutionService::new(handler)).await;
        let c = b.client("probe").await;
        let events = b.stream(&c).await;
        Self(b, c, events)
    }
    pub(crate) async fn run(&self, path: &str, body: &serde_json::Value) -> (bool, usize) {
        let get = body.is_null();
        let method = if get {
            reqwest::Method::GET
        } else {
            reqwest::Method::POST
        };
        let r = self
            .0
            .request_as(&self.1.bearer, method, path)
            .header("X-Build-Session", &self.1.session_id)
            .header("X-Build-Subscription", &self.1.subscription);
        let r = if get { r } else { r.json(body) };
        let bytes = r.send().await.unwrap().bytes().await.unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        (v["ok"] == true, bytes.len())
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn profile_sse() {
    let b = bounds().await;
    let c = b.client("probe").await;
    let mut events = b.stream(&c).await;
    for size in [32, 65536, 524288] {
        b.pushes.set(size, 1);
        for _ in 0..110 {
            let cpu = crate::probe::cpu();
            let t = std::time::Instant::now();
            let (status, reply) = b.push(&c).await;
            assert_eq!(status, StatusCode::OK);
            let (_, p) = events.next().await.unwrap();
            let elapsed = t.elapsed();
            assert_eq!(p["seq"], reply["result"]["seq"]);
            println!(
                "HP sse {} {} {}",
                size,
                elapsed.as_nanos(),
                crate::probe::cpu() - cpu
            );
        }
    }
    crate::probe::take_pushes();
}

impl Probe {
    pub(crate) async fn pressure(&self, bytes: usize, params: &serde_json::Value) {
        use std::sync::atomic::{AtomicBool, Ordering};
        let done = AtomicBool::new(false);
        let reader = || async {
            while !done.load(Ordering::Relaxed) {
                let t = std::time::Instant::now();
                let (ok, size) = self.run("/v1/files/content-queries", params).await;
                assert!(ok && size > bytes);
                println!(
                    "HP pressure https {bytes} false {} {size}",
                    t.elapsed().as_nanos()
                );
            }
        };
        let board = async {
            for _ in 0..105 {
                let t = std::time::Instant::now();
                let (ok, size) = self.run("/v1/board", &serde_json::Value::Null).await;
                assert!(ok);
                println!(
                    "HP pressure https {bytes} true {} {size}",
                    t.elapsed().as_nanos()
                );
            }
            done.store(true, Ordering::Relaxed);
        };
        tokio::join!(reader(), reader(), board);
    }
}
