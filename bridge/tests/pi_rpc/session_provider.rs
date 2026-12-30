use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::sync::Semaphore;

use super::sign_in::{
    AFTER_CHOICE, AFTER_LIVE_RESTART, AFTER_LIVE_SIGN_OUT, AFTER_LIVE_UNKNOWN, AFTER_SIGN_IN,
    BEFORE_SIGN_OUT,
};
use super::{
    AUTH, CANCELLED, CHILD_PROMPT, COMPACTED, COMPACT_SUMMARY, DIAG, DIFF, FIRST, FOLLOWUP,
    INITIAL, LIMIT, MCP_REPLY, MODEL, PROJECT, RECOVERY, REJECT, RESET, RESUMED_CHOICE, SLOW,
    STREAMED, WORKSPACE,
};

#[derive(Clone)]
pub(super) struct Observation {
    prompt: &'static str,
    pub(super) model: String,
    pub(super) effort: Option<String>,
    pub(super) history: bool,
    pub(super) summary: bool,
    pub(super) framed: bool,
    pub(super) tools: BTreeSet<String>,
    pub(super) pi_creation_tools: BTreeSet<String>,
}

type Observations = Arc<Mutex<Vec<Observation>>>;

#[derive(Clone)]
struct FixtureState {
    observations: Observations,
    release_child: Arc<Semaphore>,
}

pub(super) struct Provider {
    pub(super) address: String,
    state: FixtureState,
    _runtime: tokio::runtime::Runtime,
}

impl Provider {
    pub(super) fn start() -> Self {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let listener = runtime
            .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
            .unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let state = FixtureState {
            observations: Observations::default(),
            release_child: Arc::new(Semaphore::new(0)),
        };
        let server = Router::new()
            .route("/v1/chat/completions", post(chat))
            .with_state(state.clone());
        runtime.spawn(async move { axum::serve(listener, server).await.unwrap() });
        Self {
            address,
            state,
            _runtime: runtime,
        }
    }

    pub(super) fn total(&self) -> usize {
        self.state.observations.lock().unwrap().len()
    }

    pub(super) fn count(&self, prompt: &str) -> usize {
        self.state
            .observations
            .lock()
            .unwrap()
            .iter()
            .filter(|row| row.prompt == prompt)
            .count()
    }

    pub(super) fn first(&self, prompt: &str) -> Observation {
        self.state
            .observations
            .lock()
            .unwrap()
            .iter()
            .find(|row| row.prompt == prompt)
            .unwrap_or_else(|| panic!("fixture provider did not receive {prompt}"))
            .clone()
    }

    pub(super) fn finish_child(&self) {
        self.state.release_child.add_permits(1);
    }
}

