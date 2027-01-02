//! Bind v2 event registrations to the authenticated RTC app carrier.

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};

use axum::http::{HeaderMap, StatusCode};
use serde_json::{json, Value};

use crate::{
    api::v2::{Error, RequestId, Response},
    changes::{ChangeBus, KindNames, SubscriptionSpec},
    execution::{CallContext, ExecutionService},
};

use super::{
    views::{ReadSnapshot, ReadView, Snapshot},
    watch::{valid_id, Install, Target, WatchError, Watches},
};

pub(crate) const CAPABILITY: &str = "v2.events";

type Scope = (u64, Option<u64>);

#[derive(Default)]
pub(crate) struct Bindings(Mutex<HashMap<Scope, Arc<Binding>>>);

struct Binding {
    handle: String,
    database: String,
    carried_data: bool,
    live: Arc<dyn Fn() -> bool + Send + Sync>,
    registered: AtomicBool,
    watches: Watches,
}

#[derive(Clone)]
pub(crate) struct Projection {
    id: String,
    target: Target,
    entity: Option<String>,
    database: Option<String>,
    snapshot: Option<Arc<LiveView>>,
}

struct LiveView {
    read: ReadView,
    previous: Mutex<Option<Arc<Snapshot>>>,
}

// A batch shares only the public view from the same reader and database.
// Each watch retains its own predecessor and receives a separately fenced send.
type ReadKey<'a> = (*const (), &'a str, &'a str);

#[derive(Default)]
pub(crate) struct BatchViews<'a>(HashMap<ReadKey<'a>, Option<ReadSnapshot>>);

impl<'a> BatchViews<'a> {
    fn current(
        &mut self,
        read: &'a ReadView,
        database: &'a str,
        target: &'a Target,
    ) -> Option<Arc<Snapshot>> {
        let Target::Task { task_id } = target else {
            return read(target)?.current();
        };
        let key = (Arc::as_ptr(read).cast::<()>(), database, task_id.as_str());
        self.0
            .entry(key)
            .or_insert_with(|| read(target))
            .as_ref()?
            .current()
    }
}

impl Projection {
    pub(crate) fn new(
        id: String,
        target: Target,
        entity: Option<String>,
        database: Option<String>,
        read: Option<ReadView>,
    ) -> Self {
        let snapshot = read
            .filter(|_| {
                database.is_some() && matches!(target, Target::Task { .. } | Target::Agent { .. })
            })
            .map(|read| {
                let previous = Mutex::new(read(&target).and_then(|view| view.current()));
                Arc::new(LiveView { read, previous })
            });
        Self {
            id,
            target,
            entity,
            database,
            snapshot,
        }
    }

    pub(crate) fn prepare<'a>(
        &'a self,
        payload: &Value,
        views: &mut BatchViews<'a>,
    ) -> Option<Value> {
        let fallback = self.target.frame(
            &self.id,
            self.entity.as_deref(),
            self.database.as_deref(),
            payload,
        )?;
        let Some(snapshot) = &self.snapshot else {
            return Some(fallback.into_payload());
        };
        let database = self.database.as_deref()?;
        let Some(next) = views.current(&snapshot.read, database, &self.target) else {
            return Some(fallback.into_payload());
        };
        let mut previous = snapshot.previous.lock().unwrap();
        let delta = previous.as_ref().and_then(|before| before.delta(&next));
        let event = super::Frame::changed(&self.id, &self.target.resource(), delta);
        *previous = Some(next);
        Some(event.into_payload())
    }
}

impl Bindings {
    pub(crate) fn greet(
        &self,
        sender: &CallContext,
        database: &str,
        carried_data: bool,
    ) -> Option<Value> {
        let mut bindings = self.0.lock().unwrap();
        bindings.retain(|_, binding| (binding.live)());
        if !sender.events_are_live() {
            return None;
        }
        let scope = sender.read_scope();
        if let Some(binding) = bindings.get(&scope) {
            return Some(binding.hello());
        }
        if bindings.len() >= 1024 {
            return None;
        }
        let binding = Arc::new(Binding {
            handle: uuid::Uuid::new_v4().to_string(),
            database: database.to_owned(),
            carried_data,
            live: sender.event_liveness(),
            registered: AtomicBool::new(false),
            watches: Watches::default(),
        });
        let hello = binding.hello();
        if !sender.push(hello.clone()) {
            return None;
        }
        bindings.insert(scope, binding);
        Some(hello)
    }

    fn resolve(&self, sender: &CallContext, handle: &str) -> Result<Arc<Binding>, Error> {
        self.0
            .lock()
            .unwrap()
            .get(&sender.read_scope())
            .filter(|binding| binding.handle == handle && (binding.live)())
            .cloned()
            .ok_or(Error::StreamReplaced)
    }
}

impl Binding {
    fn hello(&self) -> Value {
        json!({"type":"hello", "binding":self.handle, "database_id":self.database, "changed_data":self.carried_data})
    }

