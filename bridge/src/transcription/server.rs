//! An OpenAI-compatible transcription server.

use super::config::ServerKey;
use super::{text, ServerSettings, TranscribeError, Transcriber, WavAudio, MAX_TEXT_BYTES};
use async_trait::async_trait;
use reqwest::header::{HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use reqwest::{redirect::Policy, Client, Response, StatusCode, Url};
use serde::Deserialize;
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Room for the text as JSON, where a character can take six bytes.
const MAX_ANSWER_BYTES: usize = 6 * MAX_TEXT_BYTES;

pub(super) struct ServerTranscriber {
    client: Client,
    endpoint: Url,
    model: String,
    authorization: Option<HeaderValue>,
}

#[derive(Deserialize)]
struct Answer {
    text: String,
}

impl ServerTranscriber {
    pub(super) fn new(settings: &ServerSettings) -> Result<Self, TranscribeError> {
        // A redirect or a proxy could take the key and the recording to a
        // server nobody chose.
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .connect_timeout(CONNECT_TIMEOUT)
            .build()
            .map_err(|_| TranscribeError::Internal)?;
        Ok(Self {
            client,
            endpoint: settings.endpoint().ok_or(TranscribeError::NotConfigured)?,
            model: settings.model.clone(),
            authorization: settings.key.as_ref().map(bearer).transpose()?,
        })
    }
}

#[async_trait]
impl Transcriber for ServerTranscriber {
    async fn transcribe(&self, audio: &WavAudio) -> Result<String, TranscribeError> {
        let form = Form::new(&self.model, audio);
        let mut request = self
            .client
            .post(self.endpoint.clone())
            .header(CONTENT_TYPE, form.content_type)
            .body(form.body);
        if let Some(authorization) = &self.authorization {
            request = request.header(AUTHORIZATION, authorization.clone());
        }
        let response = request.send().await.map_err(unreachable)?;
        accepted(response.status())?;
        let answer: Answer = serde_json::from_slice(&read_bounded(response).await?)
            .map_err(|_| TranscribeError::AnswerInvalid)?;
        text::words(answer.text.as_bytes())
    }
}

fn bearer(key: &ServerKey) -> Result<HeaderValue, TranscribeError> {
    let mut value = HeaderValue::from_str(&format!("Bearer {}", key.expose()))
        .map_err(|_| TranscribeError::Internal)?;
    value.set_sensitive(true);
    Ok(value)
}

/// The error itself is dropped, since it names the address.
fn unreachable(_: reqwest::Error) -> TranscribeError {
    TranscribeError::ServerUnreachable
}

fn accepted(status: StatusCode) -> Result<(), TranscribeError> {
    match status {
        _ if status.is_success() => Ok(()),
        _ if status.is_redirection() => Err(TranscribeError::ServerRedirected),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err(TranscribeError::ServerRefusedKey),
        _ => Err(TranscribeError::ServerFailed(status.as_u16())),
    }
}

async fn read_bounded(mut response: Response) -> Result<Vec<u8>, TranscribeError> {
    let mut answer = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(unreachable)? {
        if answer.len() + chunk.len() > MAX_ANSWER_BYTES {
            return Err(TranscribeError::AnswerTooLarge);
        }
        answer.extend_from_slice(&chunk);
    }
    Ok(answer)
}

/// The `multipart/form-data` upload. Settings admit no control character in
/// the model name, so no field can end its own part early, and the boundary
/// is random, so audio cannot.
struct Form {
    content_type: String,
    body: Vec<u8>,
}

impl Form {
    fn new(model: &str, audio: &WavAudio) -> Self {
        let boundary = format!("build-{}", uuid::Uuid::new_v4().simple());
        let head = format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{model}\r\n\
             --{boundary}\r\nContent-Disposition: form-data; name=\"response_format\"\r\n\r\njson\r\n\
             --{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"recording.wav\"\r\n\
             Content-Type: audio/wav\r\n\r\n"
        );
        let tail = format!("\r\n--{boundary}--\r\n");
        Self {
            content_type: format!("multipart/form-data; boundary={boundary}"),
            body: [head.as_bytes(), audio.bytes(), tail.as_bytes()].concat(),
        }
    }
}

#[cfg(test)]
#[path = "server_tests.rs"]
mod tests;
