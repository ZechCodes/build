//! LF-framed Pi RPC with bounded pending calls, events and individual records.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout};
use tokio::sync::{mpsc, oneshot, Semaphore};
use tokio::task::JoinHandle;
use tokio::time::{timeout_at, Instant};

use super::{dialogs, events, mcp::StartupNotices, Error};

const MAX_RECORD: usize = 8 * 1024 * 1024;
const MAX_COMMAND: usize = 1024 * 1024;
const PENDING_CALLS: usize = 16;
const EVENTS: usize = 128;
const EVENT_BYTES: usize = 16 * 1024 * 1024;
const CALL_TIMEOUT: Duration = Duration::from_secs(10);

pub(super) struct Wire {
    requests: Requests,
    receiver: mpsc::Receiver<Event>,
    task: JoinHandle<()>,
}

#[derive(Clone)]
pub(super) struct Requests {
    tx: mpsc::Sender<Vec<u8>>,
    pending: Arc<Mutex<Pending>>,
    permits: Arc<Semaphore>,
}

pub(super) enum RequestFailure {
    Carrier(Error),
    Command {
        outcome: Option<events::AssistantOutcome>,
    },
}

type Sender = oneshot::Sender<Result<Value, RequestFailure>>;

struct Pending {
    error: Option<Error>,
    calls: HashMap<String, (String, Sender)>,
}

struct Event {
    record: Value,
    _budget: tokio::sync::OwnedSemaphorePermit,
}

impl Wire {
    pub(super) fn new(
        input: ChildStdin,
        output: ChildStdout,
        notices: Option<StartupNotices>,
    ) -> Self {
        let (tx, commands) = mpsc::channel(PENDING_CALLS);
        let (events, receiver) = mpsc::channel(EVENTS);
        let pending = Arc::new(Mutex::new(Pending {
            error: None,
            calls: HashMap::new(),
        }));
        let state = pending.clone();
        let dialog_replies = tx.clone();
        let task = tokio::spawn(async move {
            let result = tokio::select! {
                result = write(input, commands) => result,
                result = read(output, &state, &events, &dialog_replies, notices.as_ref()) => result,
            };
            close(&state, result);
        });
        Self {
            requests: Requests {
                tx,
                pending,
                permits: Arc::new(Semaphore::new(PENDING_CALLS)),
            },
            receiver,
            task,
        }
    }

    pub(super) fn requests(&self) -> &Requests {
        &self.requests
    }

    pub(super) async fn event(&mut self) -> Result<Value, Error> {
        self.receiver
            .recv()
            .await
            .map(|event| event.record)
            .ok_or_else(|| {
                self.requests
                    .pending
                    .lock()
                    .expect("Pi RPC pending")
                    .error
                    .unwrap_or(Error::Exited)
            })
    }
}

impl Requests {
    pub(super) async fn request(&self, command: &str, fields: Value) -> Result<Value, Error> {
        self.call(command, fields)
            .await
            .map_err(|failure| match failure {
                RequestFailure::Carrier(error) => error,
                RequestFailure::Command { .. } => Error::Rejected,
            })
    }

    pub(super) async fn prompt(&self, fields: Value) -> Result<Value, RequestFailure> {
        self.call("prompt", fields).await
    }

    async fn call(&self, command: &str, mut fields: Value) -> Result<Value, RequestFailure> {
        use RequestFailure::Carrier;

        let _permit = self
            .permits
            .try_acquire()
            .map_err(|_| Carrier(Error::Busy))?;
        let id = uuid::Uuid::new_v4().to_string();
        let fields = fields.as_object_mut().ok_or(Carrier(Error::Protocol))?;
        fields.insert("id".into(), Value::String(id.clone()));
        fields.insert("type".into(), Value::String(command.to_owned()));
        let line = command_line(fields).map_err(Carrier)?;

        let (reply, wait) = oneshot::channel();
        {
            let mut state = self.pending.lock().expect("Pi RPC pending");
            if let Some(error) = state.error {
                return Err(Carrier(error));
            }
            state.calls.insert(id.clone(), (command.to_owned(), reply));
        }
        let _slot = CallSlot {
            state: &self.pending,
            id,
        };
        let deadline = Instant::now() + CALL_TIMEOUT;
        timeout_at(deadline, self.tx.send(line))
            .await
            .map_err(|_| Carrier(Error::TimedOut))?
            .map_err(|_| Carrier(Error::Exited))?;

        // Compact replies only after the model work finishes. The worker
        // drains events and can drop this wait on Stop or close.
        let response = if command == "compact" {
            wait.await
        } else {
            timeout_at(deadline, wait)
                .await
                .map_err(|_| Carrier(Error::TimedOut))?
        };
        response.map_err(|_| Carrier(Error::Exited))?
    }
}

