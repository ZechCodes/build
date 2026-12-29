//! Service v1 over the existing Build app carrier.

mod calls;
mod rounds;
#[cfg(test)]
mod tests;

use std::{
    collections::{BTreeMap, BTreeSet},
    time::Instant as WallInstant,
};

use futures_util::StreamExt;
use tokio::time::{sleep_until, timeout_at, Instant};
use tokio_tungstenite::tungstenite::Message;

use crate::api::v1::voice_services::ServiceState;

use super::{connect, Event, Session, SETUP_TIMEOUT};
use crate::voice::{
    at, page_clock, setup_failure, Abilities, Arrival, ClientFrame, Failure, Flow, Peer,
    ProviderError, Registry, ServerFrame, ToolCall, ToolDefinitions, ToolResult, VoiceSelection,
    VoiceSocket, BLOCK_SAMPLES,
};
use rounds::Rounds;

const MAX_CUTS_WAITING: usize = 24;
const MAX_RETIRED: usize = 8192;

pub(in crate::voice) async fn run<S: VoiceSocket, F: Fn() -> bool>(
    peer: &mut Peer<'_, S, F>,
    registry: &Registry,
    selection: &VoiceSelection,
    tools: ToolDefinitions,
) -> Result<(), Failure> {
    let started = WallInstant::now();
    let deadline = Instant::now() + SETUP_TIMEOUT;
    let debug_id = peer
        .debug
        .as_ref()
        .map(crate::voice::debug_log::DebugLog::id);
    let current = || (peer.is_live)() && selection.ensure_current().is_ok();
    let setup = async {
        let readiness = timeout_at(deadline, registry.probe_selected(selection, current))
            .await
            .map_err(|_| ProviderError::Unavailable)??;
        let offered = readiness.require_ready()?;
        connect(
            &selection.endpoint,
            current,
            deadline,
            offered,
            tools,
            debug_id,
        )
        .await
    };
    let result = tokio::select! {
        biased;
        _ = peer.socket.next() => return Err(Failure::Closed),
        result = setup => result,
    };
    peer.check()?;
    let mut session = match result {
        Ok(session) => {
            registry.record_start(selection, ServiceState::Ready, started);
            session
        }
        Err(error) => {
            let (state, failure) = setup_failure(error, true);
            registry.record_start(selection, state, started);
            return Err(failure);
        }
    };
    let ready = page_clock::now_ms();
    let features = session.features();
    if let Some(debug) = peer.debug() {
        debug.provider_ready(features.local_debug);
    }
    let result = async {
        let frame = if session.has_app_options() {
            ServerFrame::BuildReady {
                features: features.app_names(),
            }
        } else {
            ServerFrame::Ready
        };
        peer.send(frame).await?;
        let mut speech = Speech::new(ready);
        loop {
            peer.check()?;
            speech.step(peer, &mut session).await?;
        }
    }
    .await;
    session.close().await;
    result
}

#[derive(Default)]
struct RequestInput {
    received: bool,
    sound: bool,
    crossed_gate: bool,
    at: Option<u64>,
    loss: InputLoss,
}

#[derive(Clone, Copy, Default)]
struct InputLoss {
    current_gate: bool,
    earlier_gates: bool,
}

impl InputLoss {
    fn start_gate(&mut self) {
        self.earlier_gates |= std::mem::take(&mut self.current_gate);
    }

    fn any(self) -> bool {
        self.current_gate || self.earlier_gates
    }
}

impl RequestInput {
    fn start_gate(&mut self) {
        // Without an input identifier a reply after reopening may belong to
        // any earlier forwarded block that didn't start a reply yet.
        self.crossed_gate |= self.received;
        self.loss.start_gate();
    }

    fn delivered(&mut self, at: Option<u64>, pcm: &[u8]) {
        self.received = true;
        self.at = at;
        // One audible block suffices. The page also checks its local playback
        // when classifying captured sound. Neither side uses service speech events.
        if self.sound && !self.loss.earlier_gates {
            return;
        }
        let energy: i64 = pcm
            .as_chunks::<2>()
            .0
            .iter()
            .map(|sample| i64::from(i16::from_le_bytes(*sample)).pow(2))
            .sum();
        let threshold = (0.045 * 32768.0_f64).powi(2) * BLOCK_SAMPLES as f64;
        if energy as f64 > threshold {
            self.sound = true;
            // Sound in this gate starts a new request when older input was unanswered.
            self.loss.earlier_gates = false;
        }
    }
}

