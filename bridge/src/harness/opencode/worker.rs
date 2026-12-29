//! One coordinator admits inputs at native idle boundaries and settles them
//! from the persisted session log. SSE supplies live display hints.

use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::{mpsc, watch};

use crate::harness::dynamic_catalog::SelectionError;
use crate::harness::surfaces::SurfaceAgent;
use crate::harness::{ActivityReport, AgentActivity, Turn};

use super::chat::{prompt_id, Model};
use super::events::{Event, Events};
use super::observations::{self, Observations};
use super::session::{Command, Shared};
use super::{Error, OpenCode};

const RECONCILE_INTERVAL: Duration = Duration::from_secs(2);
const INPUT_DEADLINE: Duration = Duration::from_secs(20);
const FAILURE_BUDGET: u32 = 4;

pub(super) async fn validate_model(server: &OpenCode, model: &Model) -> Result<(), Error> {
    let id = model.exact_id();
    server
        .discover_catalog()
        .await?
        .validate_selection(&id, model.variant.as_deref())
        .map(|_| ())
        .map_err(|error| match error {
            SelectionError::SignedOut => Error::Auth,
            SelectionError::InvalidEffort => Error::Variant,
            _ => Error::ModelUnavailable,
        })
}

struct Input {
    id: String,
    turn: Turn,
    started: Instant,
    seen: bool,
    retried: bool,
    accepted: bool,
    submitted: bool,
    delivery_hint: bool,
    view: Observations,
}

impl Input {
    fn new(session: &str, turn: Turn) -> Self {
        let id = match turn.operation_id.as_deref() {
            Some(operation) => prompt_id(session, operation),
            None => format!("msg_build_{}", uuid::Uuid::new_v4().simple()),
        };
        Self {
            id,
            turn,
            started: Instant::now(),
            seen: false,
            retried: false,
            accepted: false,
            submitted: false,
            delivery_hint: false,
            view: Observations::default(),
        }
    }

    fn is_compaction(&self) -> bool {
        self.turn.text.split_whitespace().next() == Some(crate::harness::COMPACT_COMMAND)
    }

    fn matches(&self, message: &Value) -> bool {
        if self.is_compaction() {
            return message["id"] == self.id && message["type"] == "compaction";
        }
        message["id"] == self.id
            && message["type"] == "user"
            && message["metadata"]["buildOperation"].as_str() == self.turn.operation_id.as_deref()
    }

    fn mark_seen(&mut self, shared: &Shared) {
        if self.seen {
            return;
        }
        self.seen = true;
        if !self.is_compaction() {
            self.publish_receipt(shared);
        }
    }

    fn publish_receipt(&self, shared: &Shared) {
        if let Some(operation) = &self.turn.operation_id {
            shared.receipts.send_modify(|receipts| {
                receipts
                    .uncertain_operation_ids
                    .retain(|id| id != operation);
                if !receipts.seen_operation_ids.contains(operation) {
                    receipts.seen_operation_ids.push(operation.clone());
                }
            });
        }
    }

    fn fail(self, shared: &Shared, summary: &str) {
        if self.submitted && !self.seen {
            uncertain(shared, self.turn.operation_id.as_deref());
            shared.observe(ActivityReport::bounded_task_update(summary));
            return;
        }
        shared.observe(ActivityReport::own_work(AgentActivity::TurnFailed {
            summary: summary.into(),
            operation_id: self.turn.operation_id,
            episode_id: None,
        }));
    }
}

fn uncertain(shared: &Shared, operation: Option<&str>) {
    if let Some(operation) = operation {
        shared.receipts.send_modify(|receipts| {
            if !receipts
                .seen_operation_ids
                .iter()
                .any(|seen| seen == operation)
                && !receipts
                    .uncertain_operation_ids
                    .iter()
                    .any(|id| id == operation)
            {
                receipts.uncertain_operation_ids.push(operation.into());
            }
        });
    }
}

