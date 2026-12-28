//! NVIDIA VoiceChat has no adapter. These tests hold its published protocol,
//! as a synthetic session, against the seam an adapter would have to fill.
//! It documents no way to stop a reply, report how much was heard or take an
//! announcement, so an adapter would cut locally, then open a new session.

use super::{endpoint::Endpoint, wire::BLOCK_BYTES, *};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn contract() -> Value {
    serde_json::from_str(include_str!(
        "../../../fixtures/voice/nvidia-voicechat.json"
    ))
    .unwrap()
}

fn sent_by(side: &str) -> Vec<Value> {
    contract()["session"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|step| step.get(side).cloned())
        .collect()
}

/// VoiceChat names no turn or sample position, so both are counted here.
#[derive(Default)]
struct Reader {
    turn: u64,
    next_sample: u64,
}

impl Reader {
    fn read(&mut self, event: &Value) -> Option<ProviderEvent> {
        match event["type"].as_str().unwrap() {
            "response.created" => {
                self.turn += 1;
                self.next_sample = 0;
                None
            }
            "response.output_audio.delta" => {
                let samples = event["delta"]["samples"].as_u64().unwrap();
                let start = self.next_sample;
                self.next_sample += samples;
                Some(ProviderEvent::Audio {
                    turn: self.turn,
                    start,
                    pcm: vec![0; samples as usize * 2],
                })
            }
            "response.function_call_arguments.done" => Some(ProviderEvent::Tool(ToolCall {
                turn: self.turn,
                response_id: format!("turn_{}", self.turn),
                call_id: event["call_id"].as_str().unwrap().into(),
                name: event["name"].as_str().unwrap().into(),
                arguments: serde_json::from_str(event["arguments"].as_str().unwrap()).unwrap(),
                unprompted: false,
            })),
            "response.done" => Some(ProviderEvent::Finished {
                turn: self.turn,
                cancelled: false,
            }),
            _ => None,
        }
    }
}

#[test]
fn voicechat_replies_and_tool_calls_fit_the_adapter_events() {
    let mut reader = Reader::default();
    let mut output = Output::new();
    let mut calls = PendingCalls::default();
    let mut finished = Vec::new();
    for event in sent_by("server") {
        match reader.read(&event) {
            Some(ProviderEvent::Audio { turn, start, pcm }) => {
                output.enqueue(turn, start, &pcm);
            }
            Some(ProviderEvent::Tool(call)) => {
                assert_eq!(call.arguments["title"], "garden");
                calls.open(&call, Instant::now()).ok().unwrap();
            }
            Some(ProviderEvent::Finished { turn, .. }) => finished.push(turn),
            _ => {}
        }
    }
    assert_eq!(finished, [1, 2]);

    let packet = contract()["output"]["packet_samples"].as_u64().unwrap() as usize;
    assert_eq!(packet % BLOCK_SAMPLES, 0);
    let blocks: Vec<_> = std::iter::from_fn(|| {
        let (_, block) = output.take()?;
        let (turn, length) = (block.turn, block.pcm.len());
        let start = output.sent_prefix(turn);
        output.sent(block);
        Some((turn, start, length))
    })
    .collect();
    assert_eq!(
        blocks,
        [0, 960, 1920, 2880].map(|start| (2, start, BLOCK_BYTES))
    );

    let answer = sent_by("client")
        .into_iter()
        .find(|event| event["type"] == "conversation.item.create")
        .unwrap();
    let mut item = answer["item"].as_object().unwrap().clone();
    // The one field EdgeIn's result does not carry.
    assert_eq!(item.remove("status"), Some(json!("completed")));
    let result: ToolResult = serde_json::from_value(Value::Object(item)).unwrap();
    assert!(result.validate().is_ok());
}

#[tokio::test]
async fn todays_adapter_leaves_a_voicechat_server_alone() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let ready = contract()["readiness"].as_str().unwrap().to_owned();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = [0; 1024];
        let read = stream.read(&mut request).await.unwrap();
        let request = String::from_utf8_lossy(&request[..read]).into_owned();
        let status = if request.starts_with(&format!("GET {ready} ")) {
            "200 OK"
        } else {
            "404 Not Found"
        };
        let head = format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        stream.write_all(head.as_bytes()).await.unwrap();
        let another = timeout(Duration::from_millis(200), listener.accept()).await;
        assert!(another.is_err(), "no socket is opened, so no audio is sent");
    });
    let refused = edgeinstant::connect(&Endpoint::Port(port), ToolDefinitions::default()).await;
    assert_eq!(refused.err(), Some(ProviderError::Unavailable));
    server.await.unwrap();
}
