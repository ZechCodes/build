use serde_json::{json, Value};

use crate::{
    api::v2::{
        threads::{Changes, Identity, ListMessages, Seek, Selection},
        Error,
    },
    store::ReadTransaction,
    thread::ThreadItem,
};

pub(crate) fn page(
    read: &ReadTransaction<'_>,
    request: &ListMessages,
    agent: &str,
    generation: u64,
) -> Result<Value, Error> {
    let database = read.journal_incarnation().map_err(Error::store)?;
    let identity = Identity {
        database: &database,
        thread: &request.thread,
        generation,
    };
    let head = read.thread_last_sequence(agent).map_err(Error::store)?;
    let floor = read
        .thread_retention_boundary(agent)
        .map_err(Error::store)?
        .filter(|boundary| boundary.thread_id == request.thread)
        .map_or(0, |boundary| {
            boundary.history_start_sequence.saturating_sub(1)
        });
    let seek = position(&request.selection, identity, head, floor)?;
    let mut rows = read
        .v2_message_rows(agent, &seek, request.limit + 1)
        .map_err(Error::store)?;
    let more = rows.len() > request.limit;
    rows.truncate(request.limit);
    let next = if more {
        rows.last()
            .map(|last| identity.encode(continuation(&seek, last)))
    } else {
        None
    };
    let change_cursor = match (&request.selection, &seek) {
        (Selection::Tail, _) => Some(identity.encode(Seek::Change { after: head })),
        (_, Seek::ChangePage { through, .. }) if !more => {
            Some(identity.encode(Seek::Change { after: *through }))
        }
        _ => None,
    };
    rows.sort_by_key(ThreadItem::sequence);
    let mut changes = Changes::messages(&rows);
    if !matches!(seek, Seek::ChangePage { .. }) {
        changes.removed.clear();
    }
    Ok(json!({
        "items": changes.items,
        "removed": changes.removed,
        "next_cursor": next,
        "change_cursor": change_cursor,
        "history_start_sequence": floor + 1,
        "thread_generation_revision": generation,
    }))
}

fn position(
    selection: &Selection,
    identity: Identity<'_>,
    head: u64,
    floor: u64,
) -> Result<Seek, Error> {
    let seek = match selection {
        Selection::Tail => Seek::HistoryBefore {
            before: i64::MAX as u64,
        },
        Selection::Before(before) => Seek::HistoryBefore { before: *before },
        Selection::After(after) => Seek::HistoryAfter { after: *after },
        Selection::Cursor(raw) => identity.decode(raw, false)?,
        Selection::ChangedSince(raw) => {
            let Seek::Change { after } = identity.decode(raw, true)? else {
                return Err(Error::InvalidCursor);
            };
            Seek::ChangePage {
                since: after,
                after,
                through: head,
            }
        }
    };
    match seek {
        Seek::ChangePage {
            since,
            after,
            through,
        } if since > after || after > through || through > head => Err(Error::InvalidCursor),
        Seek::ChangePage { since, .. } if since < floor => Err(Error::CursorExpired),
        Seek::HistoryBefore { before } if before > i64::MAX as u64 => Err(Error::InvalidCursor),
        Seek::HistoryAfter { after } if after > i64::MAX as u64 => Err(Error::InvalidCursor),
        _ => Ok(seek),
    }
}

fn continuation(seek: &Seek, last: &ThreadItem) -> Seek {
    match *seek {
        Seek::HistoryBefore { .. } => Seek::HistoryBefore {
            before: last.sequence(),
        },
        Seek::HistoryAfter { .. } => Seek::HistoryAfter {
            after: last.sequence(),
        },
        Seek::ChangePage { since, through, .. } => Seek::ChangePage {
            since,
            through,
            after: last.latest_sequence(),
        },
        Seek::Change { .. } => unreachable!("only pages have a continuation"),
    }
}