struct Worker<'a> {
    server: OpenCode,
    id: String,
    shared: &'a Shared,
    input: Option<Input>,
    events: Option<Events>,
    permissions: Option<watch::Receiver<Option<Error>>>,
    reconnects: u32,
    read_failures: u32,
    model_confirmed: bool,
}

pub(super) async fn run(
    server: OpenCode,
    id: String,
    events: Events,
    shared: &Shared,
    mut inbox: mpsc::Receiver<Command>,
    mut stop: watch::Receiver<u64>,
    mut closing: watch::Receiver<bool>,
) -> Result<(), Error> {
    let mut worker = Worker {
        server,
        id,
        shared,
        input: None,
        events: Some(events),
        permissions: None,
        reconnects: 0,
        read_failures: 0,
        model_confirmed: true,
    };
    let result = worker.drive(&mut inbox, &mut stop, &mut closing).await;
    if let Some(mut input) = worker.input.take() {
        input.view.finish(shared);
        uncertain(shared, input.turn.operation_id.as_deref());
    }
    drain(&mut inbox, shared);
    let shutdown = worker.server.shutdown().await;
    result.and(shutdown)
}

fn drain(inbox: &mut mpsc::Receiver<Command>, shared: &Shared) {
    while let Ok(Command::Turn(turn)) = inbox.try_recv() {
        uncertain(shared, turn.operation_id.as_deref());
    }
}

