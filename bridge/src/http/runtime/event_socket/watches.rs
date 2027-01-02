use std::sync::{atomic::Ordering, Arc};

use axum::{
    body::Body,
    extract::{Path, State},
    http::{header, request::Parts, Request, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{json, Value};

use crate::{
    application_events::watch::{valid_id, Install, Target, WatchError},
    execution::{
        session::{DeliveryError, EncodedEvent, EventBinding, ReplySink, RequestContext},
        CallContext, Invocation,
    },
    http::{listener::OutputAuthority, stream_slot::StreamError},
};

use super::super::{
    api_refusal, auth_refusal, bearer, body_refusal, exact_header, refusal, resource_session_id,
    resume_resource_opening,
    subscriptions::{stream_refusal, subscription_header},
    HttpResult, HttpState, ResourceOpening,
};
use super::{invalid, overloaded, session_refusal, unauthorized, unavailable, EventSocket};

pub(in crate::http::runtime) const CLIENT_PATH: &str = "/v2/session/client";
pub(in crate::http::runtime) const WATCH_PATH: &str = "/v2/subscriptions/{id}";
const MAX_BODY: usize = 4096;

pub(in crate::http::runtime) async fn register(
    State(state): State<HttpState>,
    request: Request<Body>,
) -> Response {
    Client::register(&state, request)
        .await
        .unwrap_or_else(|error| *error)
}

pub(in crate::http::runtime) async fn put(
    Path(id): Path<String>,
    State(state): State<HttpState>,
    request: Request<Body>,
) -> Response {
    Client::put(&state, &id, request)
        .await
        .unwrap_or_else(|error| *error)
}

pub(in crate::http::runtime) async fn delete(
    Path(id): Path<String>,
    State(state): State<HttpState>,
    request: Request<Body>,
) -> Response {
    Client::delete(&state, &id, request)
        .await
        .unwrap_or_else(|error| *error)
}

struct Client {
    opening: ResourceOpening,
    binding: EventBinding,
    handle: String,
    socket: Arc<EventSocket>,
    output: OutputAuthority,
}

impl Client {
    async fn open(state: &HttpState, request: &Parts) -> HttpResult<Self> {
        if !state.accepting.load(Ordering::Acquire) {
            return Err(unavailable());
        }
        if request.uri.query().is_some() {
            return Err(invalid());
        }
        let bearer = bearer(&request.headers).ok_or_else(unauthorized)?;
        let session_id = resource_session_id(&request.headers)?;
        let authority = state
            .verify_bearer(bearer, session_id, &request.extensions)
            .await
            .map_err(auth_refusal)?;
        authority
            .ensure_scope("bridge:read")
            .map_err(auth_refusal)?;
        let opening =
            resume_resource_opening(state, session_id, &authority).map_err(session_refusal)?;
        let handle = subscription_header(&request.headers)?
            .ok_or_else(|| stream_refusal(StreamError::Required))?;
        let stream = opening
            .streams
            .binding(Some(handle))
            .map_err(stream_refusal)?;
        if !stream.binding.is_live() {
            return Err(stream_refusal(StreamError::Replaced));
        }
        let socket = stream
            .event_socket()
            .cloned()
            .ok_or_else(|| stream_refusal(StreamError::Replaced))?;
        let output = request
            .extensions
            .get::<OutputAuthority>()
            .cloned()
            .ok_or_else(unavailable)?;
        Ok(Self {
            opening,
            binding: stream.binding,
            handle: handle.to_owned(),
            socket,
            output,
        })
    }

    async fn body(&self, body: Body) -> HttpResult<Value> {
        let deadline = self
            .opening
            .authorization
            .deadline()
            .ok_or_else(unauthorized)?;
        crate::http::body::read_json_authorized(body, MAX_BODY, deadline, || {
            self.opening.authorization.is_valid() && self.binding.is_live()
        })
        .await
        .map_err(|error| body_refusal(error).into())
    }

    async fn mutation(&self) -> HttpResult<tokio::sync::MutexGuard<'_, ()>> {
        let deadline = self
            .opening
            .authorization
            .deadline()
            .ok_or_else(unauthorized)?;
        let held = tokio::time::timeout_at(deadline, self.socket.mutations.lock())
            .await
            .map_err(|_| unauthorized())?;
        if !self.opening.authorization.is_valid() {
            return Err(unauthorized());
        }
        if !self.binding.is_live() {
            return Err(stream_refusal(StreamError::Replaced));
        }
        Ok(held)
    }

    async fn register(state: &HttpState, request: Request<Body>) -> HttpResult<Response> {
        let (parts, body) = request.into_parts();
        let client = Self::open(state, &parts).await?;
        let body = client.body(body).await?;
        let (context, reply) = client.call_admission(state)?;
        let mut result = Self::call(state, context, reply, "session.hello", &body).await?;
        let greeting = result.as_object_mut().ok_or_else(unavailable)?;
        greeting.insert("binding".into(), json!(client.handle));
        client.socket.registered.store(true, Ordering::Release);
        Ok(client.json(StatusCode::OK, &result))
    }

    async fn put(state: &HttpState, id: &str, request: Request<Body>) -> HttpResult<Response> {
        if !valid_id(id) {
            return Err(invalid());
        }
        let create_only = match exact_header(request.headers(), "If-None-Match") {
            Ok(Some("*")) => true,
            Ok(None) => false,
            _ => return Err(invalid()),
        };
        let (parts, body) = request.into_parts();
        let client = Self::open(state, &parts).await?;
        let body = client.body(body).await?;
        let target: Target = serde_json::from_value(body).map_err(|_| invalid())?;
        if !target.is_valid() {
            return Err(invalid());
        }
        #[cfg(test)]
        if let Some(gate) = state.event_watch_reply.lock().unwrap().as_ref() {
            gate.entering.notify_one();
        }
        let _mutation = client.mutation().await?;
        if !client.socket.registered.load(Ordering::Acquire) {
            return Err(refusal(StatusCode::CONFLICT, "client_required").into());
        }
        if create_only && client.socket.watches.contains(id) {
            return Err(refusal(StatusCode::PRECONDITION_FAILED, "subscription_exists").into());
        }
        let entity = target
            .owner(&state.execution)
            .map_err(|_| Box::new(refusal(StatusCode::NOT_FOUND, "not_found")))?;
        let status = match client
            .socket
            .watches
            .begin(id, target.clone(), entity.clone())
        {
            Ok(Install::New(token)) => {
                client
                    .install(state, id, &target, &token, entity.as_deref())
                    .await?;
                StatusCode::CREATED
            }
            Ok(Install::Existing) => StatusCode::OK,
            Err(WatchError::Conflict) => {
                return Err(refusal(StatusCode::CONFLICT, "subscription_conflict").into())
            }
            Err(WatchError::Full) => return Err(overloaded()),
        };
        #[cfg(test)]
        {
            let gate = state.event_watch_reply.lock().unwrap().clone();
            if let Some(gate) = gate {
                gate.installed.notify_one();
                gate.release.notified().await;
            }
        }
        let mut response = client.json(status, &json!({"id": id, "read": target.resource()}));
        response.headers_mut().insert(
            header::LOCATION,
            format!("/v2/subscriptions/{id}")
                .parse()
                .expect("validated watch id"),
        );
        Ok(response)
    }

    async fn install(
        &self,
        state: &HttpState,
        id: &str,
        target: &Target,
        token: &str,
        entity: Option<&str>,
    ) -> HttpResult<()> {
        let mut registration = Registration {
            socket: &self.socket,
            binding: &self.binding,
            settled: false,
        };
        let result = self.subscribe(state, id, target, token, entity).await;
        if result.is_ok() {
            self.socket.watches.confirm(id);
        } else {
            self.socket.remove_watch(id);
        }
        registration.settled = true;
        result
    }

    async fn subscribe(
        &self,
        state: &HttpState,
        id: &str,
        target: &Target,
        token: &str,
        entity: Option<&str>,
    ) -> HttpResult<()> {
        let args = target.subscribe(token, entity);
        let Some(bus) = state.execution.event_bus() else {
            let (context, reply) = self.call_admission(state)?;
            return Self::call(state, context, reply, "changes.subscribe", &args)
                .await
                .map(|_| ());
        };
        let source = bus.clone();
        let event_target = target.clone();
        let entity = entity.map(str::to_owned);
        let database = self.socket.database.clone();
        let read = state.execution.event_views();
        let watch = id.to_owned();
        let (projection, tip) = tokio::task::spawn_blocking(move || {
            let tip = match (&event_target, entity.as_deref()) {
                (Target::Thread { thread_id, .. }, Some(owner)) => {
                    source.initial_thread_tip(owner, thread_id)
                }
                _ => None,
            };
            let projection = crate::application_events::rtc::Projection::new(
                watch,
                event_target,
                entity,
                database,
                read,
            );
            (projection, tip)
        })
        .await
        .map_err(|_| unavailable())?;
        let spec = serde_json::from_value(args).map_err(|_| invalid())?;
        let spec = crate::api::v1::changes::prepare_subscription(spec).map_err(api_refusal)?;
        let sink = Arc::new(WatchReply(std::sync::Mutex::new(None)));
        let context = state
            .execution
            .sessions()
            .request_authorized(
                &self.opening.session,
                sink,
                Some(&self.binding),
                self.opening.authorization.clone(),
            )
            .map_err(session_refusal)?;
        let sender = CallContext::from_request(&context);
        bus.subscribe_projection(&sender, spec, Some(projection), tip)
            .map_err(api_refusal)?;
        Ok(())
    }

    async fn delete(state: &HttpState, id: &str, request: Request<Body>) -> HttpResult<Response> {
        if !valid_id(id) {
            return Err(invalid());
        }
        let (parts, _) = request.into_parts();
        let client = Self::open(state, &parts).await?;
        let _mutation = client.mutation().await?;
        if !client.socket.watches.contains(id) {
            return Ok(StatusCode::NO_CONTENT.into_response());
        }
        let (context, reply) = client.call_admission(state)?;
        let token = client
            .opening
            .session
            .opening()
            .while_open(|| client.socket.remove_watch(id))
            .flatten();
        if let Some(token) = token {
            let mut registration = Registration {
                socket: &client.socket,
                binding: &client.binding,
                settled: false,
            };
            Self::call(
                state,
                context,
                reply,
                "changes.unsubscribe",
                &json!({"subscription_id": token}),
            )
            .await?;
            registration.settled = true;
        }
        Ok(StatusCode::NO_CONTENT.into_response())
    }

    fn call_admission(
        &self,
        state: &HttpState,
    ) -> HttpResult<(RequestContext, tokio::sync::oneshot::Receiver<EncodedEvent>)> {
        let (send, receive) = tokio::sync::oneshot::channel();
        let sink = Arc::new(WatchReply(std::sync::Mutex::new(Some(send))));
        let context = state
            .execution
            .sessions()
            .request_authorized(
                &self.opening.session,
                sink,
                Some(&self.binding),
                self.opening.authorization.clone(),
            )
            .map_err(session_refusal)?;
        Ok((context, receive))
    }

    async fn call(
        state: &HttpState,
        context: RequestContext,
        receive: tokio::sync::oneshot::Receiver<EncodedEvent>,
        method: &str,
        args: &Value,
    ) -> HttpResult<Value> {
        let invocation = Invocation::decode(method, args).map_err(api_refusal)?;
        let mut call = state
            .execution
            .submit(context, invocation)
            .await
            .map_err(|_| unavailable())?;
        call.reply().await.map_err(|_| unauthorized())?;
        let reply = receive
            .await
            .ok()
            .filter(EncodedEvent::is_live)
            .ok_or_else(unauthorized)?;
        let payload = reply.payload();
        if let Some(result) = payload.get("result") {
            return Ok(result.clone());
        }
        match payload["error"]["code"].as_str() {
            Some("invalid_params") => Err(invalid()),
            Some("busy") => Err(overloaded()),
            _ => Err(unavailable()),
        }
    }

    fn json(&self, status: StatusCode, value: &Value) -> Response {
        let authorization = self.opening.authorization.clone();
        let deadline = authorization
            .deadline()
            .unwrap_or_else(tokio::time::Instant::now);
        let binding = self.binding.clone();
        let ticket = self.output.bind(
            Arc::new(move || authorization.is_valid() && binding.is_current()),
            Arc::new(move || deadline),
            self.opening.session.opening().clone(),
        );
        let body = crate::http::body::authority_bytes(
            serde_json::to_vec(value).expect("watch reply is JSON"),
            ticket,
        );
        (
            status,
            [
                (header::CONTENT_TYPE, "application/json"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            Body::from(body),
        )
            .into_response()
    }
}

struct WatchReply(std::sync::Mutex<Option<tokio::sync::oneshot::Sender<EncodedEvent>>>);

impl ReplySink for WatchReply {
    fn try_send(&self, event: EncodedEvent) -> Result<(), DeliveryError> {
        self.0
            .lock()
            .unwrap()
            .take()
            .ok_or(DeliveryError::Closed)?
            .send(event)
            .map_err(|_| DeliveryError::Closed)
    }
}

/// If the PUT or DELETE is canceled mid-dispatch, close the binding. The
/// caller cannot know whether the change interest was installed or removed.
struct Registration<'a> {
    socket: &'a EventSocket,
    binding: &'a EventBinding,
    settled: bool,
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        if !self.settled {
            self.binding.close();
            self.socket.close();
        }
    }
}
