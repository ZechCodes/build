use std::ops::Range;

use serde::Serialize;
use tokio::sync::OwnedSemaphorePermit;
use tokio::time::Instant;

use super::wire::{Open, CREDIT_MAX, DATA_MAX};
use crate::{app::asset_reads::AssetReader, carrier::SessionSender, execution::ExecutionService};

pub(super) struct Rejection {
    pub code: &'static str,
    pub retryable: bool,
}

impl Rejection {
    pub const fn new(code: &'static str) -> Self {
        Self {
            code,
            retryable: false,
        }
    }

    pub const fn busy() -> Self {
        Self {
            code: "busy",
            retryable: true,
        }
    }
}

#[derive(Serialize)]
pub(super) struct Metadata {
    pub size: u64,
    pub offset: u64,
    pub length: u64,
    pub etag: String,
    pub mime: &'static str,
}

pub(super) struct Reader {
    file: AssetReader,
    span: Range<u64>,
    _permit: OwnedSemaphorePermit,
}

impl Reader {
    pub(super) fn open(
        execution: &ExecutionService,
        app: &SessionSender,
        request: Open,
        permit: OwnedSemaphorePermit,
    ) -> Result<(Self, Metadata), Rejection> {
        if !app.read_is_live() {
            return Err(Rejection::new("scope_ended"));
        }
        let file = execution
            .open_asset(request.locator)
            .map_err(|error| Rejection {
                code: match error.code() {
                    "conflict" | "stale_version" => "asset_changed",
                    code => code,
                },
                retryable: error.retryable(),
            })?;
        let size = file.size();
        let etag = file.etag();
        if request
            .etag
            .as_ref()
            .is_some_and(|expected| *expected != etag)
        {
            return Err(Rejection::new("asset_changed"));
        }
        let span = match &request.range {
            None => 0..size,
            Some(range) => range.start..range.end.unwrap_or(size).min(size),
        };
        if request.range.is_some() && span.is_empty() {
            return Err(Rejection::new("range_not_satisfiable"));
        }
        let metadata = Metadata {
            size,
            offset: span.start,
            length: span.end - span.start,
            etag,
            mime: file.mime(),
        };
        Ok((
            Self {
                file,
                span,
                _permit: permit,
            },
            metadata,
        ))
    }

    pub(super) fn complete(&self) -> bool {
        self.span.is_empty()
    }

    pub(super) fn read(mut self, app: &SessionSender) -> Result<Part, Rejection> {
        if !app.read_is_live() {
            return Err(Rejection::new("scope_ended"));
        }
        let offset = self.span.start;
        let length = (self.span.end - offset).min(DATA_MAX as u64);
        let bytes = self
            .file
            .read_at(offset, length as usize)
            .map_err(|_| Rejection::new("asset_changed"))?;
        self.span.start += length;
        Ok(Part {
            reader: self,
            offset,
            bytes,
        })
    }
}

pub(super) struct Part {
    pub reader: Reader,
    pub offset: u64,
    pub bytes: Vec<u8>,
}

pub(super) enum State {
    Opening,
    Ready(Box<Reader>),
    /// A credit also covers the chunk after disk work returns, until the
    /// writer hands its encrypted frame to the channel.
    Reading,
}

pub(super) struct Transfer {
    pub state: State,
    pub activity: Instant,
    credit: u8,
}

impl Transfer {
    pub(super) fn new(credit: u8) -> Option<Self> {
        (credit <= CREDIT_MAX).then(|| Self {
            state: State::Opening,
            activity: Instant::now(),
            credit,
        })
    }

    pub(super) fn add_credit(&mut self, count: u8) -> Option<()> {
        let credit = self.credit.checked_add(count)?;
        let reserved = u8::from(matches!(self.state, State::Reading));
        if count == 0 || credit.checked_add(reserved)? > CREDIT_MAX {
            return None;
        }
        self.credit = credit;
        self.activity = Instant::now();
        Some(())
    }

    pub(super) fn can_read(&self) -> bool {
        self.credit > 0 && matches!(self.state, State::Ready(_))
    }

    pub(super) fn take_reader(&mut self) -> Option<Box<Reader>> {
        if !self.can_read() {
            return None;
        }
        let State::Ready(reader) = std::mem::replace(&mut self.state, State::Reading) else {
            unreachable!("checked read state")
        };
        self.credit -= 1;
        Some(reader)
    }

    pub(super) fn ready(&mut self, reader: Box<Reader>) {
        self.activity = Instant::now();
        self.state = State::Ready(reader);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn granting_credit_counts_the_reserved_frame() {
        let mut transfer = Transfer::new(CREDIT_MAX - 2).unwrap();
        transfer.state = State::Reading;
        assert!(transfer.add_credit(2).is_none());
        assert!(transfer.add_credit(1).is_some());
        assert!(transfer.add_credit(1).is_none());
        transfer.state = State::Opening;
        assert!(transfer.add_credit(1).is_some());
        assert!(transfer.add_credit(1).is_none());
    }
}
