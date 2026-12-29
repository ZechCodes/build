//! Service options and proposal lifecycle on the app carrier.

use crate::voice::{send_retirements, ToolResult, Withdrawn, TOOL_WORK_BUDGET_MS};

use super::{
    ClientFrame, Failure, Peer, RequestInput, ResponseInput, ServerFrame, Session, Speech,
    ToolCall, VoiceSocket,
};

impl Speech {
    pub(super) async fn options<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
        frame: ClientFrame,
    ) -> Result<(), Failure> {
        let features = session.features();
        match frame {
            ClientFrame::Notices => peer.takes_notices = session.has_app_options(),
            ClientFrame::StartingMap(map) if features.context => {
                if self.context_sent || self.saw_gate || self.announcement_due {
                    return Err(Failure::Protocol);
                }
                self.context_sent = true;
                peer.exclude_map(&map)?;
                session.context(map).await?;
            }
            ClientFrame::Announcement(line) if features.announcements => {
                if !self.generating && !self.app.controls.held {
                    if let Some(debug) = peer.debug() {
                        debug.exclude(&serde_json::Value::String(line.text().into()));
                    }
                    session.announce(line.text()).await?;
                    self.announcement_due = true;
                    self.input = RequestInput {
                        loss: self.input.loss,
                        ..Default::default()
                    };
                }
            }
            ClientFrame::ToolResult(result) if features.tools => {
                if let Some(debug) = peer.debug() {
                    debug.result(&result);
                }
                self.result(session, result).await?
            }
            ClientFrame::EndTurn(id) if features.tools => {
                let turn = self.rounds.turn(&id)?;
                self.cancel(peer, session, turn).await?;
            }
            debug @ (ClientFrame::DebugClient { .. }
            | ClientFrame::DebugPermission { .. }
            | ClientFrame::DebugEnd(_)) => peer.debug_frame(&debug)?,
            _ => {}
        }
        Ok(())
    }

    pub(super) async fn created<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
        turn: u64,
    ) -> Result<(), Failure> {
        // A proposal still waiting for input never transfers onto a newer turn.
        let waiting = std::mem::take(&mut self.waiting_for_input);
        for call in waiting {
            self.rounds.retire_round(call.turn);
            self.result(session, ToolResult::interrupted(call.call_id))
                .await?;
        }
        self.latest_turn = turn;
        self.generating = true;
        let input = std::mem::take(&mut self.input);
        let lost = input.loss.any();
        let announced = std::mem::take(&mut self.announcement_due) && !input.sound;
        let continued = self.rounds.continued() && !announced && !input.sound;
        self.rounds.begin(turn);
        // Later input loss belongs to the pending request, outside a
        // continuation or an announcement-only turn.
        if continued || announced {
            self.input.loss = input.loss;
        }
        if !continued {
            let closed = !self.app.controls.mic_is_open();
            self.response_input = ResponseInput {
                at: if announced { None } else { input.at },
                closed,
                unprompted: announced,
                lost: !announced && lost,
                awaiting_input: !closed && !announced && input.received,
            };
        }
        if let Some(debug) = peer.debug() {
            debug.begin(
                turn,
                !self.app.controls.held
                    && !self.response_input.unprompted
                    && !self.response_input.lost,
                continued,
            );
        }
        if self.app.controls.held || !(input.received || announced || continued || lost) {
            // A turn with no input, announcement or continuation cannot start work.
            self.retire(turn)?;
            session.cancel(turn).await?;
            if self.app.controls.held {
                self.app.controls.retired_turn = turn;
            }
        }
        if session.features().tools {
            peer.send(ServerFrame::BuildTurn {
                turn,
                input_at: self.response_input.at,
                input_closed: self.response_input.closed,
                continues: continued,
            })
            .await?;
        }
        Ok(())
    }

    pub(super) async fn tool<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
        call: ToolCall,
    ) -> Result<(), Failure> {
        self.rounds.open(call.turn, &call.call_id)?;
        if self.is_retired(call.turn) || self.app.controls.held {
            return self
                .result(session, ToolResult::interrupted(call.call_id))
                .await;
        }
        if self.app.uplink.has_clock() && self.app.controls.mic_is_open() {
            self.waiting_for_input.push(call);
            return Ok(());
        }
        self.show(peer, call).await
    }

    pub(super) async fn release_calls<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
    ) -> Result<(), Failure> {
        self.response_input.awaiting_input = false;
        for call in std::mem::take(&mut self.waiting_for_input) {
            self.show(peer, call).await?;
        }
        Ok(())
    }

    async fn show<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        call: ToolCall,
    ) -> Result<(), Failure> {
        if !self.rounds.show(&call.call_id) {
            return Ok(());
        }
        if let Some(debug) = peer.debug() {
            debug.call(
                &call,
                !self.response_input.unprompted && !self.response_input.lost,
            );
        }
        peer.send(ServerFrame::ToolCall {
            response_id: &call.response_id,
            call_id: &call.call_id,
            name: &call.name,
            arguments: &call.arguments,
            remaining_ms: TOOL_WORK_BUDGET_MS,
            unprompted: self.response_input.unprompted,
            incomplete: self.response_input.lost,
        })
        .await
    }

    pub(super) async fn withdraw<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
        retired: Withdrawn,
    ) -> Result<(), Failure> {
        self.waiting_for_input
            .retain(|call| !retired.unseen.contains(&call.call_id));
        send_retirements(peer, retired.shown, "cancelled").await?;
        for id in retired.unseen {
            self.result(session, ToolResult::interrupted(id)).await?;
        }
        Ok(())
    }

    pub(super) async fn result(
        &mut self,
        session: &mut Session,
        result: ToolResult,
    ) -> Result<(), Failure> {
        if let Some(result) = self.rounds.settle(result)? {
            session.result(result).await?;
        }
        Ok(())
    }

    pub(super) async fn expire<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
        ids: Withdrawn,
    ) -> Result<(), Failure> {
        send_retirements(peer, ids.shown.clone(), "expired").await?;
        for id in ids.shown {
            let mut result = ToolResult::interrupted(id);
            result.output = r#"{"status":"unknown"}"#.to_owned();
            self.result(session, result).await?;
        }
        self.withdraw(
            peer,
            session,
            Withdrawn {
                shown: Vec::new(),
                unseen: ids.unseen,
            },
        )
        .await?;
        Ok(())
    }

    pub(super) async fn overflow<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
        turn: u64,
    ) -> Result<(), Failure> {
        if self.rounds.overflow(turn)? {
            if let Some(debug) = peer.debug() {
                debug.boundary();
            }
            session.seal(turn);
            for result in self.rounds.done(turn, true) {
                session.result(result).await?;
            }
            self.generating = false;
            self.response_input = ResponseInput::default();
            let ids = self.rounds.retire_where(|other| other == turn);
            self.withdraw(peer, session, ids).await?;
            peer.notify(ServerFrame::ResultsTooLong).await?;
            self.provider_cut(peer, session, turn).await?;
        }
        Ok(())
    }

    async fn cancel<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        session: &mut Session,
        turn: u64,
    ) -> Result<(), Failure> {
        if self.cancelled.insert(turn) {
            if self.latest_turn == turn {
                self.response_input = ResponseInput::default();
            }
            let ids = self.rounds.retire_where(|other| other == turn);
            self.withdraw(peer, session, ids).await?;
            session.cancel(turn).await?;
            self.provider_cut(peer, session, turn).await?;
        }
        Ok(())
    }
}