#[derive(Default)]
struct ResponseInput {
    at: Option<u64>,
    closed: bool,
    unprompted: bool,
    lost: bool,
    // One more receipt or gate can reveal a hole at an open input boundary.
    awaiting_input: bool,
}

struct Speech {
    app: Flow,
    cuts: BTreeMap<u64, Instant>,
    retired: BTreeSet<u64>,
    latest_turn: u64,
    next_input: u64,
    opened_at: Option<u64>,
    loss_reported: bool,
    input: RequestInput,
    response_input: ResponseInput,
    rounds: Rounds,
    context_sent: bool,
    generating: bool,
    announcement_due: bool,
    cancelled: BTreeSet<u64>,
    saw_gate: bool,
    waiting_for_input: Vec<ToolCall>,
}

impl Speech {
    fn new(ready: i64) -> Self {
        Self {
            app: Flow::new(ready, Abilities::default()),
            cuts: BTreeMap::new(),
            retired: BTreeSet::new(),
            latest_turn: 0,
            next_input: 0,
            opened_at: None,
            loss_reported: false,
            input: RequestInput::default(),
            response_input: ResponseInput::default(),
            rounds: Rounds::default(),
            context_sent: false,
            generating: false,
            announcement_due: false,
            cancelled: BTreeSet::new(),
            saw_gate: false,
            waiting_for_input: Vec::new(),
        }
    }

