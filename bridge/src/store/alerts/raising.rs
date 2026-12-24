//! What turns a stored message or comment into an alert, and a stored option
//! reply into its answer. The write that stores one records the other.

use super::super::StoreError;
use super::{close, conditions, load, notices, raise, venue, NewAlert};
use crate::agent::Agent;
use crate::alert::{
    AlertDraft, AlertKind, AlertResolution, AlertSource, AlertState, CheckedAlertDraft,
};
use crate::thread::{MessageOptionDraft, ThreadItem, ThreadMessage};
use crate::tracker::{Actor, TaskComment};
use rusqlite::{OptionalExtension, Transaction};

/// The alert a comment carries. One read back from before alerts has only the
/// mark that it asked.
fn comment_draft(comment: &TaskComment) -> Option<CheckedAlertDraft> {
    comment.author.agent_id()?;
    match &comment.raises {
        Some(raised) => attached(raised, &comment.body),
        None if comment.mentions_user => draft(AlertKind::Ask, Vec::new(), &comment.body),
        None => None,
    }
}

/// The alert a posted message carries. One read back from before alerts asks
/// by the options it suggested.
fn message_draft(message: &ThreadMessage) -> Option<CheckedAlertDraft> {
    if let Some(raised) = &message.raises {
        return attached(raised, &message.body);
    }
    if !message.offers_a_choice() {
        return None;
    }
    let mut asked = draft(AlertKind::Ask, option_drafts(message), &message.body)?;
    // The ids the message was stored with are the ones a reply names.
    asked.options = message.options.clone();
    Some(asked)
}

fn option_drafts(message: &ThreadMessage) -> Vec<MessageOptionDraft> {
    let drafts = message.options.iter().map(|option| MessageOptionDraft {
        label: option.label.clone(),
        message: option.message.clone(),
    });
    drafts.collect()
}

/// A draft its sending tool checked against the same words. With nothing to
/// take a line from it still raises.
fn attached(raised: &AlertDraft, body: &str) -> Option<CheckedAlertDraft> {
    match raised.checked(body) {
        Ok(checked) => Some(checked),
        Err(_) => draft(raised.kind, raised.options.clone(), body),
    }
}

/// A comment or message that says nothing still asks, so it gets a line.
fn draft(
    kind: AlertKind,
    options: Vec<MessageOptionDraft>,
    body: &str,
) -> Option<CheckedAlertDraft> {
    let said_nothing = body.trim().is_empty();
    AlertDraft {
        kind,
        text: said_nothing.then(|| "Attachment".into()),
        options,
        multi_select: None,
    }
    .checked(body)
    .ok()
}

pub(in crate::store) fn comment_alert_id(comment_id: &str) -> String {
    format!("al-{comment_id}")
}

/// Named by the thread, not only its agent: a conversation that is reset
/// numbers its messages from one again.
pub(crate) fn message_alert_id(thread_id: &str, message_id: &str) -> String {
    let thread = thread_id.strip_prefix("thread:").unwrap_or(thread_id);
    format!("al-{thread}-{message_id}")
}

pub(in crate::store) fn comment_inserted(
    tx: &Transaction<'_>,
    comment: &TaskComment,
) -> Result<(), StoreError> {
    let Some(draft) = comment_draft(comment) else {
        return Ok(());
    };
    let task: Option<(String, i64)> = tx
        .prepare_cached("SELECT project_key,number FROM tracker_tasks WHERE id=?1")?
        .query_row([&comment.task_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;
    let Some((project_path, number)) = task else {
        return Ok(());
    };
    raise(
        tx,
        NewAlert {
            id: comment_alert_id(&comment.id),
            source: AlertSource::Task {
                task_id: comment.task_id.clone(),
                number: number as u64,
                comment_id: Some(comment.id.clone()),
            },
            project_path,
            thread_id: None,
            raised_by: comment.author.clone(),
            draft,
            body: Some(comment.body.clone()),
            assigned_to_user: false,
            created_at: comment.created_at.clone(),
        },
    )
}

/// A message or event joined `agent`'s thread.
pub(in crate::store) fn item_inserted(
    tx: &Transaction<'_>,
    owner_id: &str,
    agent: &Agent,
    item: &ThreadItem,
) -> Result<(), StoreError> {
    let message = match item {
        ThreadItem::Message(message) => message,
        ThreadItem::Event(event) => {
            return conditions::event_inserted(tx, owner_id, &agent.id, event)
        }
    };
    for receipt in &message.settles_alert_notices {
        notices::delivered(tx, receipt, &agent.id)?;
    }
    if let Some(offer) = &message.answers_options_of {
        return option_reply_inserted(tx, agent, offer, message);
    }
    match message_draft(message) {
        Some(draft) => raise(tx, message_alert(tx, owner_id, agent, message, draft)?),
        None => Ok(()),
    }
}

fn message_alert(
    tx: &Transaction<'_>,
    owner_id: &str,
    agent: &Agent,
    message: &ThreadMessage,
    draft: CheckedAlertDraft,
) -> Result<NewAlert, StoreError> {
    Ok(NewAlert {
        id: message_alert_id(&agent.thread.id, &message.id),
        source: AlertSource::Agent {
            entity_id: owner_id.into(),
            agent_id: agent.id.clone(),
            message_id: Some(message.id.clone()),
        },
        project_path: venue::project_path(tx, owner_id)?,
        thread_id: Some(agent.thread.id.clone()),
        raised_by: Actor::Agent {
            agent_id: agent.id.clone(),
        },
        draft,
        body: Some(message.body.clone()),
        assigned_to_user: false,
        created_at: message.created_at.clone(),
    })
}

/// The reply is itself what the raiser is told, so it queues no notice.
fn option_reply_inserted(
    tx: &Transaction<'_>,
    agent: &Agent,
    offer: &str,
    reply: &ThreadMessage,
) -> Result<(), StoreError> {
    let option_ids = agent.thread.items.iter().find_map(|item| match item {
        ThreadItem::Message(message) if message.id == offer => {
            Some(message.selected_options.clone())
        }
        _ => None,
    });
    offer_answered(
        tx,
        &agent.thread.id,
        offer,
        option_ids.unwrap_or_default(),
        reply,
    )
}

/// The user's `reply` chose `option_ids`, or none of them, from an offer.
pub(super) fn offer_answered(
    tx: &Transaction<'_>,
    thread_id: &str,
    offer: &str,
    option_ids: Vec<String>,
    reply: &ThreadMessage,
) -> Result<(), StoreError> {
    let Some(mut row) = load(tx, &message_alert_id(thread_id, offer))? else {
        return Ok(());
    };
    if !row.is_open() {
        return Ok(());
    }
    let text = option_ids.is_empty().then(|| reply.body.clone());
    close(
        tx,
        &mut row,
        AlertState::Answered,
        AlertResolution {
            by: Actor::User,
            at: reply.created_at.clone(),
            option_ids,
            text,
            reason: None,
        },
    )
}
