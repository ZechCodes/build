//! Pi admits a prompt separately from consuming it. One event reader stays
//! live while command replies are pending, including during Stop.

mod journal;
#[cfg(test)]
mod tests;

use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{mpsc, watch};

use crate::harness::dynamic_catalog::{short_id, DynamicModelId};
use crate::harness::{ActivityReport, AgentActivity, AgentStatus, Turn, COMPACT_COMMAND};
use crate::models::{AgentProvider, ModelChoice};

use super::dialogs;
use super::events::{assistant_outcome, AssistantOutcome, Observations, MODEL_UNAVAILABLE};
use super::identity;
use super::session::{QueuedTurn, Shared};
use super::wire::{RequestFailure, Requests};
use super::{Error, PiRpc};
use journal::{Operation, Receipt};

const STOP_IDLE_TIMEOUT: Duration = Duration::from_secs(2);
const STOP_IDLE_POLL: Duration = Duration::from_millis(25);

pub(super) async fn initialize(
    rpc: &mut PiRpc,
    shared: &Shared,
    choice: &ModelChoice,
) -> Result<ModelChoice, Error> {
    let session = SessionIdentity::from_rpc(rpc)?;
    let requests = rpc.requests();
    let selection = async {
        let confirmed = confirm_choice(&requests, &session, Some(choice)).await?;
        if let Ok(Ok(stats)) = tokio::time::timeout(
            Duration::from_secs(1),
            requests.request("get_session_stats", json!({})),
        )
        .await
        {
            Observations::default().session_stats(&stats, &shared.status);
        }
        Ok(confirmed)
    };
    tokio::pin!(selection);
    loop {
        tokio::select! {
            result = &mut selection => return result,
            event = rpc.next_event() => {
                observe_dialog(shared, &event?);
            }
        }
    }
}

pub(super) async fn run(
    rpc: PiRpc,
    shared: &Shared,
    mut inbox: mpsc::Receiver<QueuedTurn>,
    stop: watch::Receiver<u64>,
    closing: watch::Receiver<bool>,
) -> Result<(), Error> {
    let identity = match SessionIdentity::from_rpc(&rpc) {
        Ok(identity) => identity,
        Err(error) => {
            let _ = rpc.shutdown().await;
            return Err(error);
        }
    };
    let mut worker = Worker {
        requests: rpc.requests(),
        rpc,
        shared,
        observations: Observations::default(),
        identity,
    };
    let mut controls = Controls { stop, closing };
    let result = worker.drive(&mut inbox, &mut controls).await;
    inbox.close();
    while let Ok(queued) = inbox.try_recv() {
        uncertain(shared, queued.turn.operation_id.as_deref());
    }
    let shutdown = worker.rpc.shutdown().await;
    result.and(shutdown)
}

struct Worker<'a> {
    rpc: PiRpc,
    requests: Requests,
    shared: &'a Shared,
    observations: Observations,
    identity: SessionIdentity,
}

#[derive(Clone)]
struct SessionIdentity {
    id: String,
    file: PathBuf,
}

impl SessionIdentity {
    fn from_rpc(rpc: &PiRpc) -> Result<Self, Error> {
        let (id, file) = rpc.session_identity().ok_or(Error::SessionIdentity)?;
        Ok(Self {
            id: id.to_owned(),
            file: file.to_owned(),
        })
    }

    fn directory(&self) -> &Path {
        self.file
            .parent()
            .expect("private Pi session has a directory")
    }

    fn verify(&self, state: &Value) -> Result<(), Error> {
        identity::verify_native(state, &self.id, &self.file)
    }
}

struct Controls {
    stop: watch::Receiver<u64>,
    closing: watch::Receiver<bool>,
}

enum Step<T> {
    Reply(T),
    Stop,
    Close,
}

enum End {
    Outcome(AssistantOutcome),
    Refused(&'static str),
    Handled,
    Compacted,
    Unconfirmed,
    Stopped,
    Closing,
}

struct Input {
    turn: Turn,
    operation: Option<Operation>,
    dispatched: bool,
    seen: bool,
    native_started: bool,
    settled: Option<bool>,
    unrelated_settled: bool,
    outcome: Option<AssistantOutcome>,
}

impl Input {
    fn new(turn: Turn, operation: Option<Operation>) -> Self {
        Self {
            turn,
            operation,
            dispatched: false,
            seen: false,
            native_started: false,
            settled: None,
            unrelated_settled: false,
            outcome: None,
        }
    }