fn command_line(fields: &impl serde::Serialize) -> Result<Vec<u8>, Error> {
    let mut line = serde_json::to_vec(fields).map_err(|_| Error::Protocol)?;
    if line.len() >= MAX_COMMAND {
        return Err(Error::TooLarge);
    }
    line.push(b'\n');
    Ok(line)
}

struct CallSlot<'a> {
    state: &'a Mutex<Pending>,
    id: String,
}

impl Drop for CallSlot<'_> {
    fn drop(&mut self) {
        self.state
            .lock()
            .expect("Pi RPC pending")
            .calls
            .remove(&self.id);
    }
}

impl Drop for Wire {
    fn drop(&mut self) {
        // Dropping the writer closes the supervisor's stdin lease even if a
        // write was waiting on a child that stopped reading.
        self.task.abort();
        close(&self.requests.pending, Error::Exited);
    }
}

fn close(pending: &Mutex<Pending>, error: Error) {
    let mut state = pending.lock().expect("Pi RPC pending");
    let error = *state.error.get_or_insert(error);
    for (_, (_, sender)) in state.calls.drain() {
        let _ = sender.send(Err(RequestFailure::Carrier(error)));
    }
}

async fn write(mut input: ChildStdin, mut commands: mpsc::Receiver<Vec<u8>>) -> Error {
    while let Some(line) = commands.recv().await {
        match tokio::time::timeout(CALL_TIMEOUT, input.write_all(&line)).await {
            Ok(Ok(())) => {}
            Ok(Err(_)) => return Error::Exited,
            Err(_) => return Error::TimedOut,
        }
    }
    Error::Exited
}

async fn read(
    output: ChildStdout,
    pending: &Mutex<Pending>,
    events: &mpsc::Sender<Event>,
    dialog_replies: &mpsc::Sender<Vec<u8>>,
    notices: Option<&StartupNotices>,
) -> Error {
    let budget = Arc::new(Semaphore::new(EVENT_BYTES));
    let mut output = BufReader::new(output);
    loop {
        if let Err(error) = frame(
            &mut output,
            pending,
            events,
            &budget,
            dialog_replies,
            notices,
        )
        .await
        {
            return error;
        }
    }
}

async fn frame(
    output: &mut (impl AsyncBufRead + Unpin),
    pending: &Mutex<Pending>,
    events: &mpsc::Sender<Event>,
    budget: &Arc<Semaphore>,
    dialog_replies: &mpsc::Sender<Vec<u8>>,
    notices: Option<&StartupNotices>,
) -> Result<(), Error> {
    let line = read_lf(output, MAX_RECORD).await?.ok_or(Error::Exited)?;
    let record: Value = serde_json::from_slice(&line).map_err(|_| Error::Protocol)?;
    match record["type"].as_str() {
        Some("response") => response(pending, record),
        Some(_) if notices.is_some_and(|notices| notices.capture(&record)) => Ok(()),
        Some(_) => {
            if let Some(reply) = dialogs::decline(&record)? {
                // A UI reply keeps Pi's ID and has no command receipt.
                // Queue it before publishing the event, even during startup.
                dialog_replies
                    .try_send(command_line(&reply)?)
                    .map_err(|error| match error {
                        mpsc::error::TrySendError::Full(_) => Error::Busy,
                        mpsc::error::TrySendError::Closed(_) => Error::Exited,
                    })?;
            }
            let permit = budget
                .clone()
                .try_acquire_many_owned(line.len() as u32)
                .map_err(|_| Error::EventBacklog)?;
            events
                .try_send(Event {
                    record,
                    _budget: permit,
                })
                .map_err(|_| Error::EventBacklog)
        }
        None => Err(Error::Protocol),
    }
}

