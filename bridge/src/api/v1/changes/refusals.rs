//! Subscription refusal diagnostics. The request and wire error can both
//! carry client-controlled identifiers, paths and kind names.

use std::time::Duration;

use crate::api::ApiError;
use crate::logline::{self, Throttle};

const WINDOW: Duration = Duration::from_secs(60);
static LINES: Throttle = Throttle::new(WINDOW);

/// Return the original wire error after logging its fixed diagnostic label.
pub(crate) fn refused(reason: &'static str, error: ApiError) -> ApiError {
    if let Some(line) = refusal_line(&LINES, reason, &error) {
        logline::say(line);
    }
    error
}

pub(crate) fn source_refused(message: String) -> ApiError {
    let reason = match message.as_str() {
        crate::app::MOVED_GIT_SOURCE => "source_moved",
        crate::app::NOT_GIT_SOURCE => "source_not_git",
        message if message.starts_with("unknown ") => "source_not_found",
        _ => "source_unresolvable",
    };
    refused(reason, ApiError::classify(message))
}

fn refusal_line(lines: &Throttle, reason: &'static str, error: &ApiError) -> Option<String> {
    let suppressed = lines.admit(reason)?;
    let suffix = logline::suppressed_suffix(suppressed, WINDOW);
    let code = error.code();
    Some(format!(
        "changes_subscribe_refused code={code} reason={reason}{suffix}"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logs_only_fixed_reason_and_code_and_throttles_by_reason() {
        let lines = Throttle::new(Duration::from_secs(60));
        let payload = ApiError::invalid_params("unknown parameter: secret-in-client-input");
        let another = ApiError::invalid_params("unknown parameter: another-client-value");
        assert_eq!(
            refusal_line(&lines, "invalid_spec", &payload).as_deref(),
            Some("changes_subscribe_refused code=invalid_params reason=invalid_spec")
        );
        assert_eq!(refusal_line(&lines, "invalid_spec", &another), None);
        assert_eq!(
            refusal_line(&lines, "unknown_kinds", &another).as_deref(),
            Some("changes_subscribe_refused code=invalid_params reason=unknown_kinds")
        );
    }
}