    fn saw_user_message(&self, event: &Value) -> bool {
        if self.seen || event["type"] != "message_end" || event["message"]["role"] != "user" {
            return false;
        }
        let content = &event["message"]["content"];
        if let Some(text) = content.as_str() {
            return text == self.turn.text;
        }
        content.as_array().is_some_and(|blocks| {
            blocks
                .iter()
                .filter(|block| block["type"] == "text")
                .filter_map(|block| block["text"].as_str())
                .flat_map(str::chars)
                .eq(self.turn.text.chars())
        })
    }

    fn observe_outcome(&mut self, event: &Value) {
        match event["type"].as_str() {
            Some("agent_start") => {
                self.native_started = true;
                self.settled = None;
                self.unrelated_settled = false;
                self.outcome = None;
            }
            Some("message_end") => {
                if let Some(outcome) =
                    assistant_outcome(&event["message"], time::OffsetDateTime::now_utc())
                {
                    self.outcome = Some(outcome);
                }
            }
            Some("agent_settled") if self.native_started || self.seen => {
                self.settled = event["aborted"].as_bool();
            }
            Some("agent_settled") => self.unrelated_settled = true,
            _ => {}
        }
    }

    fn compact_focus(&self) -> Option<&str> {
        let body = self.turn.text.trim();
        let focus = body.strip_prefix(COMPACT_COMMAND)?;
        (focus.is_empty() || focus.starts_with(char::is_whitespace)).then(|| focus.trim())
    }

    fn reserve(&mut self) -> Result<(), Error> {
        if let Some(operation) = &self.operation {
            operation.reserve()?;
        }
        self.dispatched = true;
        Ok(())
    }

    fn reject(&mut self) -> Result<(), Error> {
        if !self.seen {
            if let Some(operation) = &self.operation {
                operation.reject()?;
            }
            self.dispatched = false;
        }
        Ok(())
    }

    fn confirm(&mut self, shared: &Shared) -> Result<(), Error> {
        if !self.seen {
            if let Some(operation) = &self.operation {
                operation.mark_seen()?;
            }
            self.seen = true;
            self.settled = None;
            self.unrelated_settled = false;
            seen(shared, self.turn.operation_id.as_deref());
        }
        Ok(())
    }

    fn end_at_settlement(&mut self) -> Option<End> {
        let aborted = self.settled.take()?;
        Some(if !self.seen {
            End::Unconfirmed
        } else if aborted {
            End::Stopped
        } else {
            End::Outcome(self.outcome.take().unwrap_or(AssistantOutcome::Failed(
                "Pi finished the turn without a model response.",
            )))
        })
    }
}

impl Worker<'_> {
    async fn drive(
        &mut self,
        inbox: &mut mpsc::Receiver<QueuedTurn>,
        controls: &mut Controls,
    ) -> Result<(), Error> {
        loop {
            let queued = tokio::select! {
                biased;
                _ = controls.closing.changed() => return Ok(()),
                _ = controls.stop.changed() => continue,
                event = self.rpc.next_event() => {
                    self.observe(event?, None)?;
                    continue;
                }
                queued = inbox.recv() => queued,
            };
            let Some(queued) = queued else {
                return Ok(());
            };
            let generation = *controls.stop.borrow();
            if queued.stop_generation != generation {
                uncertain(self.shared, queued.turn.operation_id.as_deref());
                continue;
            }
            if self.run_input(queued.turn, controls).await? {
                return Ok(());
            }
        }
    }

    async fn run_input(&mut self, turn: Turn, controls: &mut Controls) -> Result<bool, Error> {
        let operation_id = turn.operation_id.as_deref();
        let operation =
            operation_id.map(|id| Operation::for_session(self.identity.directory(), id));
        match operation.as_ref().map(Operation::read).transpose() {
            Ok(Some(Some(Receipt::Seen))) => {
                seen(self.shared, operation_id);
                return Ok(false);
            }
            Ok(Some(Some(Receipt::Dispatched))) => {
                report_unconfirmed(self.shared, operation_id);
                return Ok(false);
            }
            Err(error) => {
                report_unconfirmed(self.shared, operation_id);
                return Err(error);
            }
            _ => {}
        }
        let mut input = Input::new(turn, operation);
        self.shared.active(true);
        let result = self.execute(&mut input, controls).await;
        self.observations
            .finish(|report| self.shared.observe(report));
        match result {
            Ok(end) => {
                let closing = matches!(end, End::Closing);
                finish(self.shared, input, end);
                Ok(closing)
            }
            Err(error) => {
                let end = if input.dispatched && !input.seen {
                    End::Unconfirmed
                } else {
                    let summary = match error {
                        Error::DeliveryJournal => {
                            "Pi delivery state could not be saved. Check the conversation before trying again."
                        }
                        Error::SessionIdentity => "Pi's exact private session could not be verified.",
                        _ => "The Pi RPC connection ended.",
                    };
                    End::Outcome(AssistantOutcome::Failed(summary))
                };
                finish(self.shared, input, end);
                Err(error)
            }
        }
    }