    async fn step<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
    ) -> Result<(), Failure> {
        tokio::select! {
            biased;
            () = sleep_until(self.app.heartbeat + self.app.lease()) => return Err(Failure::Closed),
            () = at(self.cuts.values().copied().min()) => return Err(Failure::SlowPeer),
            () = at(self.app.gives_up_at()) => return Err(Failure::SlowConnection),
            () = at(self.rounds.next_deadline()) => {
                let expired = self.rounds.expire(Instant::now());
                self.expire(peer, session, expired).await?;
            }
            incoming = peer.socket.next() => {
                let message = incoming.ok_or(Failure::Closed)?.map_err(|_| Failure::Closed)?;
                self.inbound(peer, session, message).await?;
            }
            () = at(self.app.controls.ping_at()) => self.app.ping(peer).await?,
            incoming = session.recv() => self.provider(peer, session, incoming.map_err(service_failure)?).await?,
            () = at(self.app.output.next_at()), if !self.app.controls.held => self.app.play(peer).await?,
        }
        Ok(())
    }

    async fn inbound<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
        message: Message,
    ) -> Result<(), Failure> {
        peer.check()?;
        match message {
            Message::Binary(bytes) => self.client(peer, session, &bytes).await,
            Message::Pong(data) if data.is_empty() && self.app.controls.ping_at().is_some() => {
                self.app.heartbeat = Instant::now();
                self.app.control_rate.spend(self.app.heartbeat)
            }
            Message::Ping(_) | Message::Pong(_) => self.app.control_rate.spend(Instant::now()),
            Message::Close(_) => Err(Failure::Closed),
            _ => Err(Failure::Protocol),
        }
    }

    async fn client<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
        bytes: &[u8],
    ) -> Result<(), Failure> {
        let frame = peer.wire.receive(bytes)?;
        if !matches!(frame, ClientFrame::Input { .. }) {
            self.app.control_rate.spend(Instant::now())?;
        }
        match frame {
            ClientFrame::Input { start, pcm, at } => {
                self.input(peer, session, start, at, &pcm).await?;
                self.release_calls(peer).await
            }
            ClientFrame::InputGate { open, at } => {
                self.gate(peer, session, open, at).await?;
                self.release_calls(peer).await
            }
            ClientFrame::Clock { id, at } => self.app.page_time(peer, id, at),
            ClientFrame::Hold {
                held,
                turn,
                samples,
                generation,
            } => {
                self.hold(peer, session, held, (turn, samples), generation)
                    .await
            }
            ClientFrame::Interrupt { turn, samples } => {
                peer.debug_cut("app");
                self.local_cut(session, turn, samples).await
            }
            ClientFrame::CutAck { turn, samples } => self.cut_ack(session, turn, samples).await,
            ClientFrame::Heartbeat => {
                self.app.heartbeat = Instant::now();
                peer.send(ServerFrame::Heartbeat).await
            }
            other => self.options(peer, session, other).await,
        }
    }

    async fn input<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
        start: u64,
        at: Option<u64>,
        pcm: &[u8],
    ) -> Result<(), Failure> {
        if !self.app.controls.mic_is_open() {
            return Err(Failure::Protocol);
        }
        let taken = self.app.uplink.accept(
            start,
            Arrival {
                at,
                now: Instant::now(),
                now_ms: page_clock::now_ms(),
            },
        )?;
        let skipped = start != self.next_input;
        self.next_input = start
            .checked_add(BLOCK_SAMPLES as u64)
            .ok_or(Failure::Protocol)?;
        let before_open = at
            .zip(self.opened_at)
            .is_some_and(|(end, open)| end <= open);
        let passes = taken.passes && !before_open;
        if skipped || taken.missed_ms != 0 || !passes {
            self.gap(peer, session, at).await?;
        }
        if passes {
            session.send_input(pcm).await?;
            self.loss_reported = false;
            if !self.app.controls.held {
                let already_heard = self.input.sound;
                self.input.delivered(at, pcm);
                if self.input.sound && !already_heard {
                    if let Some(debug) = peer.debug() {
                        debug.heard();
                    }
                }
            }
        }
        Ok(())
    }

    async fn gap<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
        at: Option<u64>,
    ) -> Result<(), Failure> {
        // Use the same boundary for proposal authority and log attribution.
        let affects_reply = self.response_input.awaiting_input;
        if let Some(debug) = peer.debug() {
            debug.input_loss(affects_reply);
        }
        if !self.app.controls.held {
            if affects_reply {
                self.response_input.lost = true;
            } else {
                self.input.loss.current_gate = true;
            }
        }
        if session.features().tools {
            peer.send(ServerFrame::BuildInputLoss { at }).await?;
        }
        if !self.loss_reported {
            session.gap().await?;
            self.loss_reported = true;
        }
        Ok(())
    }

    async fn gate<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
        open: bool,
        at: Option<u64>,
    ) -> Result<(), Failure> {
        let was_open = self.app.controls.mic_is_open();
        self.saw_gate = true;
        let now = Instant::now();
        let missing = self.app.uplink.gate(open, at, now)?;
        if was_open && missing != 0 {
            self.gap(peer, session, at).await?;
        }
        let before = self.app.controls.set_input_gate(open);
        if before != Some(open) {
            if let Some(debug) = peer.debug() {
                debug.gate(open);
            }
            session.gate(open).await?;
            self.loss_reported = false;
            self.opened_at = at.filter(|_| open);
        }
        if before.is_none() {
            self.app.heartbeat = now;
        }
        if open && !was_open {
            self.input.start_gate();
            self.app.ask_time(peer).await?;
        }
        Ok(())
    }

    async fn hold<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
        held: bool,
        (turn, samples): (u64, u64),
        generation: u64,
    ) -> Result<(), Failure> {
        self.app.controls.next_hold(generation)?;
        if self.app.controls.held == held || (!held && (turn, samples) != (0, 0)) {
            return Err(Failure::Protocol);
        }
        self.app.controls.held = held;
        if let Some(debug) = peer.debug() {
            debug.hold(held);
        }
        self.input = RequestInput::default();
        self.response_input = ResponseInput::default();
        self.announcement_due = false;
        session.hold(held).await?;
        if held {
            let retired = self.rounds.retire_where(|_| true);
            self.withdraw(peer, session, retired).await?;
            self.local_cut(session, turn, samples).await?;
            let newer: BTreeSet<_> = self.app.output.turns_after(turn).collect();
            for turn in newer {
                self.truncate_if_unretired(session, turn, 0).await?;
            }
            self.app.output.discard_through(self.latest_turn);
            self.app.output.page_is_empty();
            self.app.controls.retired_turn = self.latest_turn;
            self.retired.clear();
        } else {
            peer.send(ServerFrame::Resumed {
                generation,
                turn: self.app.controls.retired_turn,
            })
            .await?;
        }
        Ok(())
    }

    fn is_retired(&self, turn: u64) -> bool {
        turn <= self.app.controls.retired_turn || self.retired.contains(&turn)
    }

    fn retire(&mut self, turn: u64) -> Result<(), Failure> {
        if self.retired.len() >= MAX_RETIRED {
            return Err(Failure::SlowPeer);
        }
        self.retired.insert(turn);
        self.app.output.discard_turn(turn);
        Ok(())
    }

    fn render_prefix(&self, turn: u64, samples: u64) -> Result<u64, Failure> {
        if turn > self.app.output.sent_turn()
            || (turn == 0 && samples != 0)
            || self
                .app
                .output
                .sent_for_turn(turn)
                .is_some_and(|sent| samples > sent)
        {
            return Err(Failure::Protocol);
        }
        Ok(self.app.output.contiguous_prefix(turn, samples))
    }

    async fn cut_ack(
        &mut self,
        session: &mut Session,
        turn: u64,
        samples: u64,
    ) -> Result<(), Failure> {
        self.cuts.remove(&turn).ok_or(Failure::Protocol)?;
        let prefix = self.render_prefix(turn, samples)?;
        session
            .truncate(turn, prefix)
            .await
            .map_err(service_failure)
    }

    async fn local_cut(
        &mut self,
        session: &mut Session,
        turn: u64,
        samples: u64,
    ) -> Result<(), Failure> {
        let prefix = self.render_prefix(turn, samples)?;
        if self.cuts.contains_key(&turn) {
            // The app always answers the bridge's request even when it cut locally.
            return Ok(());
        }
        self.truncate_if_unretired(session, turn, prefix).await
    }

    async fn truncate_if_unretired(
        &mut self,
        session: &mut Session,
        turn: u64,
        prefix: u64,
    ) -> Result<(), Failure> {
        if !self.is_retired(turn) {
            self.retire(turn)?;
            session
                .truncate(turn, prefix)
                .await
                .map_err(service_failure)?;
        }
        Ok(())
    }

    async fn provider<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
        event: Event,
    ) -> Result<(), Failure> {
        peer.check()?;
        match event {
            Event::Created { turn } => self.created(peer, session, turn).await?,
            Event::Audio { turn, start, pcm } => self.enqueue(turn, start, &pcm),
            Event::Finished { turn, cancelled } => {
                self.generating = false;
                if cancelled {
                    if let Some(debug) = peer.debug() {
                        debug.boundary();
                    }
                }
                for result in self.rounds.done(turn, cancelled) {
                    if let Some(debug) = peer.debug() {
                        debug.result(&result);
                    }
                    session.result(result).await?;
                }
            }
            Event::Interrupt { turn } => self.provider_cut(peer, session, turn).await?,
            Event::Tool(call) => self.tool(peer, session, call).await?,
            Event::InvalidArguments { turn, call_id } => {
                self.rounds.open(turn, &call_id)?;
                self.result(session, ToolResult::invalid_arguments(call_id))
                    .await?;
            }
            Event::Withdrawal { turn, ids } => {
                let retired = self.rounds.withdraw(turn, &ids)?;
                self.withdraw(peer, session, retired).await?;
            }
            Event::Overflow { turn } => self.overflow(peer, session, turn).await?,
        }
        Ok(())
    }

    fn enqueue(&mut self, turn: u64, start: u64, pcm: &[u8]) {
        if !self.is_retired(turn) {
            self.app.output.enqueue(turn, start, pcm);
        }
    }

    async fn provider_cut<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
        turn: u64,
    ) -> Result<(), Failure> {
        if self.is_retired(turn) {
            return Ok(());
        }
        peer.debug_cut("provider");
        if turn > self.app.output.sent_turn() {
            return self.truncate_if_unretired(session, turn, 0).await;
        }
        if self.cuts.len() >= MAX_CUTS_WAITING {
            return Err(Failure::SlowPeer);
        }
        self.retire(turn)?;
        peer.send(ServerFrame::Cut { turn }).await?;
        self.cuts.insert(turn, Instant::now() + peer.patience);
        Ok(())
    }
}

fn service_failure(error: ProviderError) -> Failure {
    match error {
        ProviderError::Protocol => Failure::Protocol,
        other => other.into(),
    }
}
