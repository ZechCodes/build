//! Task staging uses a dedicated issued socket and never touches daemon state.
mod wire;

use super::{required, Result};
use crate::secrets::{validate_text, validate_uuid, MAX_VALUE_BYTES};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, IsTerminal, Read, Write};
use std::os::fd::{AsFd, AsRawFd, BorrowedFd};
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tokio::io::{AsyncWrite, AsyncWriteExt};
use tokio::net::UnixStream;
use wire::{Destination, Frame, Metadata, Request, Status, Target};
use zeroize::Zeroizing;

const IO_BUDGET: Duration = Duration::from_secs(6);
const INVALID_ARGUMENTS: &str = "invalid_arguments";
const SECRET_INVALID: &str = "secret_invalid";
const UNAVAILABLE: &str = "secret_unavailable";

struct Context {
    socket: PathBuf,
    agent: String,
    capability: Zeroizing<String>,
}

impl Context {
    fn resolve(channel: &str) -> Result<Self> {
        super::check_channel(Some(channel))?;
        let socket = PathBuf::from(required("BRIDGE_SECRET_STAGE_SOCKET")?);
        if !socket.is_absolute() {
            return Err("unauthorized");
        }
        required("BRIDGE_SECRET_OWNER")?;
        Ok(Self {
            socket,
            agent: required("BRIDGE_SECRET_AGENT")?,
            capability: Zeroizing::new(required("BRIDGE_SECRET_STAGE_TOKEN")?),
        })
    }
}

struct Arguments<'a> {
    channel: &'a str,
    request_id: &'a str,
    stage: Option<StageArguments<'a>>,
}

struct StageArguments<'a> {
    destination: Destination<'a>,
    name: &'a str,
    ttl_seconds: Option<i64>,
}

type Flags<'a> = BTreeMap<&'a str, &'a str>;

impl<'a> Arguments<'a> {
    fn parse(args: &'a [String]) -> Result<Self> {
        let mut input = args.iter().map(String::as_str);
        let operation = input.next();
        let mut flags = Flags::new();
        while let Some(flag) = input.next() {
            let value = match flag {
                "--stdin" => "",
                _ => input.next().ok_or(INVALID_ARGUMENTS)?,
            };
            if flags.insert(flag, value).is_some() {
                return Err(INVALID_ARGUMENTS);
            }
        }
        let channel = take_flag(&mut flags, "--env")?;
        let request_id = canonical_uuid(take_flag(&mut flags, "--request-id")?)?;
        let stage = match operation {
            Some("stage-task") => Some(StageArguments::parse(&mut flags)?),
            Some("stage-status") => None,
            _ => return Err(INVALID_ARGUMENTS),
        };
        if !flags.is_empty() {
            return Err(INVALID_ARGUMENTS);
        }
        Ok(Self {
            channel,
            request_id,
            stage,
        })
    }
}

impl<'a> StageArguments<'a> {
    fn parse(flags: &mut Flags<'a>) -> Result<Self> {
        take_flag(flags, "--stdin")?;
        let draft_id = canonical_uuid(take_flag(flags, "--draft-id")?)?;
        let target = match take_flag(flags, "--target")? {
            "new_body" => Target::NewBody,
            "body" => Target::Body,
            "comment" => Target::Comment,
            _ => return Err(INVALID_ARGUMENTS),
        };
        let task_id = flags.remove("--task-id").map(bounded_text).transpose()?;
        if (target == Target::NewBody) == task_id.is_some() {
            return Err(INVALID_ARGUMENTS);
        }
        let ttl_seconds = flags
            .remove("--ttl-seconds")
            .map(positive_ttl)
            .transpose()?;
        Ok(Self {
            destination: Destination {
                target,
                draft_id,
                task_id,
            },
            name: bounded_text(take_flag(flags, "--name")?)?,
            ttl_seconds,
        })
    }
}

fn take_flag<'a>(flags: &mut Flags<'a>, name: &str) -> Result<&'a str> {
    flags.remove(name).ok_or(INVALID_ARGUMENTS)
}

fn canonical_uuid(value: &str) -> Result<&str> {
    validate_uuid(value).map_err(|_| INVALID_ARGUMENTS)?;
    Ok(value)
}

fn bounded_text(value: &str) -> Result<&str> {
    validate_text(value).map_err(|_| INVALID_ARGUMENTS)?;
    Ok(value)
}

fn positive_ttl(value: &str) -> Result<i64> {
    value
        .parse::<i64>()
        .ok()
        .filter(|ttl| *ttl > 0)
        .ok_or(INVALID_ARGUMENTS)
}

fn read_stdin() -> Result<Zeroizing<Vec<u8>>> {
    let stdin = io::stdin();
    if stdin.is_terminal() {
        return Err(SECRET_INVALID);
    }
    // Read the descriptor directly. StdinLock would keep a second copy in
    // std's shared buffered reader.
    let input = File::from(
        stdin
            .as_fd()
            .try_clone_to_owned()
            .map_err(|_| SECRET_INVALID)?,
    );
    read_value(input)
}