    async fn execute(&mut self, input: &mut Input, controls: &mut Controls) -> Result<End, Error> {
        if let Some(end) = self.prepare(input, controls).await? {
            return Ok(end);
        }
        input.reserve()?;
        if let Some(focus) = input.compact_focus().map(str::to_owned) {
            return self.compact(input, controls, focus).await;
        }
        self.prompt(input, controls).await
    }

    async fn prepare(
        &mut self,
        input: &Input,
        controls: &mut Controls,
    ) -> Result<Option<End>, Error> {
        if controls.stop.has_changed().unwrap_or(true) {
            return Ok(Some(End::Stopped));
        }
        let requests = self.requests.clone();
        let session = self.identity.clone();
        let desired = input
            .turn
            .choice
            .as_ref()
            .map(|frozen| &frozen.model_choice);
        let choice = confirm_choice(&requests, &session, desired);
        // A setter may already have reached Pi when Stop arrives. Drain
        // its reply before admitting a later model selection.
        let reply = self.reply(controls, choice, None, false).await?;
        match reply {
            Step::Reply(Ok(choice)) => *self.shared.model.lock().unwrap() = Some(choice),
            Step::Reply(Err(
                error
                @ (Error::Busy | Error::Rejected | Error::Selection | Error::ModelUnavailable),
            )) => {
                return Ok(Some(if controls.stop.has_changed().unwrap_or(true) {
                    End::Stopped
                } else {
                    End::Refused(model_error(error))
                }));
            }
            Step::Reply(Err(error)) => return Err(error),
            Step::Close => return Ok(Some(End::Closing)),
            Step::Stop => return Ok(Some(End::Stopped)),
        }
        Ok(controls
            .stop
            .has_changed()
            .unwrap_or(true)
            .then_some(End::Stopped))
    }

    async fn prompt(&mut self, input: &mut Input, controls: &mut Controls) -> Result<End, Error> {
        let requests = self.requests.clone();
        let fields = json!({"message": input.turn.text, "streamingBehavior": "followUp"});
        match self
            .reply(controls, requests.prompt(fields), Some(input), true)
            .await?
        {
            Step::Reply(Ok(receipt)) => match receipt["disposition"].as_str() {
                Some("handled") => {
                    input.confirm(self.shared)?;
                    Ok(End::Handled)
                }
                Some("started") => self.settle(input, controls, false).await,
                Some("queued") => self.settle(input, controls, true).await,
                _ => Err(Error::Protocol),
            },
            Step::Reply(Err(RequestFailure::Command { outcome })) => {
                input.reject()?;
                Ok(End::Outcome(outcome.unwrap_or(AssistantOutcome::Failed(
                    "Pi declined this prompt. Check the provider and try again.",
                ))))
            }
            Step::Reply(Err(RequestFailure::Carrier(Error::TimedOut))) if input.seen => {
                self.settle(input, controls, false).await
            }
            Step::Reply(Err(RequestFailure::Carrier(error))) => Err(error),
            Step::Stop => self.stop(input, controls).await,
            Step::Close => Ok(End::Closing),
        }
    }

    async fn settle(
        &mut self,
        input: &mut Input,
        controls: &mut Controls,
        queued: bool,
    ) -> Result<End, Error> {
        loop {
            let need_idle = match input.end_at_settlement() {
                Some(End::Unconfirmed) => true,
                Some(end) => return Ok(end),
                None => queued && std::mem::take(&mut input.unrelated_settled),
            };
            if need_idle {
                if let Some(end) = self.reconcile_unconfirmed(input, controls).await? {
                    return Ok(end);
                }
                continue;
            }
            tokio::select! {
                biased;
                _ = controls.closing.changed() => return Ok(End::Closing),
                _ = controls.stop.changed() => return self.stop(input, controls).await,
                event = self.rpc.next_event() => self.observe(event?, Some(input))?,
            }
        }
    }