fn command_failure(command: &str, record: &Value) -> RequestFailure {
    let outcome = if command == "prompt" {
        record["error"]
            .as_str()
            .map(|text| events::failure_outcome(text, time::OffsetDateTime::now_utc()))
    } else {
        None
    };
    RequestFailure::Command { outcome }
}

fn response(pending: &Mutex<Pending>, mut record: Value) -> Result<(), Error> {
    let id = record["id"].as_str().ok_or(Error::Protocol)?;
    let Some((command, reply)) = pending.lock().expect("Pi RPC pending").calls.remove(id) else {
        // A timed-out or cancelled request can still have a late reply.
        return Ok(());
    };
    let data = match (record["command"].as_str(), record["success"].as_bool()) {
        (Some(actual), Some(true)) if actual == command => Ok(record["data"].take()),
        (Some(actual), Some(false)) if actual == command => Err(command_failure(&command, &record)),
        _ => {
            let _ = reply.send(Err(RequestFailure::Carrier(Error::Protocol)));
            return Err(Error::Protocol);
        }
    };
    #[cfg(feature = "testing")]
    if let ("clear_queue", Ok(data)) = (command.as_str(), &data) {
        super::testing::queue_cleared(data);
    }
    let _ = reply.send(data);
    Ok(())
}

pub(super) async fn read_lf(
    output: &mut (impl AsyncBufRead + Unpin),
    limit: usize,
) -> Result<Option<Vec<u8>>, Error> {
    let mut line = Vec::new();
    loop {
        let part = output.fill_buf().await.map_err(|_| Error::Exited)?;
        if part.is_empty() {
            return if line.is_empty() {
                Ok(None)
            } else {
                Err(Error::Protocol)
            };
        }
        let lf = part.iter().position(|byte| *byte == b'\n');
        let size = lf.unwrap_or(part.len());
        if size > limit - line.len() {
            return Err(Error::TooLarge);
        }
        line.extend_from_slice(&part[..size]);
        output.consume(size + usize::from(lf.is_some()));
        if lf.is_some() {
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            return Ok(Some(line));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn lf_framing_keeps_unicode_separators_and_refuses_truncated_or_large_records() {
        let mut source = BufReader::with_capacity(2, "a\u{2028}b\u{2029}c\r\nx\nlast".as_bytes());
        assert_eq!(
            read_lf(&mut source, 12).await.unwrap().unwrap(),
            "a\u{2028}b\u{2029}c".as_bytes()
        );
        assert_eq!(read_lf(&mut source, 1).await.unwrap().unwrap(), b"x");
        assert_eq!(read_lf(&mut source, 4).await, Err(Error::Protocol));
        assert_eq!(read_lf(&mut &b"xx\n"[..], 1).await, Err(Error::TooLarge));
    }

    #[tokio::test]
    async fn out_of_order_responses_are_matched_by_id_and_events_stay_ordered() {
        let (first, first_reply) = oneshot::channel();
        let (second, second_reply) = oneshot::channel();
        let pending = Mutex::new(Pending {
            error: None,
            calls: [
                ("one".into(), ("get_state".into(), first)),
                ("two".into(), ("get_available_models".into(), second)),
            ]
            .into_iter()
            .collect(),
        });
        let (events, mut receiver) = mpsc::channel(EVENTS);
        let (commands, _) = mpsc::channel(PENDING_CALLS);
        let budget = Arc::new(Semaphore::new(EVENT_BYTES));
        let mut source = &br#"{"type":"message_update","delta":"first"}
{"type":"response","id":"two","command":"get_available_models","success":true,"data":2}
{"type":"agent_settled"}
{"type":"response","id":"one","command":"get_state","success":true,"data":1}
"#[..];
        for _ in 0..4 {
            frame(&mut source, &pending, &events, &budget, &commands, None)
                .await
                .unwrap();
        }
        assert_eq!(first_reply.await.unwrap().ok(), Some(Value::from(1)));
        assert_eq!(second_reply.await.unwrap().ok(), Some(Value::from(2)));
        assert_eq!(
            receiver.recv().await.unwrap().record["type"],
            "message_update"
        );
        assert_eq!(
            receiver.recv().await.unwrap().record["type"],
            "agent_settled"
        );
    }

    #[tokio::test]
    async fn early_ready_notice_survives_until_wait_and_stays_out_of_the_event_queue() {
        let (state_reply, state) = oneshot::channel();
        let pending = Mutex::new(Pending {
            error: None,
            calls: [("state".into(), ("get_state".into(), state_reply))]
                .into_iter()
                .collect(),
        });
        let (notices, mut signals) = StartupNotices::new("private ready".into());
        let (events, mut receiver) = mpsc::channel(EVENTS);
        let (commands, mut sent) = mpsc::channel(PENDING_CALLS);
        let budget = Arc::new(Semaphore::new(EVENT_BYTES));
        let mut source = &br#"{"type":"extension_ui_request","method":"notify","message":"before"}
{"type":"extension_ui_request","method":"notify","message":"private ready"}
{"type":"extension_ui_request","method":"confirm","id":"dialog"}
{"type":"extension_ui_request","method":"notify","message":"after"}
{"type":"response","id":"state","command":"get_state","success":true,"data":{}}
"#[..];
        for _ in 0..5 {
            frame(
                &mut source,
                &pending,
                &events,
                &budget,
                &commands,
                Some(&notices),
            )
            .await
            .unwrap();
        }

        assert_eq!(state.await.unwrap().ok(), Some(json!({})));
        let line = sent
            .try_recv()
            .expect("early dialog denial is already queued");
        assert_eq!(
            serde_json::from_slice::<Value>(&line).unwrap(),
            json!({"type": "extension_ui_response", "id": "dialog", "confirmed": false})
        );
        assert!(
            tokio::time::timeout(Duration::ZERO, signals.wait_for(|signals| signals.active))
                .await
                .unwrap()
                .is_ok()
        );
        assert_eq!(receiver.try_recv().unwrap().record["message"], "before");
        assert_eq!(receiver.try_recv().unwrap().record["id"], "dialog");
        assert_eq!(receiver.try_recv().unwrap().record["message"], "after");
        assert!(matches!(
            receiver.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        ));
    }

    #[tokio::test]
    async fn stop_can_receive_a_reply_while_another_request_is_pending() {
        let (tx, mut written) = mpsc::channel(PENDING_CALLS);
        let requests = Requests {
            tx,
            pending: Arc::new(Mutex::new(Pending {
                error: None,
                calls: HashMap::new(),
            })),
            permits: Arc::new(Semaphore::new(PENDING_CALLS)),
        };
        let prompt = tokio::spawn({
            let requests = requests.clone();
            async move {
                requests
                    .request("prompt", json!({"message": "fixture"}))
                    .await
            }
        });
        let prompt_command: Value = serde_json::from_slice(&written.recv().await.unwrap()).unwrap();
        let stop = tokio::spawn({
            let requests = requests.clone();
            async move { requests.request("abort", json!({})).await }
        });
        let stop_command: Value = serde_json::from_slice(&written.recv().await.unwrap()).unwrap();

        assert_eq!(prompt_command["type"], "prompt");
        assert_eq!(stop_command["type"], "abort");
        assert_ne!(prompt_command["id"], stop_command["id"]);
        response(
            &requests.pending,
            json!({"type": "response", "id": stop_command["id"], "command": "abort", "success": true}),
        )
        .unwrap();
        assert_eq!(stop.await.unwrap(), Ok(Value::Null));
        assert!(!prompt.is_finished());
        response(
            &requests.pending,
            json!({
                "type": "response", "id": prompt_command["id"], "command": "prompt",
                "success": true, "data": {"disposition": "started"}
            }),
        )
        .unwrap();
        assert_eq!(prompt.await.unwrap(), Ok(json!({"disposition": "started"})));
    }

    #[tokio::test]
    async fn prompt_rejection_keeps_only_an_actionable_provider_outcome() {
        let (reply, received) = oneshot::channel();
        let pending = Mutex::new(Pending {
            error: None,
            calls: [("prompt-id".to_owned(), ("prompt".to_owned(), reply))]
                .into_iter()
                .collect(),
        });
        response(
            &pending,
            json!({
                "type": "response", "id": "prompt-id", "command": "prompt", "success": false,
                "error": "HTTP 404: provider diagnostic with fixture-only text"
            }),
        )
        .unwrap();
        assert!(matches!(
            received.await.unwrap(),
            Err(RequestFailure::Command {
                outcome: Some(events::AssistantOutcome::ModelRejected),
            })
        ));
    }
}