    fn watch(
        &self,
        execution: &ExecutionService,
        bus: &ChangeBus,
        sender: &CallContext,
        request: WatchRequest<'_>,
    ) -> Result<Response, Error> {
        if !self.registered.load(Ordering::Acquire) {
            return Err(Error::StreamRequired);
        }
        let target: Target =
            serde_json::from_str(request.body).map_err(|_| Error::InvalidRequest)?;
        if !target.is_valid() {
            return Err(Error::InvalidRequest);
        }
        if request.create_only && self.watches.contains(request.watch) {
            return Err(Error::WatchExists);
        }
        let entity = target.owner(execution)?;
        let installed = self
            .watches
            .begin(request.watch, target.clone(), entity.clone());
        let status = match installed {
            Ok(Install::Existing) => StatusCode::OK,
            Ok(Install::New(token)) => {
                let projection = Projection::new(
                    request.watch.into(),
                    target.clone(),
                    entity,
                    self.carried_data.then(|| self.database.clone()),
                    execution.event_views(),
                );
                self.subscribe(bus, sender, &token, projection)?;
                StatusCode::CREATED
            }
            Err(WatchError::Conflict) => return Err(Error::WatchConflict),
            Err(WatchError::Full) => return Err(Error::Overloaded),
        };
        let mut reply = Response::ok(
            request.id,
            json!({"id":request.watch,"read":target.resource()}),
        )?;
        reply.status = status;
        reply
            .headers
            .insert("location", format!("/v2/subscriptions/{}", request.watch));
        Ok(reply)
    }

    fn subscribe(
        &self,
        bus: &ChangeBus,
        sender: &CallContext,
        token: &str,
        projection: Projection,
    ) -> Result<(), Error> {
        let target = &projection.target;
        let entity = projection.entity.as_deref();
        let spec: SubscriptionSpec<KindNames> =
            serde_json::from_value(target.subscribe(token, entity)).map_err(|_| Error::Internal)?;
        let spec = crate::api::v1::changes::prepare_subscription(spec)
            .map_err(|_| Error::InvalidRequest)?;
        let tip = match (target, entity) {
            (Target::Thread { thread_id, .. }, Some(owner)) => {
                bus.initial_thread_tip(owner, thread_id)
            }
            _ => None,
        };
        let id = projection.id.clone();
        if let Err(error) = bus.subscribe_projection(sender, spec, Some(projection), tip) {
            self.watches.remove(&id);
            return Err(if error.code() == "busy" {
                Error::Overloaded
            } else {
                Error::StreamReplaced
            });
        }
        self.watches.confirm(&id);
        Ok(())
    }
}

struct WatchRequest<'a> {
    watch: &'a str,
    body: &'a str,
    id: &'a RequestId,
    create_only: bool,
}

pub(crate) fn check_binding(
    execution: &ExecutionService,
    sender: &CallContext,
    headers: &HeaderMap,
) -> Result<(), Error> {
    if let Some(handle) = headers.get("x-build-subscription") {
        let handle = handle.to_str().map_err(|_| Error::InvalidRequest)?;
        execution
            .event_bus()
            .ok_or(Error::Unavailable)?
            .rtc_events
            .resolve(sender, handle)?;
    }
    Ok(())
}

pub(crate) fn request(
    execution: &ExecutionService,
    sender: &CallContext,
    method: &str,
    path: &str,
    headers: &HeaderMap,
    body: &str,
    id: &RequestId,
) -> Option<Result<Response, Error>> {
    if path != "/v2/session/client" && !path.starts_with("/v2/subscriptions/") {
        return None;
    }
    Some(handle_request(
        execution, sender, method, path, headers, body, id,
    ))
}

fn handle_request(
    execution: &ExecutionService,
    sender: &CallContext,
    method: &str,
    path: &str,
    headers: &HeaderMap,
    body: &str,
    id: &RequestId,
) -> Result<Response, Error> {
    if body.len() > 4096 {
        return Err(Error::InvalidRequest);
    }
    let handle = headers
        .get("x-build-subscription")
        .ok_or(Error::StreamRequired)?
        .to_str()
        .map_err(|_| Error::InvalidRequest)?;
    let bus = execution.event_bus().ok_or(Error::Unavailable)?;
    let binding = bus.rtc_events.resolve(sender, handle)?;
    if path == "/v2/session/client" {
        return register(method, body, id, &binding);
    }
    let watch = path
        .strip_prefix("/v2/subscriptions/")
        .filter(|id| valid_id(id))
        .ok_or(Error::InvalidTarget)?;
    match method {
        "PUT" => {
            let create_only = match headers.get("if-none-match") {
                Some(value) if value == "*" => true,
                None => false,
                _ => return Err(Error::InvalidRequest),
            };
            binding.watch(
                execution,
                &bus,
                sender,
                WatchRequest {
                    watch,
                    body,
                    id,
                    create_only,
                },
            )
        }
        "DELETE" if body.is_empty() => {
            if let Some(token) = binding.watches.remove(watch) {
                bus.unsubscribe_one_scoped(sender, &token);
            }
            let mut reply = Response::ok(id, Value::Null)?;
            reply.status = StatusCode::NO_CONTENT;
            Ok(reply)
        }
        "DELETE" => Err(Error::InvalidRequest),
        _ => Err(Error::MethodNotAllowed(vec!["PUT", "DELETE"])),
    }
}

fn register(
    method: &str,
    body: &str,
    id: &RequestId,
    binding: &Binding,
) -> Result<Response, Error> {
    if method != "PUT" {
        return Err(Error::MethodNotAllowed(vec!["PUT"]));
    }
    if !serde_json::from_str::<Value>(body).is_ok_and(|value| value.is_object()) {
        return Err(Error::InvalidRequest);
    }
    binding.registered.store(true, Ordering::Release);
    Response::ok(id, json!({"binding":binding.handle}))
}

#[cfg(test)]
#[path = "rtc_projection_tests.rs"]
mod projection_tests;
