//! Dory, the text model that chooses Build's functions in the #1974 trial. It is
//! a llama.cpp server on this machine, spoken to in chat completions.

use std::{future::Future, pin::Pin, time::Duration};

use reqwest::{redirect::Policy, Client, RequestBuilder};
use serde::Deserialize;
use serde_json::{json, Value};

const REPLY_BYTES: usize = 256 * 1024;
const REPLY_TOKENS: u32 = 2048;
/// A reply takes a second or two. A server that hangs must not take all the time
/// the whole request has.
const REPLY_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DoryConfig {
    pub port: u16,
    /// Let it think before each reply. Better choices, later.
    #[serde(default)]
    pub reasoning: bool,
}

pub(super) struct Dory {
    client: Client,
    config: DoryConfig,
}

/// It is not there, or what it said is no use.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct NoReply;

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Reply {
    pub(super) text: String,
    pub(super) calls: Vec<Wanted>,
}

/// A function it wants called, as it wrote it.
#[derive(Debug, Deserialize, PartialEq, Eq)]
pub(super) struct Wanted {
    pub(super) name: String,
    pub(super) arguments: String,
}

/// A reply on its way. Dropping it makes the server stop.
pub(super) type Asking = Pin<Box<dyn Future<Output = Result<Reply, NoReply>> + Send>>;

impl Dory {
    pub(super) fn new(config: DoryConfig) -> Result<Self, NoReply> {
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(REPLY_TIMEOUT)
            .build()
            .map_err(|_| NoReply)?;
        Ok(Self { client, config })
    }

    pub(super) fn ask(&self, messages: &[Value], tools: &[Value]) -> Asking {
        let request = self
            .client
            .post(format!(
                "http://127.0.0.1:{}/v1/chat/completions",
                self.config.port
            ))
            .json(&json!({
                "model": "dory", "messages": messages, "tools": tools,
                "parallel_tool_calls": true, "max_tokens": REPLY_TOKENS, "stream": false,
                "chat_template_kwargs": {"enable_thinking": self.config.reasoning},
            }));
        Box::pin(reply_to(request))
    }
}

async fn reply_to(request: RequestBuilder) -> Result<Reply, NoReply> {
    let mut response = request
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| NoReply)?;
    let mut body = Vec::new();
    while let Some(part) = response.chunk().await.map_err(|_| NoReply)? {
        if body.len() + part.len() > REPLY_BYTES {
            return Err(NoReply);
        }
        body.extend_from_slice(&part);
    }
    read(&body)
}

#[derive(Deserialize)]
struct Completion {
    choices: Vec<Choice>,
}

#[derive(Deserialize)]
struct Choice {
    finish_reason: Finish,
    message: Message,
}

/// Any other reason, such as running out of room, leaves a reply with its end
/// missing, and a call cut short is not the one it meant to make.
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Finish {
    Stop,
    ToolCalls,
}

#[derive(Deserialize)]
struct Message {
    content: Option<String>,
    tool_calls: Option<Vec<Call>>,
}

#[derive(Deserialize)]
struct Call {
    function: Wanted,
}

