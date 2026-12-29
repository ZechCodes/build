//! Project native child sessions without granting them the parent’s Build identity.

use std::collections::{HashMap, HashSet, VecDeque};
use std::time::{Duration, Instant};

use crate::harness::surfaces::{
    bounded_optional, SurfaceAgent, PROVIDER_TOKEN_LIMIT, TERMINAL_EXECUTION_ITEM_LIMIT,
};

use super::chat::{Model, Session};
use super::client::{valid_id, Client};
use super::events::Event;
use super::Error;

const MAX_SESSION_PAGES: usize = 32;
const MAX_ANCESTOR_DEPTH: usize = 32;
const HISTORY_REFRESH: Duration = Duration::from_secs(30);

#[derive(Default)]
pub(super) struct ChildSessions {
    parents: HashMap<String, String>,
    running: Vec<String>,
    last_active: HashSet<String>,
    last_read: Option<Instant>,
}

impl ChildSessions {
    pub(super) fn observes(&self, root: &str, event: &Event) -> bool {
        let related = |id: &str| self.parents.contains_key(id);
        match event.kind.as_str() {
            "session.created" => event.data["parentID"]
                .as_str()
                .is_some_and(|id| id == root || related(id)),
            "session.execution.started"
            | "session.execution.succeeded"
            | "session.execution.failed"
            | "session.execution.interrupted"
            | "session.idle" => event.data["sessionID"].as_str().is_some_and(related),
            _ => false,
        }
    }

    pub(super) async fn refresh(
        &mut self,
        client: &Client,
        root: &str,
        force: bool,
    ) -> Result<Option<Vec<SurfaceAgent>>, Error> {
        let mut active = client.active_sessions().await?;
        active.remove(root);
        if !force
            && self.last_active == active
            && self
                .last_read
                .is_some_and(|time| time.elapsed() < HISTORY_REFRESH)
        {
            return Ok(None);
        }
        let sessions = read_worktree(client, root, &active).await?;
        let descendants = descendants(root, client.directory(), sessions);
        self.running = descendants
            .iter()
            .filter(|session| active.contains(&session.id))
            .map(|session| session.id.clone())
            .collect();
        self.parents = descendants
            .iter()
            .filter_map(|session| Some((session.id.clone(), session.parent_id.clone()?)))
            .collect();
        self.last_active = active;
        self.last_read = Some(Instant::now());
        Ok(Some(surfaces(descendants, &self.last_active)))
    }

    pub(super) fn running(&self) -> &[String] {
        &self.running
    }

    /// Interrupt leaves before their ancestors. OpenCode may wake an ancestor
    /// as soon as it receives the child’s interrupted result.
    pub(super) fn stop_targets(&self, root: &str) -> Vec<&str> {
        let mut targets = HashMap::new();
        for running in &self.running {
            let mut id = running.as_str();
            let mut depth = 0;
            while let Some(parent) = self.parents.get(id) {
                depth += 1;
                id = parent;
            }
            let mut id = running.as_str();
            while id != root {
                let Some(parent) = self.parents.get(id) else {
                    break;
                };
                targets.insert(id, depth);
                depth -= 1;
                id = parent;
            }
        }
        let mut targets = targets.into_iter().collect::<Vec<_>>();
        targets
            .sort_unstable_by(|left, right| right.1.cmp(&left.1).then_with(|| left.0.cmp(right.0)));
        targets.into_iter().map(|(id, _)| id).collect()
    }
}

async fn read_worktree(
    client: &Client,
    root: &str,
    active: &HashSet<String>,
) -> Result<Vec<Session>, Error> {
    let mut sessions = Vec::new();
    let mut cursor = None;
    let mut seen = HashSet::new();
    for _ in 0..MAX_SESSION_PAGES {
        let mut page = client.worktree_sessions(cursor.as_deref()).await?;
        cursor = page.next_cursor();
        sessions.extend(page.data);
        let Some(next) = cursor.as_ref() else {
            return Ok(sessions);
        };
        if !seen.insert(next.clone()) {
            return Err(Error::Request);
        }
    }
    // Keep history bounded on old checkouts. Running sessions still need
    // their full verified ancestry, even if a parent predates this window.
    let mut recent: HashMap<_, _> = sessions
        .into_iter()
        .map(|session| (session.id.clone(), session))
        .collect();
    for id in active {
        read_ancestors(client, root, id, &mut recent).await?;
    }
    Ok(recent.into_values().collect())
}

