//! Service options and proposal lifecycle on the app carrier.

use crate::voice::{send_retirements, ToolResult, Withdrawn, TOOL_WORK_BUDGET_MS};

use super::{
    ClientFrame, Failure, Instant, Peer, ServerFrame, Session, Speech, ToolCall, VoiceSocket,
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
                session.context(map).await?;
            }
            ClientFrame::Announcement(line) if features.announcements => {
                if !self.generating && !self.app.controls.held {
                    session.announce(line.text()).await?;
                    self.announcement_due = true;
                    self.heard_input = false;
                    self.last_input_at = None;
                }
            }
            ClientFrame::ToolResult(result) if features.tools => {
                self.result(session, result).await?
            }
            ClientFrame::EndTurn(id) if features.tools => {
                let turn = self.rounds.turn(&id)?;
                self.cancel(peer, session, turn).await?;
            }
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
        let announced = std::mem::take(&mut self.announcement_due);
        let continued = self.rounds.continued();
        self.rounds.begin(turn);
        self.unprompted = announced || (!self.heard_input && continued && self.unprompted);
        if self.app.controls.held || !(self.heard_input || announced || continued) {
            // A round crossed a gap or Hold, or opened without a request or continuation.
            self.retire(turn)?;
            session.cancel(turn).await?;
            if self.app.controls.held {
                self.app.controls.retired_turn = turn;
            }
        }
        if !continued || self.heard_input || announced {
            self.response_input_at = (!announced).then_some(self.last_input_at).flatten();
            self.response_input_closed = !self.app.controls.mic_is_open();
            self.input_lost &= self.response_input_at.is_none();
        }
        self.heard_input = false;
        self.last_input_at = None;
        if session.features().tools {
            peer.send(ServerFrame::BuildTurn {
                turn,
                input_at: self.response_input_at,
                input_closed: self.response_input_closed,
                continues: continued && !announced,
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
        peer.send(ServerFrame::ToolCall {
            response_id: &call.response_id,
            call_id: &call.call_id,
            name: &call.name,
            arguments: &call.arguments,
            remaining_ms: TOOL_WORK_BUDGET_MS,
            unprompted: self.unprompted,
            incomplete: self.input_lost,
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
            session.seal(turn);
            for result in self.rounds.done(turn, true) {
                session.result(result).await?;
            }
            self.generating = false;
            self.response_input_at = None;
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
                self.response_input_at = None;
            }
            let ids = self.rounds.retire_where(|other| other == turn);
            self.withdraw(peer, session, ids).await?;
            session.cancel(turn).await?;
            self.provider_cut(peer, session, turn).await?;
        }
        Ok(())
    }
}