    async fn reconcile_unconfirmed(
        &mut self,
        input: &mut Input,
        controls: &mut Controls,
    ) -> Result<Option<End>, Error> {
        let requests = self.requests.clone();
        let check = self.reply(controls, requests.check_idle(), Some(input), true);
        match check.await? {
            Step::Reply(Ok(())) if !input.seen => Ok(Some(End::Unconfirmed)),
            Step::Reply(Ok(()) | Err(Error::Busy)) => Ok(None),
            Step::Reply(Err(error)) => Err(error),
            Step::Stop => self.stop(input, controls).await.map(Some),
            Step::Close => Ok(Some(End::Closing)),
        }
    }

    async fn compact(
        &mut self,
        input: &mut Input,
        controls: &mut Controls,
        focus: String,
    ) -> Result<End, Error> {
        let requests = self.requests.clone();
        let fields = if focus.is_empty() {
            json!({})
        } else {
            json!({"customInstructions": focus})
        };
        let reply = self
            .reply(controls, requests.request("compact", fields), None, true)
            .await?;
        match reply {
            Step::Reply(Ok(_)) => {
                input.confirm(self.shared)?;
                Ok(End::Compacted)
            }
            Step::Reply(Err(Error::Rejected)) => {
                input.reject()?;
                Ok(End::Outcome(AssistantOutcome::Failed(
                    "Pi could not compact this conversation. Check the context and model, then try again.",
                )))
            }
            Step::Reply(Err(error)) => Err(error),
            Step::Stop => self.stop(input, controls).await,
            Step::Close => Ok(End::Closing),
        }
    }

    async fn stop(&mut self, input: &mut Input, controls: &mut Controls) -> Result<End, Error> {
        let requests = self.requests.clone();
        let stop = async {
            requests.request("clear_queue", json!({})).await?;
            requests.request("abort", json!({})).await?;
            wait_until_idle(&requests).await
        };
        match self.reply(controls, stop, Some(input), false).await? {
            Step::Reply(result) => result.map(|_| End::Stopped),
            Step::Close => Ok(End::Closing),
            Step::Stop => unreachable!("Stop is already being handled"),
        }
    }

    async fn reply<T>(
        &mut self,
        controls: &mut Controls,
        future: impl Future<Output = T>,
        mut input: Option<&mut Input>,
        interruptible: bool,
    ) -> Result<Step<T>, Error> {
        tokio::pin!(future);
        loop {
            tokio::select! {
                biased;
                _ = controls.closing.changed() => return Ok(Step::Close),
                _ = controls.stop.changed(), if interruptible => return Ok(Step::Stop),
                event = self.rpc.next_event() => self.observe(event?, input.as_deref_mut())?,
                answer = &mut future => return Ok(Step::Reply(answer)),
            }
        }
    }

    fn observe(&mut self, event: Value, input: Option<&mut Input>) -> Result<(), Error> {
        observe_dialog(self.shared, &event);
        self.observations
            .event(&event, &self.shared.status, |report| {
                self.shared.observe(report)
            });
        if let Some(input) = input {
            if input.saw_user_message(&event) {
                input.confirm(self.shared)?;
            }
            input.observe_outcome(&event);
        }
        Ok(())
    }
}

async fn wait_until_idle(requests: &Requests) -> Result<(), Error> {
    tokio::time::timeout(STOP_IDLE_TIMEOUT, async {
        loop {
            match requests.check_idle().await {
                Err(Error::Busy) => tokio::time::sleep(STOP_IDLE_POLL).await,
                result => return result,
            }
        }
    })
    .await
    .map_err(|_| Error::TimedOut)?
}

async fn confirm_choice(
    requests: &Requests,
    session: &SessionIdentity,
    choice: Option<&ModelChoice>,
) -> Result<ModelChoice, Error> {
    let state = requests.request("get_state", json!({})).await?;
    session.verify(&state)?;
    let observed = state_choice(state);
    let Some((choice, exact)) = choice.and_then(|choice| Some((choice, choice.model.as_deref()?)))
    else {
        return observed;
    };
    if observed
        .as_ref()
        .is_ok_and(|active| matches_choice(active, choice))
    {
        return observed;
    }
    requests
        .select_model(exact, choice.effort.as_deref())
        .await?;
    let state = requests.request("get_state", json!({})).await?;
    session.verify(&state)?;
    let active = state_choice(state)?;
    matches_choice(&active, choice)
        .then_some(active)
        .ok_or(Error::Selection)
}

