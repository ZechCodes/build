//! One line per attempted HTTP opening. Offsets start at POST intake. Durations
//! cover only work on each request, so time between requests stays visible.
//! Follow-on requests can claim a stage only after matching the authenticated
//! opening. No client-provided values or identifiers enter the report.

use std::fmt::Write;
use std::sync::{atomic::Ordering, Arc, Mutex};
use std::time::Duration;

use axum::{body::Body, http::StatusCode};
use futures_util::StreamExt;
use tokio::time::Instant;

use super::{AtomicBool, HttpState};

const REPORT_AFTER: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Stage {
    Verify,
    Capacity,
    Open,
    Subscribe,
    Sse,
    Hello,
    Frame,
}
use Stage::*;

const STAGES: [(Stage, &str); 7] = [
    (Verify, "verify"),
    (Capacity, "capacity"),
    (Open, "open"),
    (Subscribe, "subscribe"),
    (Sse, "sse"),
    (Hello, "hello"),
    (Frame, "frame"),
];

#[derive(Default)]
struct Measurement {
    start: Option<Instant>,
    elapsed: Duration,
    result: Option<String>,
}

impl Measurement {
    fn complete(&mut self, result: &str) {
        if let Some(start) = self.start {
            self.elapsed += start.elapsed();
            self.result = Some(result.into());
        }
    }
}

#[derive(Default)]
struct Report {
    steps: [Measurement; STAGES.len()],
    method: Option<&'static str>,
}

impl Report {
    fn line(self, start: Instant, outcome: &str) -> String {
        let mut line = format!("http_session_open outcome={outcome}");
        for (stage, name) in STAGES {
            let step = &self.steps[stage as usize];
            let Some(at) = step.start else {
                write!(line, " {name}=-").unwrap();
                continue;
            };
            let (status, elapsed) = match &step.result {
                Some(result) => (result.as_str(), step.elapsed),
                None => ("pending", at.elapsed()),
            };
            write!(line, " {name}={status} {name}_ms={}", elapsed.as_millis()).unwrap();
            if matches!(stage, Subscribe | Sse | Hello | Frame) {
                write!(line, " {name}_at_ms={}", (at - start).as_millis()).unwrap();
            }
        }
        let method = self.method.unwrap_or("-");
        write!(
            line,
            " method={method} total_ms={}",
            start.elapsed().as_millis()
        )
        .unwrap();
        line
    }
}

/// Stored only on the exact opening. The first terminal observation takes
/// the report. Never hold this mutex across an await or log under it.
pub(super) struct OpeningTrace {
    started: Instant,
    reported: AtomicBool,
    report: Mutex<Option<Report>>,
    #[cfg(test)]
    output: Arc<Mutex<Vec<String>>>,
}

impl OpeningTrace {
    pub(super) fn new(_state: &HttpState) -> Arc<Self> {
        Arc::new(Self {
            started: Instant::now(),
            reported: AtomicBool::new(false),
            report: Mutex::new(Some(Report::default())),
            #[cfg(test)]
            output: _state.opening_log.clone(),
        })
    }

    pub(super) fn due(&self, now: Instant) -> bool {
        !self.reported.load(Ordering::Relaxed) && now.duration_since(self.started) >= REPORT_AFTER
    }

    pub(super) fn finish(&self, outcome: &str) {
        let report = self.report.lock().unwrap().take();
        if let Some(report) = report {
            self.reported.store(true, Ordering::Relaxed);
            let line = report.line(self.started, outcome);
            #[cfg(test)]
            self.output.lock().unwrap().push(line.clone());
            crate::logline::say(line);
        }
    }

    pub(super) fn verifying(&self) {
        if let Some(report) = self.report.lock().unwrap().as_mut() {
            report.steps[Verify as usize].start = Some(Instant::now());
        }
    }

    pub(super) fn verified(&self) {
        if let Some(report) = self.report.lock().unwrap().as_mut() {
            report.steps[Verify as usize].complete("ok");
        }
    }

    /// Add both the initial quota check and the publication race check.
    pub(super) fn capacity(&self, started: Instant, limit: Option<&'static str>) {
        if let Some(report) = self.report.lock().unwrap().as_mut() {
            let step = &mut report.steps[Capacity as usize];
            step.start = Some(started);
            step.complete(limit.unwrap_or("ok"));
        }
    }
}

/// A future dropped before returning a response still records cancellation.
/// On an SSE GET this guard lives through the first body poll that offers
/// hello to Hyper. That is a server handoff, not a browser acknowledgement.
pub(super) struct RequestTimer {
    start: Instant,
    claimed: Option<(Arc<OpeningTrace>, Stage)>,
}

impl RequestTimer {
    pub(super) fn start() -> Self {
        Self {
            start: Instant::now(),
            claimed: None,
        }
    }

    pub(super) fn resource(&mut self, trace: &Arc<OpeningTrace>, method: &'static str) {
        if method == "session.hello" {
            self.attach(trace, Hello, None);
        } else {
            self.attach(trace, Frame, Some(method));
        }
    }

    pub(super) fn stage(&mut self, trace: &Arc<OpeningTrace>, stage: Stage) {
        self.attach(trace, stage, None);
    }

    fn attach(&mut self, trace: &Arc<OpeningTrace>, stage: Stage, method: Option<&'static str>) {
        if trace.reported.load(Ordering::Relaxed) {
            return;
        }
        let mut pending = trace.report.lock().unwrap();
        let Some(report) = pending.as_mut() else {
            return;
        };
        let step = &mut report.steps[stage as usize];
        if step.start.is_none() {
            step.start = Some(self.start);
            if let Some(method) = method {
                report.method = Some(method);
            }
            self.claimed = Some((trace.clone(), stage));
        }
    }

    pub(super) fn response(&mut self, status: StatusCode) {
        if self.claimed.is_some() {
            self.complete(status.as_str(), (!status.is_success()).then_some("refused"));
        }
    }

    pub(super) fn reply(&mut self, ok: bool) {
        if ok {
            self.complete("ok", None);
        } else {
            self.complete("rpc_error", Some("refused"));
        }
    }

    pub(super) fn observe_hello(mut self, body: Body) -> Body {
        Body::from_stream(body.into_data_stream().inspect(move |chunk| {
            if chunk.is_ok() {
                self.response(StatusCode::OK);
            } else {
                self.complete("error", Some("failed"));
            }
        }))
    }

    fn complete(&mut self, status: &str, failure: Option<&str>) {
        let Some((trace, stage)) = self.claimed.take() else {
            return;
        };
        if let Some(report) = trace.report.lock().unwrap().as_mut() {
            report.steps[stage as usize].complete(status);
            let verification = &mut report.steps[Verify as usize];
            if stage == Open && verification.result.is_none() {
                verification.complete(status);
            }
        }
        if let Some(outcome) = failure {
            trace.finish(outcome);
        } else if stage == Frame {
            trace.finish("complete");
        }
    }
}

impl Drop for RequestTimer {
    fn drop(&mut self) {
        self.complete("cancelled", Some("cancelled"));
    }
}
