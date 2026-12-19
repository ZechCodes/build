//! Admits a resource call to the adapter buffers, and writes a log line for
//! each one it refuses, so a client's "overloaded" can be found in the log
//! with the limit that caused it. A line carries the method and the limit,
//! both from fixed sets, and nothing that says who asked.

#[cfg(test)]
use std::sync::Mutex;
use std::time::Duration;

use axum::http::StatusCode;

use super::{auth_refusal, refusal, AuthError, HttpResult, HttpState};
use crate::http::limits::{BufferReservation, NotAdmitted, OpeningBudget, Refused};
use crate::http::listener::OutputAuthority;
use crate::http::routes::ResourceOperation;
use crate::logline::{self, Throttle};

const WINDOW: Duration = Duration::from_secs(10);

/// The first refusal of a method at a limit is written at once. Repeats are
/// written once per `WINDOW`, each saying how many it stands for.
pub(super) struct Refusals {
    lines: Throttle,
    #[cfg(test)]
    pub(super) said: Mutex<Vec<String>>,
}

impl Default for Refusals {
    fn default() -> Self {
        Self {
            lines: Throttle::new(WINDOW),
            #[cfg(test)]
            said: Mutex::default(),
        }
    }
}

impl Refusals {
    fn say(&self, method: &str, limit: &str, waited: Duration) {
        let Some(suppressed) = self.lines.admit(&format!("{method} {limit}")) else {
            return;
        };
        let line = format!(
            "http_admission_refused method={method} limit={limit} waited_ms={}{}",
            waited.as_millis(),
            logline::suppressed_suffix(suppressed, WINDOW)
        );
        #[cfg(test)]
        self.said.lock().unwrap().push(line.clone());
        logline::say(line);
    }
}

/// A bearer is verified before its route is known, so the line has no method.
pub(super) fn unverified(state: &HttpState, error: AuthError) -> Box<axum::response::Response> {
    if error == AuthError::Overloaded {
        state.refusals.say("-", "authorization", Duration::ZERO);
    }
    auth_refusal(error).into()
}

/// A large call may wait here for its turn. Its handler has not read the body
/// yet.
pub(super) async fn admit(
    state: &HttpState,
    operation: &ResourceOperation,
    opening: &OpeningBudget,
    family: &str,
    output: &OutputAuthority,
) -> HttpResult<BufferReservation> {
    let admission = state.buffers.admit(
        operation.request_max_bytes,
        operation.response_max_bytes,
        opening,
        family,
        output.peer_closed(),
    );
    match admission.await {
        Ok(reservation) => Ok(reservation),
        // Its client hung up while it waited: nobody is left to read a reply.
        Err(NotAdmitted::CallerGone) => {
            Err(refusal(StatusCode::BAD_REQUEST, "invalid_request").into())
        }
        Err(NotAdmitted::Refused(Refused { limit, waited })) => {
            state.refusals.say(&operation.method, limit.name(), waited);
            Err(refusal(StatusCode::TOO_MANY_REQUESTS, "overloaded").into())
        }
    }
}