impl Worker<'_> {
    async fn drive(
        &mut self,
        inbox: &mut mpsc::Receiver<Command>,
        stop: &mut watch::Receiver<u64>,
        closing: &mut watch::Receiver<bool>,
    ) -> Result<(), Error> {
        let mut tick = tokio::time::interval(RECONCILE_INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                biased;
                _ = closing.changed() => return Ok(()),
                _ = stop.changed() => {
                    drain(inbox, self.shared);
                    self.stop_input(None).await?;
                }
                error = permission_failure(&mut self.permissions) => {
                    self.stop_input(Some(error)).await?;
                }
                command = inbox.recv(), if self.input.is_none() && self.events.is_some() => {
                    let Some(Command::Turn(turn)) = command else { return Ok(()) };
                    self.begin(turn).await;
                }
                _ = tick.tick() => self.reconcile().await?,
                event = next_event(&mut self.events) => self.on_event(event).await?,
            }
        }
    }

    async fn begin(&mut self, turn: Turn) {
        self.shared.active(true);
        let mut input = Input::new(&self.id, turn);
        match self.submit(&mut input).await {
            Ok(true) => self.input = Some(input),
            Ok(false) => self.finished(false),
            Err(error) => {
                input.fail(self.shared, &error.to_string());
                self.finished(false);
            }
        }
    }

    async fn submit(&mut self, input: &mut Input) -> Result<bool, Error> {
        if let Some(existing) = self.server.client.message(&self.id, &input.id).await? {
            if !input.matches(&existing) {
                return Err(Error::Request);
            }
            input.mark_seen(self.shared);
            // The old process already consumed the prompt. A replay must
            // never make the provider execute or emit the same tool twice.
            self.report_recovered_outcome(input).await?;
            return Ok(false);
        }
        let model = match input.turn.choice.as_ref() {
            Some(frozen) => Model::from_choice(&frozen.model_choice)?,
            None => self.shared.model.lock().unwrap().clone(),
        };
        self.apply_model(model).await?;
        self.permissions = Some(self.server.monitor_permissions(&self.id)?);
        let client = &self.server.client;
        if client.input_in_inbox(&self.id, &input.id).await? {
            input.submitted = true;
            input.accepted = true;
            if !client.active(&self.id).await? {
                // This is an already persisted entry from a previous
                // process. Start that entry without posting a new prompt.
                client.wake_input(&self.id, &input.id).await?;
            }
            return Ok(true);
        }
        input.submitted = true;
        let admitted = send_input(&self.server, &self.id, input).await;
        match admitted {
            Ok(()) => {
                input.accepted = true;
                Ok(true)
            }
            // A lost response is ambiguous. Reconcile the exact message
            // rather than assuming it was refused or allocating another ID.
            Err(Error::Request | Error::TimedOut) => Ok(true),
            Err(error) => {
                input.submitted = false;
                Err(error)
            }
        }
    }

    async fn apply_model(&mut self, model: Model) -> Result<(), Error> {
        if self.model_confirmed && *self.shared.model.lock().unwrap() == model {
            return Ok(());
        }
        if self.server.client.active(&self.id).await? {
            return Err(Error::SessionBusy);
        }
        validate_model(&self.server, &model).await?;
        self.model_confirmed = false;
        self.server.client.set_model(&self.id, &model).await?;
        *self.shared.model.lock().unwrap() = model;
        self.model_confirmed = true;
        Ok(())
    }

    async fn report_recovered_outcome(&self, input: &Input) -> Result<(), Error> {
        let messages = self
            .server
            .client
            .messages_through(&self.id, &input.id)
            .await?;
        let outcome = turn_tail(&messages, &input.id)
            .and_then(|(message, tail)| idle_marker(tail).map(|end| (message, end)));
        if let Some((message, end)) = outcome {
            if self.report_outcome(input, message, end) && input.is_compaction() {
                input.publish_receipt(self.shared);
            }
        } else if !self.server.client.active(&self.id).await? {
            self.shared.observe(ActivityReport::bounded_task_update(
                "OpenCode consumed this message before restart. Send a follow-up to continue its session.",
            ));
        }
        Ok(())
    }

    async fn reconcile(&mut self) -> Result<(), Error> {
        self.server.check_running()?;
        if self.events.is_none() {
            match Events::subscribe(&self.server.client).await {
                Ok(stream) => {
                    self.events = Some(stream);
                    self.reconnects = 0;
                }
                Err(_) => {
                    self.reconnects += 1;
                    if self.reconnects >= FAILURE_BUDGET {
                        return Err(Error::Stream);
                    }
                }
            }
        }
        let reading = self.reconcile_input().await;
        match reading {
            Ok(()) => self.read_failures = 0,
            Err(error) => {
                self.read_failures += 1;
                if self.read_failures >= FAILURE_BUDGET {
                    return Err(error);
                }
            }
        }
        if let Some(error) = self.observe_children().await? {
            self.stop_input(Some(error)).await?;
        }
        Ok(())
    }

    async fn reconcile_input(&mut self) -> Result<(), Error> {
        let Some(input) = self.input.as_mut() else {
            return Ok(());
        };
        let client = &self.server.client;
        if !input.seen {
            if let Some(message) = client.message(&self.id, &input.id).await? {
                if !input.matches(&message) {
                    return Err(Error::Request);
                }
                input.mark_seen(self.shared);
            } else if input.started.elapsed() >= INPUT_DEADLINE {
                return self.stop_input(Some(Error::InputUnconfirmed)).await;
            } else if !input.accepted && !input.retried {
                if client.input_in_inbox(&self.id, &input.id).await? {
                    input.accepted = true;
                } else if !client.active(&self.id).await? {
                    // Only a possibly lost POST can be retried. An inbox
                    // acknowledgment provides no consumption receipt.
                    input.retried = true;
                    send_input(&self.server, &self.id, input).await?;
                    input.accepted = true;
                }
                return Ok(());
            } else {
                return Ok(());
            }
        }
        if client.active(&self.id).await? {
            return Ok(());
        }
        let messages = client.messages_through(&self.id, &input.id).await?;
        let Some((message, tail)) = turn_tail(&messages, &input.id) else {
            return Ok(());
        };
        let Some((index, end)) = tail
            .iter()
            .enumerate()
            .rev()
            .find(|(_, row)| row["type"] == "idle")
        else {
            return Ok(());
        };
        let cache = client
            .session(&self.id)
            .await?
            .ok_or(Error::Session)?
            .tokens
            .cache
            .read;
        let mut input = self.input.take().expect("reconciled input");
        let succeeded = self.report_outcome(&input, message, end);
        if !input.is_compaction() || succeeded {
            // Keep the old context through a refused manual compaction.
            input
                .view
                .messages(self.shared, &messages[index..=tail.len()], cache);
        }
        input.view.finish(self.shared);
        if succeeded && input.is_compaction() {
            input.publish_receipt(self.shared);
        }
        if succeeded && !input.is_compaction() {
            if let Ok(changed) = client.changed_files(&self.id, &input.id).await {
                if changed > 0 {
                    self.shared
                        .observe(ActivityReport::bounded_task_update(&format!(
                        "OpenCode reported changes to {changed} files. Open Changes to review them."
                    )));
                }
            }
        }
        self.finished(succeeded);
        Ok(())
    }

    async fn on_event(&mut self, event: Result<Event, Error>) -> Result<(), Error> {
        let event = match event {
            Ok(event) => event,
            Err(_) => {
                self.events = None;
                if let Some(input) = self.input.as_mut() {
                    input.view.disconnected();
                }
                return Ok(());
            }
        };
        if event.data["sessionID"].as_str() != Some(&self.id) {
            return Ok(());
        }
        let Some(input) = self.input.as_mut() else {
            return Ok(());
        };
        if event.kind == "session.retry.scheduled" && input.seen {
            let now = time::OffsetDateTime::now_utc();
            if let Some(limit) = observations::limit(&event.data["error"], now) {
                let long_wait = limit
                    .resets_at
                    .is_some_and(|reset| reset - now > time::Duration::minutes(1));
                let exhausted = event.data["attempt"]
                    .as_u64()
                    .is_some_and(|attempt| attempt >= 3);
                if long_wait || exhausted {
                    self.stop_input(None).await?;
                    self.shared
                        .status
                        .send_modify(|status| *status = status.limited(limit));
                    return Ok(());
                }
            }
        }
        *self.shared.last_work.lock().unwrap() = Instant::now();
        let delivery_hint =
            event.kind == "session.inbox.delivered" && event.data["inboxID"] == input.id;
        input.delivery_hint |= delivery_hint;
        let relevant = if event.kind == "session.compaction.started" && input.is_compaction() {
            event.data["inputID"] == input.id
        } else {
            input.seen || input.delivery_hint
        };
        if relevant {
            input.view.event(self.shared, &event);
        }
        // An execution outcome is a wake-up. Only a durable idle marker
        // belonging to this input settles it after gaps or queued work.
        let reconcile = delivery_hint
            || event.kind.starts_with("session.execution.")
            || event.kind == "session.idle";
        if reconcile && self.reconcile_input().await.is_err() {
            // The periodic reconciliation applies the bounded failure
            // budget; a concurrent terminal write can be transient.
            self.read_failures = self.read_failures.saturating_add(1);
        }
        Ok(())
    }

    async fn stop_input(&mut self, error: Option<Error>) -> Result<(), Error> {
        self.permissions = None;
        let Some(mut input) = self.input.take() else {
            if let Some(error) = error {
                self.shared
                    .observe(ActivityReport::bounded_task_update(&error.to_string()));
                self.server.interrupt(&self.id).await?;
            }
            return Ok(());
        };
        let result = self.server.interrupt(&self.id).await;
        let client = &self.server.client;
        let cancelled = if input.seen {
            Ok(())
        } else {
            let cancelled = client.cancel_input(&self.id, &input.id).await;
            if client
                .message(&self.id, &input.id)
                .await
                .ok()
                .flatten()
                .is_some_and(|message| input.matches(&message))
            {
                input.mark_seen(self.shared);
            }
            cancelled
        };
        input.view.finish(self.shared);
        if let Some(error) = error {
            input.fail(self.shared, &error.to_string());
        } else {
            uncertain(self.shared, input.turn.operation_id.as_deref());
        }
        self.finished(false);
        result.and(cancelled)
    }

    fn finished(&self, succeeded: bool) {
        self.shared.status.send_modify(|status| {
            if succeeded {
                *status = status.successful_response().completed_turn();
            }
            status.ended_turn_count = status.ended_turn_count.saturating_add(1);
            status.observe_turn(crate::harness::AgentStatus::Waiting, false);
        });
    }

    fn report_outcome(&self, input: &Input, message: &Value, end: &Value) -> bool {
        if input.is_compaction() {
            let completed = message["status"] == "completed" && message["error"].is_null();
            if !completed {
                self.report_failure(input, &message["error"]);
            }
            return completed;
        }
        match end["outcome"].as_str() {
            Some("succeeded") => true,
            Some("interrupted") => false,
            _ => {
                self.report_failure(input, &end["error"]);
                false
            }
        }
    }

    fn report_failure(&self, input: &Input, error: &Value) {
        if let Some(limit) = observations::limit(error, time::OffsetDateTime::now_utc()) {
            self.shared
                .status
                .send_modify(|status| *status = status.limited(limit));
        } else {
            let cause = observations::failure(error);
            let summary = if input.is_compaction() {
                format!("OpenCode compaction failed. {cause}")
            } else {
                cause.into()
            };
            self.shared
                .observe(ActivityReport::own_work(AgentActivity::TurnFailed {
                    summary,
                    operation_id: input.turn.operation_id.clone(),
                    episode_id: None,
                }));
        }
    }

    async fn observe_children(&mut self) -> Result<Option<Error>, Error> {
        let client = &self.server.client;
        let children = match client.children(&self.id).await {
            Ok(children) => children,
            Err(_) => return Ok(None),
        };
        let mut surfaces = Vec::new();
        for child in children {
            let active = client.active(&child.id).await?;
            if active {
                // A verified child can use ordinary native permissions,
                // but never receives the parent's Build MCP grant.
                if let Err(error) = client.reconcile_permissions(&child.id).await {
                    client.post_owned(&child.id, "interrupt").await?;
                    return Ok(Some(error));
                }
            }
            surfaces.push(SurfaceAgent {
                id: child.id,
                label: "OpenCode sub-agent".into(),
                model: child.model.as_ref().map(Model::exact_id),
                reasoning_effort: child.model.and_then(|model| model.variant),
                state: Some(
                    match (active, child.outcome.as_deref()) {
                        (true, _) => "running",
                        (false, Some("failed" | "interrupted")) => "failed",
                        (false, Some("succeeded")) => "completed",
                        _ => "waiting",
                    }
                    .into(),
                ),
                ..SurfaceAgent::default()
            });
        }
        let mut held = self.shared.surfaces.lock().unwrap();
        if held.subagents != surfaces {
            held.subagents = surfaces;
            self.shared.surface_revision.bump();
        }
        Ok(None)
    }
}

async fn send_input(server: &OpenCode, session: &str, input: &Input) -> Result<(), Error> {
    let text = (!input.is_compaction()).then_some(input.turn.text.as_str());
    server
        .client
        .start_input(session, &input.id, text, input.turn.operation_id.as_deref())
        .await
}

fn turn_tail<'a>(messages: &'a [Value], id: &str) -> Option<(&'a Value, &'a [Value])> {
    let position = messages.iter().position(|row| row["id"] == id)?;
    Some((&messages[position], &messages[..position]))
}

fn idle_marker(tail: &[Value]) -> Option<&Value> {
    tail.iter().rev().find(|row| row["type"] == "idle")
}

async fn permission_failure(watch: &mut Option<watch::Receiver<Option<Error>>>) -> Error {
    let Some(watch) = watch.as_mut() else {
        return std::future::pending().await;
    };
    loop {
        if let Some(error) = *watch.borrow_and_update() {
            return error;
        }
        if watch.changed().await.is_err() {
            return Error::Request;
        }
    }
}

async fn next_event(events: &mut Option<Events>) -> Result<Event, Error> {
    match events {
        Some(events) => events.next().await,
        None => std::future::pending().await,
    }
}

#[cfg(test)]
mod tests;