fn read(body: &[u8]) -> Result<Reply, NoReply> {
    let completion: Completion = serde_json::from_slice(body).map_err(|_| NoReply)?;
    let Choice {
        finish_reason: Finish::Stop | Finish::ToolCalls,
        message,
    } = completion.choices.into_iter().next().ok_or(NoReply)?;
    Ok(Reply {
        text: message.content.unwrap_or_default().trim().to_owned(),
        calls: message
            .tool_calls
            .unwrap_or_default()
            .into_iter()
            .map(|call| call.function)
            .collect(),
    })
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use tokio::{
        io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
        net::{TcpListener, TcpStream},
    };

    /// A stand-in for Dory's server, on a port of its own.
    pub(in crate::voice) struct StandIn {
        listener: TcpListener,
    }

    /// One request to it, waiting for its reply.
    pub(in crate::voice) struct Asked {
        pub(in crate::voice) body: Value,
        stream: BufReader<TcpStream>,
    }

    impl StandIn {
        pub(in crate::voice) async fn start() -> Self {
            Self {
                listener: TcpListener::bind("127.0.0.1:0").await.unwrap(),
            }
        }

        pub(in crate::voice) fn config(&self) -> DoryConfig {
            DoryConfig {
                port: self.listener.local_addr().unwrap().port(),
                reasoning: false,
            }
        }

        pub(in crate::voice) async fn asked(&self) -> Asked {
            let mut stream = BufReader::new(self.listener.accept().await.unwrap().0);
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            assert_eq!(line, "POST /v1/chat/completions HTTP/1.1\r\n");
            let mut length = 0;
            while line != "\r\n" {
                line.clear();
                assert_ne!(stream.read_line(&mut line).await.unwrap(), 0);
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
            }
            let mut body = vec![0; length];
            stream.read_exact(&mut body).await.unwrap();
            Asked {
                body: serde_json::from_slice(&body).unwrap(),
                stream,
            }
        }
    }

    impl Asked {
        async fn respond(mut self, status: &str, body: &str) {
            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            self.stream
                .get_mut()
                .write_all(response.as_bytes())
                .await
                .unwrap();
        }

        pub(in crate::voice) async fn say(self, text: &str) {
            let body = json!({"choices":[{"finish_reason":"stop", "message":{"role":"assistant", "content":text}}]});
            self.respond("200 OK", &body.to_string()).await;
        }

        pub(in crate::voice) async fn call(self, calls: &[(&str, Value)]) {
            let calls: Vec<_> = calls
                .iter()
                .map(|(name, arguments)| {
                    json!({"id":"same", "type":"function",
                    "function":{"name":name, "arguments":arguments.to_string()}})
                })
                .collect();
            let body = json!({"choices":[{"finish_reason":"tool_calls",
                "message":{"role":"assistant", "content":null, "tool_calls":calls}}]});
            self.respond("200 OK", &body.to_string()).await;
        }

        pub(in crate::voice) async fn fail(self) {
            self.respond("500 Internal Server Error", "{}").await;
        }

        /// Wait until the bridge has let go of the request.
        pub(in crate::voice) async fn dropped(mut self) {
            assert_eq!(self.stream.read(&mut [0]).await.unwrap_or(0), 0);
        }
    }

    #[tokio::test]
    async fn asks_with_the_functions_and_reads_the_calls() {
        let server = StandIn::start().await;
        let dory = Dory::new(server.config()).unwrap();
        let said = [json!({"role":"user", "content":"x"})];
        let asking = tokio::spawn(dory.ask(&said, &[json!({"type":"function"})]));
        let asked = server.asked().await;
        assert_eq!(asked.body["messages"], json!(said));
        assert_eq!(asked.body["tools"], json!([{"type":"function"}]));
        assert_eq!(
            asked.body["chat_template_kwargs"],
            json!({"enable_thinking":false})
        );
        asked.call(&[("find_tasks", json!({"query":"a"}))]).await;
        let reply = asking.await.unwrap().unwrap();
        assert_eq!(reply.text, "");
        assert_eq!(
            reply.calls,
            [Wanted {
                name: "find_tasks".into(),
                arguments: r#"{"query":"a"}"#.into()
            }]
        );
    }

    #[tokio::test]
    async fn a_server_that_fails_gives_no_reply() {
        let server = StandIn::start().await;
        let dory = Dory::new(server.config()).unwrap();
        let asking = tokio::spawn(dory.ask(&[], &[]));
        server.asked().await.fail().await;
        assert_eq!(asking.await.unwrap(), Err(NoReply));
        drop(server);
        assert_eq!(dory.ask(&[], &[]).await, Err(NoReply));
    }

    #[test]
    fn a_reply_with_its_end_missing_is_no_reply() {
        let cut = br#"{"choices":[{"finish_reason":"length","message":{"tool_calls":[
            {"function":{"name":"create_task","arguments":"{\"title\":\"Fix\"}"}}]}}]}"#;
        assert_eq!(read(cut), Err(NoReply));
        assert_eq!(read(br#"{"choices":[]}"#), Err(NoReply));
        assert_eq!(read(b"<html>"), Err(NoReply));
    }
}
