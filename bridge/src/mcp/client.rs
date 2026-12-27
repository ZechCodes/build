//! The stdio MCP adapter's connection to the daemon control socket.

use std::io::{self, ErrorKind, Read, Write};
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use socket2::{Domain, SockAddr, Socket, Type};

use super::McpSurface;

const READ_TIMEOUT: Duration = Duration::from_secs(10);
const REPLY_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(1);
const MAX_DISCOVERY_REPLY: u64 = 4096;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DiscoveryReply {
    surface: String,
    capabilities: Vec<String>,
}

/// An older daemon can reject discovery, close the socket or remain silent.
/// Every failure selects the legacy inventory and denies protected calls.
pub(super) fn discovers_capability(
    path: &str,
    owner: &str,
    token: &str,
    surface: McpSurface,
    capability: &str,
) -> bool {
    let request = json!({
        "task_id": owner,
        "session_token": token,
        "discover": capability,
    });
    discovery_reply(path, &request.to_string()).is_some_and(|reply| {
        reply.surface == surface.as_str()
            && reply.capabilities.iter().any(|name| name == capability)
    })
}

fn discovery_reply(path: &str, request: &str) -> Option<DiscoveryReply> {
    // A full listener backlog must also fall back promptly.
    let socket = Socket::new(Domain::UNIX, Type::STREAM, None).ok()?;
    socket.set_nonblocking(true).ok()?;
    socket.connect(&SockAddr::unix(path).ok()?).ok()?;
    socket.set_nonblocking(false).ok()?;
    let mut stream = UnixStream::from(socket);
    stream.set_write_timeout(Some(DISCOVERY_TIMEOUT)).ok()?;
    write_request(&mut stream, request).ok()?;

    let mut limited = stream.take(MAX_DISCOVERY_REPLY);
    let started = Instant::now();
    let reply = read_response(
        |buffer, timeout| {
            limited.get_ref().set_read_timeout(Some(timeout))?;
            limited.read(buffer)
        },
        || started.elapsed(),
        DISCOVERY_TIMEOUT,
        DISCOVERY_TIMEOUT,
    )
    .ok()?;
    serde_json::from_value(super::daemon_action_result(reply).ok()?).ok()
}

pub(super) struct Forwarded {
    pub(super) value: Value,
    pub(super) output: Option<OutputConfirmation>,
}

impl From<Value> for Forwarded {
    fn from(value: Value) -> Self {
        Self {
            value,
            output: None,
        }
    }
}

pub(super) struct OutputConfirmation(UnixStream);

impl OutputConfirmation {
    pub(super) fn flushed(mut self, bytes: usize) {
        let pi = std::env::var_os("BUILD_PI_MCP_OWNER").is_some();
        if can_confirm(pi, bytes) {
            // An older daemon skips blank lines. A failed receipt after
            // successful stdout delivery must never cause an action retry.
            let _ = self.0.write_all(b"\n");
        }
    }
}

fn can_confirm(pi: bool, bytes: usize) -> bool {
    // build-tools.ts checks the complete JSON-RPC frame including newline.
    !pi || bytes < 8 * 1024 * 1024
}

pub(super) fn forward(path: &str, mut frame: Value) -> Result<Forwarded, String> {
    let confirm = super::may_return_comment(&frame["request"]);
    if confirm {
        frame["confirm_output"] = json!(true);
    }
    let mut stream = UnixStream::connect(path)
        .map_err(|error| format!("could not reach Build daemon: {error}"))?;
    let value = request_on_stream(&mut stream, &frame.to_string(), READ_TIMEOUT, REPLY_TIMEOUT)?;
    Ok(Forwarded {
        value,
        output: confirm.then_some(OutputConfirmation(stream)),
    })
}

/// Send one action once and wait on that connection for its tool result.
/// A read deadline is not a failed action: the daemon may already have applied
/// it. Keep the connection and partial bytes until a complete reply, a terminal
/// error, or the overall reply deadline. Never reconnect or resend the action.
pub fn request_daemon(path: &str, request: &str) -> Result<Value, String> {
    let mut stream = UnixStream::connect(path)
        .map_err(|error| format!("could not reach Build daemon: {error}"))?;
    request_on_stream(&mut stream, request, READ_TIMEOUT, REPLY_TIMEOUT)
}

fn request_on_stream(
    stream: &mut UnixStream,
    request: &str,
    read_timeout: Duration,
    reply_timeout: Duration,
) -> Result<Value, String> {
    write_request(stream, request)?;
    let started = Instant::now();
    let response = read_response(
        |buffer, timeout| {
            stream.set_read_timeout(Some(timeout))?;
            stream.read(buffer)
        },
        || started.elapsed(),
        read_timeout,
        reply_timeout,
    )?;
    super::daemon_action_result(response)
}

fn write_request(stream: &mut impl Write, request: &str) -> Result<(), String> {
    writeln!(stream, "{request}")
        .map_err(|error| unknown_outcome(format!("could not send request: {error}")))
}

fn read_response(
    mut read: impl FnMut(&mut [u8], Duration) -> io::Result<usize>,
    mut elapsed: impl FnMut() -> Duration,
    read_timeout: Duration,
    reply_timeout: Duration,
) -> Result<Value, String> {
    let mut response = Vec::new();
    let mut buffer = [0; 8192];
    loop {
        let timeout = remaining_read_timeout(elapsed(), read_timeout, reply_timeout)?;
        match read(&mut buffer, timeout) {
            Ok(0) => {
                return Err(unknown_outcome(
                    "Build daemon closed the connection before a complete response",
                ));
            }
            Ok(count) => {
                if let Some(end) = buffer[..count].iter().position(|byte| *byte == b'\n') {
                    response.extend_from_slice(&buffer[..end]);
                    return serde_json::from_slice(&response).map_err(|error| {
                        unknown_outcome(format!("invalid daemon response: {error}"))
                    });
                }
                response.extend_from_slice(&buffer[..count]);
            }
            Err(error)
                if matches!(
                    error.kind(),
                    ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                ) => {}
            Err(error) => {
                return Err(unknown_outcome(format!("could not read response: {error}")));
            }
        }
    }
}

fn remaining_read_timeout(
    elapsed: Duration,
    read_timeout: Duration,
    reply_timeout: Duration,
) -> Result<Duration, String> {
    let remaining = reply_timeout
        .checked_sub(elapsed)
        .filter(|remaining| !remaining.is_zero())
        .ok_or_else(|| {
            unknown_outcome(format!(
                "Build daemon exceeded the overall reply deadline ({reply_timeout:?})"
            ))
        })?;
    Ok(read_timeout.min(remaining))
}

fn unknown_outcome(reason: impl std::fmt::Display) -> String {
    format!("{reason}. The call may have been applied; check its outcome before retrying.")
}

#[cfg(test)]
mod tests;