fn read_value(mut input: File) -> Result<Zeroizing<Vec<u8>>> {
    let deadline = Instant::now() + IO_BUDGET;
    let mut value = Zeroizing::new(vec![0; MAX_VALUE_BYTES + 1]);
    let mut length = 0;
    while length < value.len() {
        wait_for_stdin(input.as_fd(), deadline)?;
        match input.read(&mut value[length..]) {
            Ok(0) => break,
            Ok(count) => length += count,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock
                ) => {}
            Err(_) => return Err(SECRET_INVALID),
        }
    }
    value.truncate(length);
    if !(1..=MAX_VALUE_BYTES).contains(&length)
        || value.contains(&0)
        || std::str::from_utf8(&value).is_err()
    {
        return Err(SECRET_INVALID);
    }
    Ok(value)
}

fn wait_for_stdin(fd: BorrowedFd<'_>, deadline: Instant) -> Result<()> {
    let mut readiness = libc::pollfd {
        fd: fd.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(SECRET_INVALID);
        }
        // SAFETY: readiness is one valid pollfd and its borrowed descriptor is live.
        let result = unsafe { libc::poll(&mut readiness, 1, remaining.as_millis().max(1) as i32) };
        if result > 0 {
            return Ok(());
        }
        if result < 0 && io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
            return Err(SECRET_INVALID);
        }
    }
}

async fn send_value(stream: &mut (impl AsyncWrite + Unpin), value: &[u8]) -> Result<()> {
    stream.write_all(value).await.map_err(|_| UNAVAILABLE)?;
    stream.shutdown().await.map_err(|_| UNAVAILABLE)
}

async fn exchange(
    args: &Arguments<'_>,
    context: Context,
    value: Option<Zeroizing<Vec<u8>>>,
) -> Result<Metadata> {
    let mut stream = UnixStream::connect(&context.socket)
        .await
        .map_err(|_| "unauthorized")?;
    Request::new(args, &context, value.as_ref().map(|bytes| bytes.len()))
        .send(&mut stream)
        .await?;
    drop(context);
    let (metadata, sent_value) = match (Frame::read(&mut stream).await?, value) {
        (None, Some(value)) => {
            send_value(&mut stream, &value).await?;
            drop(value);
            (Frame::read(&mut stream).await?.ok_or(UNAVAILABLE)?, true)
        }
        (Some(metadata), _) => (metadata, false),
        (None, None) => return Err(UNAVAILABLE),
    };
    metadata.validate(args, sent_value)?;
    Ok(metadata)
}

async fn stage_exchange(
    args: &Arguments<'_>,
    context: Context,
    read: impl FnOnce() -> Result<Zeroizing<Vec<u8>>> + Send + 'static,
) -> Result<Metadata> {
    let value = if args.stage.is_some() {
        Some(
            tokio::task::spawn_blocking(read)
                .await
                .map_err(|_| SECRET_INVALID)??,
        )
    } else {
        None
    };
    tokio::time::timeout(IO_BUDGET, exchange(args, context, value))
        .await
        .map_err(|_| UNAVAILABLE)?
}

fn write_reply(reply: &Metadata, mut output: impl Write) -> Result<i32> {
    let mut line = serde_json::to_vec(reply).map_err(|_| UNAVAILABLE)?;
    line.push(b'\n');
    output
        .write_all(&line)
        .and_then(|_| output.flush())
        .map_err(|_| UNAVAILABLE)?;
    Ok(if reply.status == Status::AlreadyStaged {
        3
    } else {
        0
    })
}

async fn stage(args: &[String]) -> Result<i32> {
    let args = Arguments::parse(args)?;
    let context = Context::resolve(args.channel)?;
    let reply = stage_exchange(&args, context, read_stdin).await?;
    write_reply(&reply, io::stdout().lock())
}

pub(super) async fn run(args: &[String]) -> i32 {
    stage(args).await.unwrap_or_else(|error| {
        let _ = writeln!(io::stderr().lock(), "{error}");
        if error == INVALID_ARGUMENTS {
            2
        } else {
            1
        }
    })
}

/// Exercise the stdin reader, exchange and output codec with an isolated pipe
/// and issued session, without changing process-wide stdin or launch variables.
#[cfg(test)]
pub(crate) async fn stage_from_test_pipe(
    args: &[String],
    socket: PathBuf,
    agent: &str,
    capability: &str,
    input: File,
) -> Result<(i32, Vec<u8>)> {
    let args = Arguments::parse(args)?;
    let context = Context {
        socket,
        agent: agent.into(),
        capability: Zeroizing::new(capability.into()),
    };
    let reply = stage_exchange(&args, context, move || read_value(input)).await?;
    let mut output = Vec::new();
    let code = write_reply(&reply, &mut output)?;
    Ok((code, output))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    #[tokio::test]
    async fn short_writes_are_retried_and_the_value_ends_with_eof() {
        let (mut sender, mut receiver) = tokio::io::duplex(3);
        let value = b"synthetic value longer than the write buffer";
        let (sent, received) = tokio::join!(send_value(&mut sender, value), async {
            let mut bytes = Vec::new();
            receiver.read_to_end(&mut bytes).await.unwrap();
            bytes
        });
        sent.unwrap();
        assert_eq!(received, value);
    }
}