async fn read_ancestors(
    client: &Client,
    root: &str,
    active: &str,
    sessions: &mut HashMap<String, Session>,
) -> Result<(), Error> {
    let mut id = active.to_owned();
    for _ in 0..MAX_ANCESTOR_DEPTH {
        if id == root || !valid_id(&id, "ses_") {
            break;
        }
        if !sessions.contains_key(&id) {
            let Some(session) = client.session(&id).await? else {
                break;
            };
            if session.id != id || session.location.directory != client.directory() {
                break;
            }
            sessions.insert(id.clone(), session);
        }
        let Some(parent) = sessions
            .get(&id)
            .and_then(|session| session.parent_id.clone())
        else {
            break;
        };
        id = parent;
    }
    Ok(())
}

fn descendants(root: &str, directory: &str, sessions: Vec<Session>) -> Vec<Session> {
    let mut by_parent: HashMap<String, Vec<Session>> = HashMap::new();
    for session in sessions {
        if session.location.directory == directory && valid_id(&session.id, "ses_") {
            if let Some(parent) = &session.parent_id {
                by_parent.entry(parent.clone()).or_default().push(session);
            }
        }
    }
    let mut queue = VecDeque::from([root.to_owned()]);
    let mut seen = HashSet::from([root.to_owned()]);
    let mut found = Vec::new();
    while let Some(parent) = queue.pop_front() {
        for child in by_parent.remove(&parent).into_iter().flatten() {
            if seen.insert(child.id.clone()) {
                queue.push_back(child.id.clone());
                found.push(child);
            }
        }
    }
    found
}

fn surfaces(sessions: Vec<Session>, active: &HashSet<String>) -> Vec<SurfaceAgent> {
    let mut rows = sessions
        .into_iter()
        .map(|session| {
            let running = active.contains(&session.id);
            surface(session, running)
        })
        .collect::<Vec<_>>();
    rows.sort_unstable_by(|left, right| {
        right
            .started_at
            .cmp(&left.started_at)
            .then_with(|| left.id.cmp(&right.id))
    });
    let mut finished = 0;
    rows.retain(|row| {
        if row.is_finished() {
            finished += 1;
        }
        finished <= TERMINAL_EXECUTION_ITEM_LIMIT || !row.is_finished()
    });
    rows
}

fn surface(session: Session, running: bool) -> SurfaceAgent {
    let state = match (running, session.outcome.as_deref()) {
        (true, _) => "running",
        (false, Some("succeeded")) => "done",
        (false, Some("failed" | "interrupted")) => "failed",
        (false, _) => "queued",
    };
    let started_at = session.time.busy.or(session.time.created);
    let duration_ms = matches!(state, "done" | "failed")
        .then(|| session.time.idle?.checked_sub(started_at?))
        .flatten();
    let label = bounded_text(session.agent).unwrap_or_else(|| "OpenCode sub-agent".into());
    let description = bounded_text(session.title);
    SurfaceAgent {
        id: session.id,
        label,
        description,
        model: bounded_text(session.model.as_ref().map(Model::exact_id)),
        reasoning_effort: bounded_text(session.model.and_then(|model| model.variant)),
        state: Some(state.into()),
        started_at,
        duration_ms,
        tokens: Some(session.tokens.context()).filter(|tokens| *tokens > 0),
        ..SurfaceAgent::default()
    }
}

fn bounded_text(value: Option<String>) -> Option<String> {
    bounded_optional(value, PROVIDER_TOKEN_LIMIT)
        .0
        .filter(|text| !text.trim().is_empty())
}