fn state_choice(state: Value) -> Result<ModelChoice, Error> {
    let model = &state["model"];
    let provider = model["provider"].as_str().ok_or(Error::Selection)?;
    let id = model["id"].as_str().ok_or(Error::Selection)?;
    let exact = format!("{provider}/{id}");
    DynamicModelId::parse(&exact)
        .filter(|id| id.provider == provider)
        .ok_or(Error::Selection)?;
    let effort = state["thinkingLevel"]
        .as_str()
        .filter(|level| model["reasoning"] != false && short_id(level))
        .map(str::to_owned);
    Ok(ModelChoice {
        provider: AgentProvider::PiRpc,
        model: Some(exact),
        effort,
    })
}

fn matches_choice(active: &ModelChoice, requested: &ModelChoice) -> bool {
    active.provider == requested.provider
        && active.model == requested.model
        && requested
            .effort
            .as_ref()
            .is_none_or(|effort| active.effort.as_ref() == Some(effort))
}

fn observe_dialog(shared: &Shared, event: &Value) {
    if let Some(notice) = dialogs::notice(event) {
        shared.observe(ActivityReport::bounded_task_update(notice));
    }
}

const UNCONFIRMED: &str =
    "Pi did not confirm consumption of this message. Check the conversation before trying again.";

fn finish(shared: &Shared, input: Input, end: End) {
    let operation = input.turn.operation_id;
    let responded = matches!(end, End::Outcome(AssistantOutcome::Success));
    if responded {
        shared.record_model_outcome(false);
    }
    match end {
        End::Refused(summary) => {
            refused(shared, operation.as_deref(), summary);
            failed(shared, operation, summary);
        }
        End::Outcome(AssistantOutcome::Failed(summary)) => {
            failed(shared, operation, summary);
        }
        End::Outcome(AssistantOutcome::ModelRejected) => {
            shared.record_model_outcome(true);
            failed(shared, operation, MODEL_UNAVAILABLE);
        }
        End::Outcome(AssistantOutcome::Limited(limit)) => {
            shared
                .status
                .send_modify(|status| *status = status.limited(limit));
        }
        End::Unconfirmed => report_unconfirmed(shared, operation.as_deref()),
        End::Stopped | End::Closing if !input.seen => {
            uncertain(shared, operation.as_deref());
        }
        _ => {}
    }
    shared.status.send_modify(|status| {
        if responded {
            *status = status.successful_response().completed_turn();
        }
        status.ended_turn_count = status.ended_turn_count.saturating_add(1);
        status.observe_turn(AgentStatus::Waiting, false);
    });
}

fn failed(shared: &Shared, operation_id: Option<String>, summary: &str) {
    shared.observe(ActivityReport::own_work(AgentActivity::TurnFailed {
        summary: summary.into(),
        operation_id,
        episode_id: None,
    }));
}

fn report_unconfirmed(shared: &Shared, operation: Option<&str>) {
    uncertain(shared, operation);
    shared.observe(ActivityReport::bounded_task_update(UNCONFIRMED));
}

fn refused(shared: &Shared, operation: Option<&str>, reason: &'static str) {
    let Some(operation) = operation else { return };
    shared.receipts.send_if_modified(|receipts| {
        if receipts
            .refused_operations
            .iter()
            .any(|(id, _)| id == operation)
        {
            return false;
        }
        receipts.refused_operations.push((operation.into(), reason));
        true
    });
}

fn model_error(error: Error) -> &'static str {
    match error {
        Error::Busy => "Pi is busy. Wait for the current work or stop it before changing models.",
        Error::ModelUnavailable => super::MODEL_SELECTION_UNAVAILABLE,
        Error::Selection | Error::Rejected => {
            "Pi could not confirm this model and thinking level. Check your provider login or choose another model."
        }
        _ => "Pi could not read the active model. Check the conversation before retrying.",
    }
}

fn seen(shared: &Shared, operation: Option<&str>) {
    let Some(operation) = operation else { return };
    shared.receipts.send_if_modified(|receipts| {
        if receipts
            .seen_operation_ids
            .iter()
            .any(|seen| seen == operation)
        {
            return false;
        }
        receipts
            .uncertain_operation_ids
            .retain(|id| id != operation);
        receipts.seen_operation_ids.push(operation.to_owned());
        true
    });
}

fn uncertain(shared: &Shared, operation: Option<&str>) {
    let Some(operation) = operation else { return };
    shared.receipts.send_if_modified(|receipts| {
        if receipts.seen_operation_ids.iter().any(|id| id == operation)
            || receipts
                .uncertain_operation_ids
                .iter()
                .any(|id| id == operation)
        {
            return false;
        }
        receipts.uncertain_operation_ids.push(operation.to_owned());
        true
    });
}
