use super::*;
use crate::transcription::{ServerUpdate, SettingsStore, SettingsUpdate};
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn transcriber(url: &str, key: Option<&str>) -> ServerTranscriber {
    let state = tempfile::tempdir().unwrap();
    let settings = SettingsStore::open(state.path())
        .update(
            SettingsUpdate {
                server: Some(ServerUpdate {
                    url: url.into(),
                    model: "whisper-1".into(),
                    key: key.map(Into::into),
                }),
                ..SettingsUpdate::default()
            },
            false,
        )
        .unwrap();
    ServerTranscriber::new(&settings.server).unwrap()
}

async fn answered(response: ResponseTemplate) -> Result<String, TranscribeError> {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(response)
        .mount(&server)
        .await;
    transcriber(&server.uri(), Some("sk-secret"))
        .transcribe(&WavAudio::silence())
        .await
}

fn contains(body: &[u8], part: &[u8]) -> bool {
    body.windows(part.len()).any(|window| window == part)
}

#[tokio::test]
async fn posts_the_recording_the_model_and_the_key() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/audio/transcriptions"))
        .and(header("authorization", "Bearer sk-secret"))
        .respond_with(ResponseTemplate::new(200).set_body_string(r#"{"text":" Hello. "}"#))
        .expect(1)
        .mount(&server)
        .await;
    let text = transcriber(&server.uri(), Some("sk-secret"))
        .transcribe(&WavAudio::silence())
        .await;
    assert_eq!(text.unwrap(), "Hello.");

    let request = &server.received_requests().await.unwrap()[0];
    let content_type = request.headers["content-type"].to_str().unwrap();
    let boundary = content_type
        .strip_prefix("multipart/form-data; boundary=")
        .unwrap();
    let body = &request.body;
    assert!(contains(body, b"name=\"model\"\r\n\r\nwhisper-1\r\n"));
    assert!(contains(body, b"name=\"response_format\"\r\n\r\njson\r\n"));
    assert!(contains(body, WavAudio::silence().bytes()));
    assert!(body.ends_with(format!("\r\n--{boundary}--\r\n").as_bytes()));
}

#[tokio::test]
async fn sends_no_authorization_without_a_key() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_string(r#"{"text":""}"#))
        .mount(&server)
        .await;
    let text = transcriber(&server.uri(), None)
        .transcribe(&WavAudio::silence())
        .await;
    assert_eq!(text.unwrap(), "");
    let request = &server.received_requests().await.unwrap()[0];
    assert!(!request.headers.contains_key("authorization"));
}

#[tokio::test]
async fn never_follows_a_redirect() {
    let elsewhere = MockServer::start().await;
    let target = format!("{}/v1/audio/transcriptions", elsewhere.uri());
    let response = ResponseTemplate::new(307).insert_header("location", target.as_str());
    assert_eq!(
        answered(response).await,
        Err(TranscribeError::ServerRedirected)
    );
    assert!(elsewhere.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn says_why_the_server_gave_no_text() {
    for (response, error) in [
        (
            ResponseTemplate::new(401),
            TranscribeError::ServerRefusedKey,
        ),
        (
            ResponseTemplate::new(500),
            TranscribeError::ServerFailed(500),
        ),
        (
            ResponseTemplate::new(200).set_body_string("<html>"),
            TranscribeError::AnswerInvalid,
        ),
        (
            ResponseTemplate::new(200).set_body_bytes(vec![b' '; MAX_ANSWER_BYTES + 1]),
            TranscribeError::AnswerTooLarge,
        ),
    ] {
        assert_eq!(answered(response).await, Err(error));
    }
    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", closed.local_addr().unwrap());
    drop(closed);
    assert_eq!(
        transcriber(&url, None)
            .transcribe(&WavAudio::silence())
            .await,
        Err(TranscribeError::ServerUnreachable)
    );
}