fn message_text(message: &Value) -> String {
    let content = &message["content"];
    if let Some(text) = content.as_str() {
        return text.into();
    }
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn user_prompt(messages: &[Value]) -> (usize, &'static str, bool) {
    let known = [
        FIRST,
        INITIAL,
        SLOW,
        CANCELLED,
        FOLLOWUP,
        REJECT,
        RECOVERY,
        PROJECT,
        WORKSPACE,
        CHILD_PROMPT,
        AUTH,
        LIMIT,
        COMPACTED,
        RESUMED_CHOICE,
        BEFORE_SIGN_OUT,
        AFTER_CHOICE,
        AFTER_SIGN_IN,
        AFTER_LIVE_SIGN_OUT,
        AFTER_LIVE_UNKNOWN,
        AFTER_LIVE_RESTART,
    ];
    messages
        .iter()
        .enumerate()
        .rev()
        .filter(|(_, message)| message["role"] == "user")
        .find_map(|(index, message)| {
            let content = message_text(message);
            // Build starts the native delivery with this turn's words and
            // can repeat older prompts later in the catch-up packet.
            let line = content.lines().next()?.trim();
            let prompt = known.iter().copied().find(|tag| *tag == line)?;
            Some((index, prompt, content.contains("<build_instructions>")))
        })
        .unwrap_or((0, "", false))
}

async fn chat(State(state): State<FixtureState>, Json(input): Json<Value>) -> Response {
    let messages = input["messages"].as_array().unwrap();
    let (index, prompt, framed) = user_prompt(messages);
    let model = input["model"].as_str().unwrap();
    let functions = input["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|tool| &tool["function"]);
    let tools = functions
        .clone()
        .filter_map(|tool| tool["name"].as_str().map(str::to_owned))
        .collect();
    let pi_creation_tools = functions
        .filter(|tool| {
            tool["parameters"]["properties"]["harness"]["enum"]
                .as_array()
                .is_some_and(|choices| choices.contains(&json!("pi_rpc")))
        })
        .filter_map(|tool| tool["name"].as_str().map(str::to_owned))
        .collect();
    state.observations.lock().unwrap().push(Observation {
        prompt,
        model: model.to_owned(),
        framed,
        tools,
        pi_creation_tools,
        effort: input["reasoning_effort"].as_str().map(str::to_owned),
        summary: messages[..index]
            .iter()
            .any(|message| message["content"].to_string().contains(COMPACT_SUMMARY)),
        history: messages[..index].iter().any(|message| {
            message["role"] == "user" && message_text(message).lines().next() == Some(INITIAL)
        }),
    });
    if let Some(error) = provider_error(model, prompt) {
        return error;
    }
    if prompt == CHILD_PROMPT {
        state.release_child.acquire().await.unwrap().forget();
    }
    let body = response_body(model, prompt, &messages[index..]);
    ([(header::CONTENT_TYPE, "text/event-stream")], body).into_response()
}

fn provider_error(model: &str, prompt: &str) -> Option<Response> {
    let (status, code) = match (model, prompt) {
        ("older-model", _) => (StatusCode::NOT_FOUND, "model_not_found"),
        (_, AUTH) => (StatusCode::UNAUTHORIZED, "invalid_api_key"),
        (_, LIMIT) => (StatusCode::TOO_MANY_REQUESTS, "usage_limit_reached"),
        _ => return None,
    };
    let mut error = json!({"type":code, "code":code, "message":DIAG});
    if prompt == LIMIT {
        error["resets_at"] = json!(RESET);
    }
    Some((status, Json(json!({"error":error}))).into_response())
}

fn response_body(model: &str, prompt: &str, messages: &[Value]) -> Body {
    let has_tools = messages.iter().any(|message| message["role"] == "tool");
    if let Some(calls) = fixture_tools(prompt).filter(|_| !has_tools) {
        return Body::from(sse(
            model,
            &[(json!({"role":"assistant","tool_calls":calls}), Value::Null)],
            "tool_calls",
        ));
    }
    if prompt == SLOW {
        use futures_util::{stream, StreamExt};

        let first = frame(
            model,
            json!({"role":"assistant","content":"Pi fixture partial output.\n"}),
            Value::Null,
        );
        let stream = stream::once(async { Ok::<_, std::io::Error>(Bytes::from(first)) })
            .chain(stream::pending());
        return Body::from_stream(stream);
    }
    let (part, rest) = STREAMED.split_at("Pi fixture streamed".len());
    Body::from(sse(
        model,
        &[
            (json!({"role":"assistant","content":part}), Value::Null),
            (json!({"content":rest}), Value::Null),
        ],
        "stop",
    ))
}

fn fixture_tools(prompt: &str) -> Option<Value> {
    let call = |index, id, name, arguments: Value| {
        json!({
            "index":index,"id":id,"type":"function",
            "function":{"name":name,"arguments":arguments.to_string()}
        })
    };
    match prompt {
        INITIAL => Some(json!([
            call(
                0,
                "call_post",
                "mcp__build__post_thread_message",
                json!({
                    "status":"Working","body":MCP_REPLY
                })
            ),
            call(
                1,
                "call_edit",
                "write",
                json!({"path":"README.md","content":format!("{DIFF}\n")})
            ),
        ])),
        PROJECT => Some(json!([call(
            0,
            "call_add_child",
            "mcp__build__add_project_agent",
            json!({
                "name":"Pi scoped child","harness":"pi_rpc","model":MODEL,"effort":"low"
            })
        ),])),
        _ => None,
    }
}

fn frame(model: &str, delta: Value, finish: Value) -> String {
    format!(
        "data: {}\n\n",
        json!({
            "id":"chatcmpl-fixture","object":"chat.completion.chunk","created":0,"model":model,
            "choices":[{"index":0,"delta":delta,"finish_reason":finish}],
        })
    )
}

fn sse(model: &str, deltas: &[(Value, Value)], finish: &str) -> String {
    let mut output = String::new();
    for (delta, finish) in deltas {
        output.push_str(&frame(model, delta.clone(), finish.clone()));
    }
    output.push_str(&frame(model, json!({}), json!(finish)));
    output.push_str(&format!(
        "data: {}\n\n",
        json!({
            "id":"chatcmpl-fixture","object":"chat.completion.chunk","created":0,"model":model,
            "choices":[],"usage":{"prompt_tokens":163,"completion_tokens":17,"total_tokens":180}
        })
    ));
    output.push_str("data: [DONE]\n\n");
    output
}
