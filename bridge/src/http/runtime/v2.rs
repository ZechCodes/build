//! HTTPS admission for v2. The application matcher and execution are shared.
use super::*;
use crate::api::v2::{self, Error, RequestId};
use crate::execution::CallContext;
use crate::http::{
    body::BodyError,
    limits::{BufferReservation, NotAdmitted},
    listener::{OutputAuthority, OutputTicket},
};

pub(super) async fn request(state: &HttpState, request: Request<Body>) -> Response {
    let id = match v2::request_id(request.headers()) {
        Ok(id) => id,
        Err(error) => return plain(error.respond(&RequestId::generated())),
    };
    execute(state, request, &id)
        .await
        .unwrap_or_else(|error| plain(error.respond(&id)))
}

async fn execute(
    state: &HttpState,
    request: Request<Body>,
    id: &RequestId,
) -> Result<Response, Error> {
    v2::validate_headers(request.headers())?;
    let bearer = bearer(request.headers()).ok_or(Error::Unauthorized)?;
    let session = resource_session_id(request.headers()).map_err(|_| Error::Unauthorized)?;
    let authority = state
        .verify_bearer(bearer, session, request.extensions())
        .await
        .map_err(auth_error)?;
    authority.ensure_scope("bridge:read").map_err(auth_error)?;
    let opening = resume_resource_opening(state, session, &authority).map_err(session_error)?;
    let target = request
        .uri()
        .path_and_query()
        .ok_or(Error::InvalidTarget)?
        .as_str();
    if request.uri().scheme().is_some() || request.uri().authority().is_some() {
        return Err(Error::InvalidTarget);
    }
    let mut matched = v2::match_request(request.method().as_str(), target)?;
    matched.read_headers(request.headers())?;
    authority
        .ensure_scope(matched.operation.scope)
        .map_err(auth_error)?;
    let output = request
        .extensions()
        .get::<OutputAuthority>()
        .cloned()
        .ok_or(Error::Unavailable)?;
    observe_output(state, &output);
    let max_bytes = matched.operation.response_max_bytes;
    let reservation = Arc::new(
        state
            .buffers
            .admit(
                0,
                max_bytes,
                &opening.budget,
                &authority.identity.family_id,
                output.peer_closed(),
            )
            .await
            .map_err(|error| match error {
                NotAdmitted::CallerGone => Error::InvalidRequest,
                NotAdmitted::Refused(_) => Error::Overloaded,
            })?,
    );
    let method = matched.operation.method;
    let deadline = opening
        .authorization
        .deadline()
        .ok_or(Error::Unauthorized)?;
    let body = super::super::body::read_json_authorized(request.into_body(), 0, deadline, || {
        opening.authorization.is_valid()
    })
    .await;
    match body {
        Ok(_) => v2::validate_body(method, 0)?,
        Err(BodyError::TooLarge) => v2::validate_body(method, 1)?,
        Err(BodyError::Unauthorized) => return Err(Error::Unauthorized),
        Err(_) => return Err(Error::InvalidRequest),
    }
    let context = state
        .execution
        .sessions()
        .request_authorized(
            &opening.session,
            Arc::new(UnusedReply),
            None,
            opening.authorization,
        )
        .map_err(session_error)?;
    let sender = CallContext::from_request(&context);
    let (complete, response) = tokio::sync::oneshot::channel();
    let scoped_id = RequestId::new(Some(id.as_str()))?;
    let answer = tokio::select! {
        _ = context.cancelled() => return Err(Error::Unauthorized),
        _ = output.peer_closed() => return Err(Error::Unauthorized),
        answer = async {
            state.execution.submit_v2(sender, matched, scoped_id, move |r| { let _ = complete.send(r); }).await;
            response.await
        } => answer.map_err(|_| Error::Unauthorized)?,
    };
    fenced(answer, context, reservation, output, deadline, max_bytes)
}

struct UnusedReply;
impl ReplySink for UnusedReply {
    fn try_send(&self, _: EncodedEvent) -> Result<(), DeliveryError> {
        Err(DeliveryError::InvalidPayload)
    }
}

fn session_error(error: crate::execution::session::SessionError) -> Error {
    match error {
        crate::execution::session::SessionError::Full => Error::Overloaded,
        _ => Error::Unauthorized,
    }
}

fn auth_error(error: AuthError) -> Error {
    match error {
        AuthError::ForbiddenScope => Error::Forbidden,
        AuthError::Overloaded => Error::Overloaded,
        AuthError::Unavailable | AuthError::IssuerOutage => Error::Unavailable,
        AuthError::InvalidConfiguration => Error::Internal,
        _ => Error::Unauthorized,
    }
}

fn into_http(response: v2::Response, body: Body) -> Response {
    let mut http = Response::new(body);
    *http.status_mut() = response.status;
    for (name, value) in response.headers {
        if let Ok(value) = HeaderValue::from_str(&value) {
            http.headers_mut().insert(name, value);
        }
    }
    http
}

fn plain(response: v2::Response) -> Response {
    let body = Body::from(response.body.to_string());
    into_http(response, body)
}

fn fenced(
    response: v2::Response,
    context: RequestContext,
    reservation: Arc<BufferReservation>,
    output: OutputAuthority,
    deadline: tokio::time::Instant,
    max_bytes: usize,
) -> Result<Response, Error> {
    if !context.is_live() {
        return Err(Error::Unauthorized);
    }
    let bytes = if response.has_body() {
        super::super::body::encode_json(&response.body, max_bytes).map_err(|_| Error::Internal)?
    } else {
        Vec::new()
    };
    let cancellation = context.cancellation();
    let authorization = context.authorization();
    let ticket = output.bind(
        Arc::new(move || !cancellation.is_cancelled() && authorization.is_valid()),
        Arc::new(move || deadline),
        context.session().opening().clone(),
    );
    let bytes = bytes::Bytes::from_owner(RestBytes {
        bytes,
        retained: Some((ticket, context, reservation)),
    });
    Ok(into_http(response, Body::from(bytes)))
}

struct RestBytes {
    bytes: Vec<u8>,
    retained: Option<(OutputTicket, RequestContext, Arc<BufferReservation>)>,
}

impl AsRef<[u8]> for RestBytes {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}

impl Drop for RestBytes {
    fn drop(&mut self) {
        if let Some((ticket, context, reservation)) = self.retained.take() {
            ticket.release_with((context, reservation));
        }
    }
}
