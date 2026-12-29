//! Verified native identities and bounded reads for the OpenCode session API.

use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

use crate::harness::dynamic_catalog::DynamicModelId;
use crate::models::{AgentProvider, ModelChoice};
use crate::provider_recovery::RecoveryScope;

use super::client::{decode, valid_id, Client, Data};
use super::{Error, OpenCode};

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub(super) struct Model {
    #[serde(rename = "providerID")]
    pub provider: String,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
}

impl Model {
    pub(super) fn from_choice(choice: &ModelChoice) -> Result<Option<Self>, Error> {
        if choice.provider != AgentProvider::OpenCode || choice.validate().is_err() {
            return Err(Error::ModelRequired);
        }
        let Some(id) = choice.model.as_deref() else {
            return Ok(None);
        };
        let parsed = DynamicModelId::parse(id).ok_or(Error::ModelRequired)?;
        Ok(Some(Self {
            provider: parsed.provider.to_owned(),
            id: parsed.model.to_owned(),
            variant: choice.effort.clone(),
        }))
    }

    fn confirmed_by(&self, observed: &Self) -> bool {
        self.provider == observed.provider
            && self.id == observed.id
            && (self.variant == observed.variant
                || (self.variant.is_none() && observed.variant.as_deref() == Some("default")))
    }

    pub(super) fn exact_id(&self) -> String {
        format!("{}/{}", self.provider, self.id)
    }
}

pub(super) struct Identity {
    id: String,
    binding: String,
}

impl Identity {
    pub(super) fn new(scope: &RecoveryScope, directory: &str) -> Self {
        let input = serde_json::to_vec(&(scope, directory)).expect("session scope serializes");
        Self {
            id: digest_id("ses_build_", &input),
            binding: digest_id("build-opencode-v1-", &input),
        }
    }

    fn owns(&self, session: &Session, directory: &str) -> bool {
        session.id == self.id
            && session.parent_id.is_none()
            && session.location.directory == directory
            && session.metadata["buildBinding"].as_str() == Some(self.binding.as_str())
    }
}

pub(super) fn prompt_id(session: &str, operation: &str) -> String {
    let input = serde_json::to_vec(&(session, operation)).expect("operation identity serializes");
    digest_id("msg_build_", &input)
}

fn digest_id(prefix: &str, input: &[u8]) -> String {
    format!("{prefix}{:x}", Sha256::digest(input))
}

#[derive(Deserialize)]
pub(super) struct Session {
    pub id: String,
    #[serde(rename = "parentID")]
    pub parent_id: Option<String>,
    pub model: Option<Model>,
    pub location: Location,
    #[serde(default)]
    metadata: Value,
    #[serde(default)]
    pub tokens: Tokens,
    pub outcome: Option<String>,
    pub agent: Option<String>,
    pub title: Option<String>,
    #[serde(default)]
    pub time: SessionTime,
}

#[derive(Default, Deserialize)]
pub(super) struct SessionTime {
    pub created: Option<u64>,
    pub busy: Option<u64>,
    pub idle: Option<u64>,
}

#[derive(Deserialize)]
pub(super) struct Location {
    pub directory: String,
}

#[derive(Clone, Copy, Default, Deserialize)]
pub(super) struct Tokens {
    #[serde(default)]
    pub input: u64,
    #[serde(default)]
    pub output: u64,
    #[serde(default)]
    pub reasoning: u64,
    #[serde(default)]
    pub cache: Cache,
}

#[derive(Clone, Copy, Default, Deserialize)]
pub(super) struct Cache {
    #[serde(default)]
    pub read: u64,
    #[serde(default)]
    pub write: u64,
}

impl Tokens {
    pub(super) fn context(self) -> u64 {
        self.input
            .saturating_add(self.output)
            .saturating_add(self.reasoning)
            .saturating_add(self.cache.read)
            .saturating_add(self.cache.write)
    }
}

impl OpenCode {
    pub(super) async fn verify_or_create(
        &mut self,
        scope: &RecoveryScope,
        saved_id: Option<&str>,
        model: &Model,
    ) -> Result<String, Error> {
        self.check_running()?;
        let identity = Identity::new(scope, self.client.directory());
        if saved_id.is_some_and(|saved| saved != identity.id) {
            return Err(Error::Session);
        }
        let session = match self.client.session(&identity.id).await? {
            Some(session) => session,
            None if saved_id.is_none() => self.client.create_bound(&identity, model).await?,
            None => return Err(Error::Session),
        };
        if !identity.owns(&session, self.client.directory()) {
            return Err(Error::Session);
        }
        self.owned.write().unwrap().insert(session.id.clone());
        Ok(session.id)
    }
}

