//! Counters for the standalone Chromium soak only. Never log frame contents.
use super::BLOCK_SAMPLES;
use std::sync::Mutex;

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

    pub(crate) fn verify(&self, expected: u64) {
        let counts = ACTIVE.lock().unwrap().take().unwrap();
        eprintln!("voice final {counts:?} expected={expected}");
        assert_eq!(
            [counts.received, counts.checked, counts.written],
            [expected; 3]
        );
    }
}

impl Drop for Trace {
    fn drop(&mut self) {
        if let Some(counts) = ACTIVE.lock().unwrap().take() {
            eprintln!("voice stopped {counts:?}");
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

pub(super) fn checked(start: u64, dropped: Option<&str>) {
    if let Some(c) = ACTIVE.lock().unwrap().as_mut() {
        count("uplink", &mut c.checked, start);
        if let Some(reason) = dropped {
            eprintln!(
                "voice dropped block={} reason={reason}",
                start / BLOCK_SAMPLES as u64
            );
        }
    }
}

pub(super) fn written(start: u64) {
    if let Some(c) = ACTIVE.lock().unwrap().as_mut() {
        count("provider_write", &mut c.written, start);
    }
}
