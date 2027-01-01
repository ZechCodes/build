//! A verified TLS loop leaves its provisional socket open briefly for one
//! anonymous image. A running listener may still enforce the OLD authority
//! during a port correction. Only this path checks the draft authority.
//! No discovery, session or application routes are mounted on a draft.
use super::{Direct, Opening, SocketAddr, TcpListener};
use crate::http::{listener, policy::HttpPolicy};
use axum::{
    extract::{Path, Request},
    http::{header, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};
use tokio::sync::oneshot;

struct Trial {
    bind: SocketAddr,
    policy: HttpPolicy,
    opening: Opening,
    done: oneshot::Sender<()>,
}

static TRIALS: LazyLock<Mutex<HashMap<String, Trial>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) fn start(
    route: &Direct,
    socket: Option<TcpListener>,
    tls: Arc<rustls::ServerConfig>,
    opening: Opening,
    web_origin: &str,
) -> Option<String> {
    let settings = &route.settings;
    let bind = settings.bind;
    let default = [web_origin.to_owned()];
    let origins = settings.allowed_origins.as_deref().unwrap_or(&default);
    let policy = HttpPolicy::new(&settings.origin, origins).ok()?;
    let (done, received) = oneshot::channel();
    let key = uuid::Uuid::new_v4().to_string();
    {
        let mut trials = TRIALS.lock().unwrap();
        if trials.len() >= 16 || !opening.is_open() {
            return None;
        }
        trials.insert(
            key.clone(),
            Trial {
                bind,
                policy,
                opening: opening.clone(),
                done,
            },
        );
    }
    let id = key.clone();
    tokio::spawn(async move {
        let (_stop, stopped) = tokio::sync::watch::channel(false);
        let serving = async {
            if let Some(socket) = socket {
                let _ = listener::serve(socket, tls, mount(Router::new(), bind), stopped).await;
            } else {
                std::future::pending::<()>().await;
            }
        };
        tokio::select! {
            _ = serving => (),
            _ = opening.closed() => (),
            _ = tokio::time::sleep(Duration::from_secs(7)) => (),
            _ = async {
                let _ = received.await;
                // Allow the response to flush before releasing the socket.
                tokio::time::sleep(Duration::from_millis(150)).await;
            } => (),
        }
        TRIALS.lock().unwrap().remove(&id);
    });
    Some(key)
}

pub(in crate::http) fn mount(router: Router, bind: SocketAddr) -> Router {
    router.route(
        "/.well-known/build-bridge/check/{probe}",
        get(
            move |Path(id): Path<String>, request: Request| async move { check(bind, id, request) },
        ),
    )
}

fn check(bind: SocketAddr, id: String, request: Request) -> Response {
    let mut trials = TRIALS.lock().unwrap();
    let Some(trial) = trials.get(&id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let headers = request.headers();
    if trial.bind != bind
        || !trial.opening.is_open()
        || request.method() != Method::GET
        || headers.get_all(header::ORIGIN).iter().count() != 1
        || headers.contains_key(header::COOKIE)
        || headers.contains_key(header::AUTHORIZATION)
        || trial.policy.check(&request).is_err()
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let _ = trials.remove(&id).unwrap().done.send(());
    // A one-pixel GIF only checks reachability. Actual use requires discovery.
    let pixel: &[u8] =
        b"GIF89a\x01\0\x01\0\x80\0\0\0\0\0\xff\xff\xff,\0\0\0\0\x01\0\x01\0\0\x02\x02D\x01\0;";
    (
        [
            (
                header::ACCESS_CONTROL_ALLOW_ORIGIN,
                headers[header::ORIGIN].clone(),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
            (header::CONTENT_TYPE, HeaderValue::from_static("image/gif")),
        ],
        pixel,
    )
        .into_response()
}