impl Client {
    pub(super) async fn default_model(&self) -> Result<Model, Error> {
        let read = async {
            self.wait_for_plugins().await?;
            self.read::<Data<Option<Model>>>("/api/model/default")
                .await?
                .data
                .ok_or(Error::DefaultModelUnavailable)
        };
        tokio::time::timeout(super::DISCOVERY_TIMEOUT, read)
            .await
            .map_err(|_| Error::TimedOut)?
    }

    async fn create_bound(&self, identity: &Identity, model: &Model) -> Result<Session, Error> {
        let request = json!({
            "id": identity.id,
            "model": model,
            "metadata": {"buildBinding": identity.binding}
        });
        Ok(self
            .chat_response::<Data<Session>>(Method::POST, "/api/session", Some(&request))
            .await?
            .data)
    }

    pub(super) async fn session(&self, id: &str) -> Result<Option<Session>, Error> {
        self.optional(&session_path(id, "")?).await
    }

    pub(super) async fn set_model(&self, id: &str, model: &Model) -> Result<(), Error> {
        let response = self
            .send(
                Method::POST,
                &session_path(id, "/model")?,
                Some(&json!({"model": model})),
            )
            .await?;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(Error::ModelRejected);
        }
        let confirmed = self.session(id).await?.and_then(|session| session.model);
        confirmed
            .as_ref()
            .is_some_and(|observed| model.confirmed_by(observed))
            .then_some(())
            .ok_or(Error::ModelRejected)
    }

    pub(super) async fn start_input(
        &self,
        session: &str,
        id: &str,
        text: Option<&str>,
        operation: Option<&str>,
    ) -> Result<(), Error> {
        let (suffix, body) = if let Some(text) = text {
            (
                "/prompt",
                json!({
                    "id": id, "text": text, "delivery": "queue",
                    "metadata": {"buildOperation": operation}
                }),
            )
        } else {
            ("/compact", json!({"id": id, "delivery": "queue"}))
        };
        let response = self
            .send(Method::POST, &session_path(session, suffix)?, Some(&body))
            .await?;
        if response.status().is_client_error() {
            return Err(Error::InputRejected);
        }
        let response: Data<InboxItem> = decode(response).await?;
        (response.data.id == id && response.data.session_id == session)
            .then_some(())
            .ok_or(Error::Request)
    }

    pub(super) async fn message(&self, session: &str, id: &str) -> Result<Option<Value>, Error> {
        if !valid_id(id, "msg_") {
            return Err(Error::Request);
        }
        self.optional(&session_path(session, &format!("/message/{id}"))?)
            .await
    }

    pub(super) async fn messages_through(
        &self,
        session: &str,
        input: &str,
    ) -> Result<Vec<Value>, Error> {
        let path = session_path(session, "/message?limit=100&order=desc")?;
        let mut messages = Vec::new();
        let mut cursor = None::<String>;
        for _ in 0..4 {
            let page_path = match cursor.as_deref() {
                Some(cursor) => format!("{path}&cursor={}", encode_query(cursor)),
                None => path.clone(),
            };
            let page: MessagePage = self.read(&page_path).await?;
            let found = page.data.iter().any(|message| message["id"] == input);
            messages.extend(page.data);
            cursor = page.cursor.and_then(|cursor| cursor.next);
            if found || cursor.is_none() {
                return Ok(messages);
            }
        }
        Err(Error::TooLarge)
    }

    pub(super) async fn active(&self, session: &str) -> Result<bool, Error> {
        let sessions: Data<Value> = self.read("/api/session/active").await?;
        Ok(sessions.data.get(session).is_some())
    }

    pub(super) async fn active_sessions(&self) -> Result<HashSet<String>, Error> {
        let sessions: Data<HashMap<String, serde::de::IgnoredAny>> =
            self.read("/api/session/active").await?;
        Ok(sessions.data.into_keys().collect())
    }

    pub(super) async fn changed_files(&self, session: &str, id: &str) -> Result<usize, Error> {
        if !valid_id(id, "msg_") {
            return Err(Error::Request);
        }
        let reply: Data<Vec<serde::de::IgnoredAny>> = self
            .read(&session_path(session, &format!("/diff?from={id}"))?)
            .await?;
        Ok(reply.data.len())
    }

    pub(super) async fn worktree_sessions(
        &self,
        cursor: Option<&str>,
    ) -> Result<SessionPage, Error> {
        let path = match cursor {
            Some(cursor) => format!("/api/session?cursor={}", encode_query(cursor)),
            None => format!(
                "/api/session?limit=16&directory={}",
                encode_query(self.directory()),
            ),
        };
        self.read(&path).await
    }

    pub(super) async fn input_in_inbox(&self, session: &str, id: &str) -> Result<bool, Error> {
        let inbox: Data<Vec<InboxItem>> = self.read(&session_path(session, "/inbox")?).await?;
        Ok(inbox
            .data
            .iter()
            .any(|item| item.id == id && item.session_id == session))
    }

    pub(super) async fn wake_input(&self, session: &str, id: &str) -> Result<(), Error> {
        if !valid_id(id, "msg_") {
            return Err(Error::Request);
        }
        let response = self
            .send(
                Method::PATCH,
                &session_path(session, &format!("/inbox/{id}"))?,
                Some(&json!({"delivery":"steer"})),
            )
            .await?;
        if response.status() == StatusCode::NO_CONTENT {
            Ok(())
        } else {
            Err(Error::Request)
        }
    }

    pub(super) async fn cancel_input(&self, session: &str, id: &str) -> Result<(), Error> {
        if !valid_id(id, "msg_") {
            return Err(Error::Request);
        }
        let path = session_path(session, &format!("/inbox/{id}"))?;
        let response = self.send(Method::DELETE, &path, None).await?;
        if response.status() == StatusCode::NO_CONTENT {
            Ok(())
        } else {
            Err(Error::Request)
        }
    }

    async fn optional<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
    ) -> Result<Option<T>, Error> {
        let response = self.send(Method::GET, path, None).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        Ok(Some(decode::<Data<T>>(response).await?.data))
    }

    async fn chat_response<T: serde::de::DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<T, Error> {
        decode(self.send(method, path, body).await?).await
    }
}

