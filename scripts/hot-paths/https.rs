pub(crate) struct Probe(Bounds, Client);
impl Probe {
    pub(crate) async fn new(handler: FrameHandler) -> Self {
        let b = mount_probe(Arc::new(Pushes::default()), ExecutionService::new(handler)).await;
        let c = b.client("probe").await;
        Self(b, c)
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
