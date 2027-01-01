//! Counters for the standalone Chromium soak only. Never log frame contents.
use super::BLOCK_SAMPLES;
use crate::rtc::{QUEUE_DISCONNECTED, QUEUE_FULL};
use std::sync::{atomic::Ordering, Mutex};

#[derive(Debug, Default)]
struct Counts {
    received: u64,
    checked: u64,
    written: u64,
}

static ACTIVE: Mutex<Option<Counts>> = Mutex::new(None);

pub(crate) struct Trace;

impl Trace {
    pub(crate) fn start() -> Self {
        *ACTIVE.lock().unwrap() = Some(Counts::default());
        Self
    }

    pub(crate) fn nominated(&self, login: u64) {
        let full = QUEUE_FULL.load(Ordering::Relaxed);
        let disconnected = QUEUE_DISCONNECTED.load(Ordering::Relaxed);
        crate::logline::say(format_args!(
            "soak login={login} queue_full={full} queue_disconnected={disconnected}"
        ));
    }

    pub(crate) fn verify(&self, expected: u64) {
        let counts = ACTIVE.lock().unwrap().take().unwrap();
        let full = QUEUE_FULL.load(Ordering::Relaxed);
        let disconnected = QUEUE_DISCONNECTED.load(Ordering::Relaxed);
        eprintln!("voice final {counts:?} expected={expected} queue_full={full} queue_disconnected={disconnected}");
        assert_eq!(full, 0, "a full data channel queue dropped an event");
        assert_eq!(
            [counts.received, counts.checked, counts.written],
            [expected; 3]
        );
    }
}

impl Drop for Trace {
    fn drop(&mut self) {
        if let Some(counts) = ACTIVE.lock().unwrap().take() {
            let full = QUEUE_FULL.load(Ordering::Relaxed);
            let disconnected = QUEUE_DISCONNECTED.load(Ordering::Relaxed);
            eprintln!(
                "voice stopped {counts:?} queue_full={full} queue_disconnected={disconnected}"
            );
        }
    }
}

fn count(hop: &str, n: &mut u64, start: u64) {
    let block = start / BLOCK_SAMPLES as u64;
    if *n != block || block.is_multiple_of(1500) {
        eprintln!("voice hop={hop} count={} block={block}", *n);
    }
    *n += 1;
}

pub(crate) fn received(frame: &str) {
    let mut guard = ACTIVE.lock().unwrap();
    let Some(c) = guard.as_mut() else { return };
    let Ok(message) = serde_json::from_str::<serde_json::Value>(frame) else {
        return;
    };
    if message["kind"] == "input_audio_buffer.append" {
        if let Some(start) = message["start"].as_u64() {
            count("decrypted", &mut c.received, start);
        }
    }
}

pub(super) fn checked(start: u64, dropped: Option<&str>, timing: Option<(i64, i64)>) {
    if let Some(c) = ACTIVE.lock().unwrap().as_mut() {
        count("uplink", &mut c.checked, start);
        let block = start / BLOCK_SAMPLES as u64;
        if dropped.is_some()
            || block.is_multiple_of(1500)
            || timing.is_some_and(|(age, _)| age >= 200)
        {
            let state = if dropped.is_some() {
                "dropped"
            } else {
                "timing"
            };
            let (age, limit) = timing.unwrap_or((-1, -1));
            crate::logline::say(format_args!(
                "voice {state} block={block} reason={} age_ms={age} threshold_ms={limit}",
                dropped.unwrap_or("accepted")
            ));
        }
    }
}

pub(super) fn written(start: u64) {
    if let Some(c) = ACTIVE.lock().unwrap().as_mut() {
        count("provider_write", &mut c.written, start);
    }
}
