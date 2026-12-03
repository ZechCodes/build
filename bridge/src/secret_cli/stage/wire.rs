//! Bounded stage/status framing and the metadata projection allowed on stdout.
use super::{Arguments, Context, Result, INVALID_ARGUMENTS, UNAVAILABLE};
use crate::secrets::{
    validate_id, validate_text, GrantScope, SecretStage, TaskStageContext, TaskStageTarget,
    STAGED_LIFETIME_SECONDS,
};
use serde::{Deserialize, Serialize};
use std::io::{Cursor, Write};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use zeroize::Zeroizing;

const MAX_FRAME_BYTES: usize = 2048;

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Target {
    NewBody,
    Body,
    Comment,
}

#[derive(Clone, Copy, Serialize)]
pub(super) struct Destination<'a> {
    pub(super) target: Target,
    pub(super) draft_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) task_id: Option<&'a str>,
}

impl Destination<'_> {
    fn matches(&self, stage: &TaskStageContext) -> bool {
        let TaskStageContext::Task(target) = stage;
        let (kind, draft, task) = match target {
            TaskStageTarget::NewBody { draft_id, .. } => (Target::NewBody, draft_id, None),
            TaskStageTarget::Body {
                draft_id, task_id, ..
            } => (Target::Body, draft_id, Some(task_id.as_str())),
            TaskStageTarget::Comment {
                draft_id, task_id, ..
            } => (Target::Comment, draft_id, Some(task_id.as_str())),
        };
        self.target == kind && self.draft_id == draft && self.task_id == task
    }
}

#[derive(Serialize)]
pub(super) struct Request<'a> {
    op: &'static str,
    agent_id: &'a str,
    capability: &'a str,
    request_id: &'a str,
    #[serde(flatten)]
    stage: Option<StageHeader<'a>>,
}

#[derive(Serialize)]
struct StageHeader<'a> {
    destination: Destination<'a>,
    name: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    ttl_seconds: Option<i64>,
    length: usize,
}

impl<'a> Request<'a> {
    pub(super) fn new(
        args: &'a Arguments<'a>,
        context: &'a Context,
        length: Option<usize>,
    ) -> Self {
        let stage = args
            .stage
            .as_ref()
            .zip(length)
            .map(|(stage, length)| StageHeader {
                destination: stage.destination,
                name: stage.name,
                ttl_seconds: stage.ttl_seconds,
                length,
            });
        Self {
            op: if stage.is_some() {
                "stage_task"
            } else {
                "stage_status"
            },
            agent_id: &context.agent,
            capability: &context.capability,
            request_id: args.request_id,
            stage,
        }
    }

    pub(super) async fn send(&self, stream: &mut UnixStream) -> Result<()> {
        let mut bytes = Zeroizing::new([0u8; MAX_FRAME_BYTES]);
        let mut frame = Cursor::new(bytes.as_mut_slice());
        serde_json::to_writer(&mut frame, self).map_err(|_| INVALID_ARGUMENTS)?;
        Write::write_all(&mut frame, b"\n").map_err(|_| INVALID_ARGUMENTS)?;
        let length = frame.position() as usize;
        stream
            .write_all(&bytes[..length])
            .await
            .map_err(|_| UNAVAILABLE)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Frame {
    ok: bool,
    status: Option<Status>,
    secret: Option<SecretMetadata>,
    state: Option<State>,
    error: Option<String>,
}

impl Frame {
    /// A validated `ready` frame has no final metadata yet.
    pub(super) async fn read(stream: &mut UnixStream) -> Result<Option<Metadata>> {
        let mut bytes = Zeroizing::new([0u8; MAX_FRAME_BYTES]);
        // Only the protocol frame goes into the decoder. The socket can return
        // as little as one byte at a time.
        for end in 1..=bytes.len() {
            stream
                .read_exact(&mut bytes[end - 1..end])
                .await
                .map_err(|_| UNAVAILABLE)?;
            if bytes[end - 1] == b'\n' {
                let frame = serde_json::from_slice(&bytes[..end]).map_err(|_| UNAVAILABLE)?;
                return Self::decode(frame);
            }
        }
        Err(UNAVAILABLE)
    }

    fn decode(self) -> Result<Option<Metadata>> {
        match (
            self.ok,
            self.status,
            self.secret,
            self.state,
            self.error.as_deref(),
        ) {
            (false, None, None, None, error) => Err(stage_error(error)),
            (true, Some(Status::Ready), None, None, None) => Ok(None),
            (
                true,
                Some(status @ (Status::Staged | Status::AlreadyStaged)),
                Some(secret),
                None,
                None,
            ) => Ok(Some(Metadata {
                ok: true,
                status,
                secret,
                state: None,
            })),
            (true, Some(status @ Status::Lookup), Some(secret), Some(state), None) => {
                Ok(Some(Metadata {
                    ok: true,
                    status,
                    secret,
                    state: Some(state),
                }))
            }
            _ => Err(UNAVAILABLE),
        }
    }
}

fn stage_error(code: Option<&str>) -> &'static str {
    match code {
        Some("secret_invalid") => "secret_invalid",
        Some("secret_conflict") => "secret_conflict",
        Some("unsupported_feature") => "unsupported_feature",
        _ => super::super::safe_error(code),
    }
}

#[derive(Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Status {
    Ready,
    Staged,
    AlreadyStaged,
    #[serde(rename = "stage_status")]
    Lookup,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Staged,
    Attached,
    Expired,
    Revoked,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Scope {
    Project,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct SecretMetadata {
    secret_id: String,
    request_id: String,
    name: String,
    scope: Scope,
    stage: TaskStageContext,
    ttl_seconds: Option<i64>,
    created_at: i64,
    staged_until: i64,
    expires_at: Option<i64>,
}

#[derive(Serialize)]
pub(super) struct Metadata {
    ok: bool,
    pub(super) status: Status,
    secret: SecretMetadata,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<State>,
}

impl Metadata {
    pub(super) fn validate(&self, args: &Arguments<'_>, sent_value: bool) -> Result<()> {
        let secret = &self.secret;
        secret.validate(args.request_id)?;
        let valid = match (&args.stage, self.status) {
            (None, Status::Lookup) => true,
            (Some(stage), Status::Staged) if sent_value => secret.matches(stage),
            (Some(stage), Status::AlreadyStaged) => secret.matches(stage),
            _ => false,
        };
        if !valid {
            return Err(UNAVAILABLE);
        }
        Ok(())
    }
}

impl SecretMetadata {
    fn validate(&self, request_id: &str) -> Result<()> {
        validate_id(&self.secret_id).map_err(|_| UNAVAILABLE)?;
        validate_text(&self.name).map_err(|_| UNAVAILABLE)?;
        let grant = GrantScope::Project {
            project_id: self.stage.project_id().to_owned(),
        };
        self.stage.validate(&grant).map_err(|_| UNAVAILABLE)?;
        if self.request_id != request_id
            || self.ttl_seconds.is_some_and(|ttl| ttl <= 0)
            || self.staged_until != self.created_at.saturating_add(STAGED_LIFETIME_SECONDS)
        {
            return Err(UNAVAILABLE);
        }
        Ok(())
    }

    fn matches(&self, stage: &super::StageArguments<'_>) -> bool {
        stage.destination.matches(&self.stage)
            && self.name == stage.name
            && self.ttl_seconds == stage.ttl_seconds
    }
}
