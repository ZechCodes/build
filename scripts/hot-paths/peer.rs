pub struct Endpoint(BrowserPeer, Proven, RelaySession);
impl Endpoint {
    pub async fn open(id: &str, intake: std::sync::Arc<crate::carrier::FrameIntake>) -> Self {
        let (session, _demux) = browser_session(id, intake).await;
        let signaling = Clear::over(&session);
        let mut peer = clear_peer(&signaling).await;
        let proven = prove(
            &mut peer.app,
            &page(&session),
            &signaling.transcript(),
            ChannelRole::App,
        )
        .await;
        let mut endpoint = Self(peer, proven, session);
        assert_eq!(endpoint.ask("project.list", json!({})).await["ok"], true);
        endpoint
    }
    pub async fn ask(&mut self, method: &str, params: Value) -> Value {
        self.1.call(&mut self.0.app, method, params).await
    }
    pub async fn pair(&mut self, other: &mut Self, split: bool, page: Value) {
        let (t, u) = crate::probe::enqueue(split, page);
        let (big, small) = if split {
            tokio::join!(receive_one(&mut self.0.app), receive_one(&mut other.0.app))
        } else {
            (
                receive_one(&mut self.0.app).await,
                receive_one(&mut self.0.app).await,
            )
        };
        assert!(big.1 > small.1);
        crate::probe::finish(split, t, u, big.0, small.0).await;
    }
}
async fn receive_one(channel: &mut BrowserChannel) -> (std::time::Instant, usize) {
    let text = within_patience(channel.next_text()).await;
    (std::time::Instant::now(), text.len())
}

impl Endpoint {
    // Keep a board request and two range readers in flight on the same channel.
    // Replenish the completed lane only. Drain both readers at the end.
    pub async fn pressure(&mut self, bytes: usize, params: &Value) {
        let mut started = [std::time::Instant::now(); 3];
        let mut ids = [0; 3];
        let mut pending = 0;
        let mut next = vec![0, 1, 2];
        let mut boards = 0;
        loop {
            for i in next.drain(..) {
                let id = ids[i] + 3 + if ids[i] == 0 { i } else { 0 };
                ids[i] = id;
                let request = if i == 0 {
                    json!({"id": id, "method":"board.list","params":{}})
                } else {
                    json!({"id": id,"method":"fs.read","params":params})
                };
                started[i] = std::time::Instant::now();
                let text = self.1.codec.encode_text("data", request).unwrap();
                self.0.app.send_whole(&text).await;
                pending += 1;
            }
            if pending == 0 {
                break;
            }
            let text = within_patience(self.0.app.next_text()).await;
            let frame = self
                .1
                .codec
                .decode(serde_json::from_str(&text).unwrap())
                .unwrap();
            let Some(id) = frame.payload["id"].as_u64() else {
                continue;
            };
            if frame.payload.get("accepted").is_some() {
                continue;
            }
            let lane = id as usize % 3;
            let elapsed = started[lane].elapsed();
            assert_eq!(ids[lane], id as usize);
            assert_eq!(frame.payload["ok"], true);
            if lane != 0 {
                assert!(text.len() > bytes);
            } else {
                boards += 1;
            }
            println!(
                "HP pressure rtc {bytes} {} {} {}",
                lane == 0,
                elapsed.as_nanos(),
                text.len()
            );
            pending -= 1;
            if boards < 105 {
                next.push(lane);
            }
        }
    }
}
