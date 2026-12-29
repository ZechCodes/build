//! One coordinator admits inputs at native idle boundaries and settles them
//! from the persisted session log. SSE supplies live display hints.

use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::{mpsc, watch};

use crate::harness::dynamic_catalog::SelectionError;
use crate::harness::{ActivityReport, AgentActivity, Turn};

use super::chat::{prompt_id, Model};
use super::children::ChildSessions;
use super::events::{Event, Events};
use super::observations::{self, Observations};
use super::session::{QueuedTurn, Shared};
use super::{Error, OpenCode};

const RECONCILE_INTERVAL: Duration = Duration::from_secs(2);
const INPUT_DEADLINE: Duration = Duration::from_secs(20);
const INACTIVE_HISTORY_GRACE: Duration = Duration::from_secs(8);
const CHILD_READ_TIMEOUT: Duration = Duration::from_secs(5);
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
    inactive_since: Option<Instant>,
    stop_generation: u64,
    recovered: bool,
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
            inactive_since: None,
            stop_generation: 0,
            recovered: false,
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
    children: ChildSessions,
    child_read_error: Option<Error>,
}

pub(super) async fn run(
    server: OpenCode,
    id: String,
    events: Events,
    shared: &Shared,
    mut inbox: mpsc::Receiver<QueuedTurn>,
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
        children: ChildSessions::default(),
        child_read_error: None,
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

fn drain(inbox: &mut mpsc::Receiver<QueuedTurn>, shared: &Shared) {
    while let Ok(queued) = inbox.try_recv() {
        uncertain(shared, queued.turn.operation_id.as_deref());
    }
}

impl Worker<'_> {
    async fn drive(
        &mut self,
        inbox: &mut mpsc::Receiver<QueuedTurn>,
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
                    let generation = *stop.borrow_and_update();
                    self.stop_tree(generation).await?;
                }
                error = permission_failure(&mut self.permissions) => {
                    self.stop_input(Some(error)).await?;
                }
                command = inbox.recv(), if self.input.is_none() && self.events.is_some() => {
                    let Some(queued) = command else { return Ok(()) };
                    let generation = *stop.borrow();
                    if queued.stop_generation == generation {
                        self.begin(queued.turn, generation).await;
                    } else {
                        uncertain(self.shared, queued.turn.operation_id.as_deref());
                    }
                }
                _ = tick.tick() => self.reconcile().await?,
                event = next_event(&mut self.events) => self.on_event(event).await?,
            }
        }
    }

    async fn begin(&mut self, turn: Turn, stop_generation: u64) {
        if turn.operation_id.as_ref().is_some_and(|operation| {
            self.shared
                .receipts
                .borrow()
                .seen_operation_ids
                .contains(operation)
        }) {
            return;
        }
        self.shared.active(true);
        let mut input = Input::new(&self.id, turn);
        input.stop_generation = stop_generation;
        match self.submit(&mut input).await {
            Ok(()) => self.input = Some(input),
            Err(error) => {
                input.fail(self.shared, &error.to_string());
                self.finished(false);
            }
        }
    }

    async fn submit(&mut self, input: &mut Input) -> Result<(), Error> {
        if let Some(existing) = self.server.client.message(&self.id, &input.id).await? {
            if !input.matches(&existing) {
                return Err(Error::Request);
            }
            // Reconcile an already consumed operation without submitting it
            // or replaying its model output and tools.
            input.recovered = true;
            input.mark_seen(self.shared);
            return Ok(());
        }
        if let Some(frozen) = input.turn.choice.as_ref() {
            let model = match Model::from_choice(&frozen.model_choice)? {
                Some(model) => model,
                None => self.server.client.default_model().await?,
            };
            self.apply_model(model).await?;
        } else if !self.model_confirmed {
            let model = self
                .shared
                .model
                .lock()
                .unwrap()
                .clone()
                .ok_or(Error::ModelRequired)?;
            self.apply_model(model).await?;
        }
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
            return Ok(());
        }
        input.submitted = true;
        let admitted = send_input(&self.server, &self.id, input).await;
        match admitted {
            Ok(()) => {
                input.accepted = true;
                Ok(())
            }
            // A lost response is ambiguous. Reconcile the exact message
            // rather than assuming it was refused or allocating another ID.
            Err(Error::Request | Error::TimedOut) => Ok(()),
            Err(error) => {
                input.submitted = false;
                Err(error)
            }
        }
    }

    async fn apply_model(&mut self, model: Model) -> Result<(), Error> {
        if self.model_confirmed && self.shared.model.lock().unwrap().as_ref() == Some(&model) {
            return Ok(());
        }
        if self.server.client.active(&self.id).await? {
            return Err(Error::SessionBusy);
        }
        validate_model(&self.server, &model).await?;
        self.model_confirmed = false;
        self.server.client.set_model(&self.id, &model).await?;
        *self.shared.model.lock().unwrap() = Some(model);
        self.model_confirmed = true;
        Ok(())
    }

    async fn reconcile(&mut self) -> Result<(), Error> {
        self.server.check_running()?;
        let mut reconnected = false;
        if self.events.is_none() {
            match Events::subscribe(&self.server.client).await {
                Ok(stream) => {
                    self.events = Some(stream);
                    self.reconnects = 0;
                    reconnected = true;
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
        self.refresh_children(reconnected).await;
        if let Some(error) = self.check_child_permissions().await? {
            self.stop_input(Some(error)).await?;
        }
        Ok(())
    }

    async fn reconcile_input(&mut self) -> Result<(), Error> {
        self.reconcile_input_at(Instant::now).await
    }

    async fn reconcile_input_at(&mut self, now: impl Fn() -> Instant) -> Result<(), Error> {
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
            } else if now().saturating_duration_since(input.started) >= INPUT_DEADLINE {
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
        self.reconcile_seen_input(now).await
    }

    async fn reconcile_seen_input(&mut self, now: impl Fn() -> Instant) -> Result<(), Error> {
        let input = self.input.as_mut().expect("seen input");
        let client = &self.server.client;
        if client.active(&self.id).await? {
            input.inactive_since = None;
            return Ok(());
        }
        let inactive_since = *input.inactive_since.get_or_insert_with(&now);
        let messages = client.messages_through(&self.id, &input.id).await?;
        if let Some(settlement) = settlement_for(input, &messages) {
            self.finish_observed_input(settlement).await;
        } else if now().saturating_duration_since(inactive_since) >= INACTIVE_HISTORY_GRACE {
            let mut input = self.input.take().expect("inactive input");
            input.view.finish(self.shared);
            self.shared.observe(ActivityReport::bounded_task_update(
                "OpenCode consumed this message. Its final outcome is unresolved. Check the conversation before retrying.",
            ));
            self.finished(false);
        }
        Ok(())
    }

    async fn finish_observed_input(&mut self, settlement: Settlement<'_>) {
        let mut input = self.input.take().expect("reconciled input");
        let succeeded = self.report_outcome(&input, settlement.message, settlement.idle);
        if input.is_compaction() {
            if succeeded {
                input.view.confirm_compaction(self.shared);
                input.publish_receipt(self.shared);
            }
        } else if !input.recovered {
            self.reconcile_transcript(&mut input, settlement.transcript, succeeded)
                .await;
        }
        input.view.finish(self.shared);
        self.finished(succeeded && (!input.recovered || input.is_compaction()));
    }

    async fn reconcile_transcript(&self, input: &mut Input, transcript: &[Value], succeeded: bool) {
        let client = &self.server.client;
        let cache = client
            .session(&self.id)
            .await
            .ok()
            .flatten()
            .map(|session| session.tokens.cache.read)
            .unwrap_or_else(|| {
                self.shared
                    .status
                    .borrow()
                    .context
                    .map_or(0, |context| context.cache_read_tokens)
            });
        input.view.messages(self.shared, transcript, cache);
        if succeeded {
            if let Ok(changed) = client.changed_files(&self.id, &input.id).await {
                if changed > 0 {
                    self.shared
                        .observe(ActivityReport::bounded_task_update(&format!(
                        "OpenCode reported changes to {changed} files. Open Changes to review them."
                    )));
                }
            }
        }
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
        if self.children.observes(&self.id, &event) {
            self.refresh_children(true).await;
        }
        if event.data["sessionID"].as_str() != Some(&self.id) {
            return Ok(());
        }
        let Some(input) = self.input.as_mut() else {
            return Ok(());
        };
        if event.kind == "session.execution.started" {
            input.inactive_since = None;
        }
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

    async fn stop_tree(&mut self, generation: u64) -> Result<(), Error> {
        let mut result = if self
            .input
            .as_ref()
            .is_some_and(|input| input.stop_generation != generation)
        {
            self.stop_input(None).await
        } else {
            Ok(())
        };
        self.refresh_children(false).await;
        let targets = self.children.stop_targets(&self.id);
        if targets.is_empty() {
            return result;
        }
        for id in targets {
            result = result.and(self.server.client.post_owned(id, "interrupt").await);
        }
        result = result.and(self.server.interrupt(&self.id).await);
        self.refresh_children(true).await;
        result
    }

    fn finished(&self, succeeded: bool) {
        let state = self.shared.work_status(false);
        self.shared.status.send_modify(|status| {
            if succeeded {
                *status = status.successful_response().completed_turn();
            }
            status.ended_turn_count = status.ended_turn_count.saturating_add(1);
            status.observe_turn(state, false);
        });
    }

    fn report_outcome(&self, input: &Input, message: &Value, end: Option<&Value>) -> bool {
        if input.is_compaction() {
            let completed = message["status"] == "completed" && message["error"].is_null();
            if !completed {
                self.report_failure(input, &message["error"]);
            }
            return completed;
        }
        let end = end.expect("ordinary turns have an idle marker");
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

    async fn refresh_children(&mut self, force: bool) {
        let refresh = self.children.refresh(&self.server.client, &self.id, force);
        let observation = tokio::time::timeout(CHILD_READ_TIMEOUT, refresh)
            .await
            .unwrap_or(Err(Error::TimedOut));
        match observation {
            Ok(rows) => {
                self.child_read_error = None;
                if let Some(rows) = rows {
                    self.shared.publish_children(rows);
                }
            }
            Err(error) if self.child_read_error.replace(error) != Some(error) => {
                eprintln!("OpenCode child activity: {error}");
            }
            Err(_) => {}
        }
    }

    async fn check_child_permissions(&self) -> Result<Option<Error>, Error> {
        let client = &self.server.client;
        for id in self.children.running() {
            // Native children share permission handling and never the Build MCP grant.
            if let Err(error) = client.reconcile_permissions(id).await {
                client.post_owned(id, "interrupt").await?;
                return Ok(Some(error));
            }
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

struct Settlement<'a> {
    message: &'a Value,
    idle: Option<&'a Value>,
    transcript: &'a [Value],
}

fn settlement_for<'a>(input: &Input, messages: &'a [Value]) -> Option<Settlement<'a>> {
    let position = messages.iter().position(|row| row["id"] == input.id)?;
    let message = &messages[position];
    if input.is_compaction() {
        // A completed compaction can survive a restart that interrupted
        // the outer execution before it recorded an idle marker.
        return matches!(message["status"].as_str(), Some("completed" | "failed")).then_some(
            Settlement {
                message,
                idle: None,
                transcript: &[],
            },
        );
    }
    let tail = &messages[..position];
    let end = tail.iter().rposition(|row| row["type"] == "idle")?;
    Some(Settlement {
        message,
        idle: Some(&messages[end]),
        transcript: &messages[end..=position],
    })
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