fn encode_query(value: &str) -> String {
    let mut encoded = reqwest::Url::parse("http://127.0.0.1").expect("fixed loopback URL");
    encoded.query_pairs_mut().append_pair("cursor", value);
    encoded
        .query()
        .unwrap_or_default()
        .trim_start_matches("cursor=")
        .to_owned()
}

#[derive(Deserialize)]
struct MessagePage {
    data: Vec<Value>,
    cursor: Option<MessageCursor>,
}

#[derive(Deserialize)]
struct MessageCursor {
    next: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct SessionPage {
    pub data: Vec<Session>,
    cursor: Option<MessageCursor>,
}

impl SessionPage {
    pub(super) fn next_cursor(&mut self) -> Option<String> {
        self.cursor.take().and_then(|cursor| cursor.next)
    }
}

#[derive(Deserialize)]
struct InboxItem {
    id: String,
    #[serde(rename = "sessionID")]
    session_id: String,
}

fn session_path(session: &str, suffix: &str) -> Result<String, Error> {
    valid_id(session, "ses_")
        .then(|| format!("/api/session/{session}{suffix}"))
        .ok_or(Error::Session)
}

#[cfg(test)]
mod tests {
    use super::Model;

    #[test]
    fn accepts_native_default_only_when_no_variant_was_requested() {
        let requested = Model {
            provider: "fixture".into(),
            id: "org/model:revision".into(),
            variant: None,
        };
        let default = Model {
            variant: Some("default".into()),
            ..requested.clone()
        };
        let low = Model {
            variant: Some("low".into()),
            ..requested.clone()
        };
        assert!(requested.confirmed_by(&requested));
        assert!(requested.confirmed_by(&default));
        assert!(!requested.confirmed_by(&low));
        assert!(low.confirmed_by(&low));
        assert!(!low.confirmed_by(&default));
        let different_provider = Model {
            provider: "different".into(),
            ..default
        };
        assert!(!requested.confirmed_by(&different_provider));
    }
}
