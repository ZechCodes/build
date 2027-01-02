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
