//! A live recording belongs to one client opening. Only the worker awaits
//! recognition. A write queues a bounded chunk and returns the latest words.

use super::*;
use crate::execution::session::Opening;
use tokio::sync::{mpsc, watch};
use tokio::time::{sleep, timeout_at, Instant};

mod input;
mod window;
use input::{Chunk, Input, QUEUE};
use window::Window;

const IDLE: Duration = Duration::from_secs(10);
const LIFETIME: Duration = Duration::from_secs(180);

/// Each answer replaces the previous preview. A final answer holds only
/// settled words. No Debug implementation, as for batch jobs.
#[derive(Clone, Default, Serialize, Deserialize)]
pub(crate) struct LiveWords {
    pub settled: String,
    /// End of the last committed phrase in the 16 kHz recording.
    pub settled_samples: usize,
    pub partial: String,
    pub done: bool,
}

type Answer = Result<LiveWords, TranscribeError>;

pub(super) struct Session {
    owner: Opening,
    input: Input,
    /// Dropping this single receiver cancels the worker, even mid-recognition.
    words: watch::Receiver<Answer>,
}

impl Session {
    fn belongs_to(&self, opening: &Opening) -> bool {
        self.owner.is(opening) && opening.is_open()
    }
}

impl TranscriptionService {
    pub(crate) fn live_start(
        self: &Arc<Self>,
        opening: &Opening,
    ) -> Result<String, TranscribeError> {
        let settings = self.store.settings();
        if settings.mode == Mode::Off {
            return Err(TranscribeError::TurnedOff);
        }
        if settings.transcriber != TranscriberKind::BuiltIn {
            return Err(TranscribeError::NotConfigured);
        }
        self.listen(opening, self.transcriber(settings)?)
    }

    fn listen(
        self: &Arc<Self>,
        opening: &Opening,
        engine: Box<dyn Transcriber>,
    ) -> Result<String, TranscribeError> {
        if !opening.is_open() {
            return Err(TranscribeError::SessionEnded);
        }
        let permit = Arc::clone(&self.running)
            .try_acquire_owned()
            .map_err(|_| TranscribeError::Busy)?;
        let mut sessions = self.live.lock().unwrap();
        if sessions.len() >= MAX_JOBS {
            return Err(TranscribeError::Busy);
        }
        let id = uuid::Uuid::new_v4().to_string();
        let (input, chunks) = mpsc::channel(QUEUE);
        let (updates, words) = watch::channel(Ok(LiveWords::default()));
        let worker = Worker {
            service: Arc::downgrade(self),
            id: id.clone(),
            owner: opening.clone(),
            updates,
        };
        let session = Session {
            owner: opening.clone(),
            input: Input::new(input),
            words,
        };
        sessions.insert(id.clone(), session);
        drop(sessions);
        tokio::spawn(worker.run(permit, engine, chunks));
        Ok(id)
    }

    pub(crate) fn live_append(
        &self,
        opening: &Opening,
        session_id: &str,
        sequence: u32,
        audio_b64: &str,
        finish: bool,
    ) -> Answer {
        self.live_answer(opening, session_id, |input| {
            input.append(sequence, audio_b64, finish)
        })
    }

    /// Consumes a terminal result. The browser has kept the recording in
    /// case the final reply itself is lost.
    pub(crate) fn live_status(&self, opening: &Opening, session_id: &str) -> Answer {
        self.live_answer(opening, session_id, Input::poll)
    }

    fn live_answer(
        &self,
        opening: &Opening,
        id: &str,
        accept: impl FnOnce(&mut Input) -> Result<(), TranscribeError>,
    ) -> Answer {
        let mut sessions = self.live.lock().unwrap();
        let session = sessions
            .get_mut(id)
            .filter(|session| session.belongs_to(opening))
            .ok_or(TranscribeError::SessionEnded)?;
        let answer = session.words.borrow().clone();
        let answer = answer.and_then(|words| {
            if !words.done {
                accept(&mut session.input)?;
            }
            Ok(words)
        });
        // Any gap, overflow or failure makes further previews unreliable.
        if !matches!(&answer, Ok(words) if !words.done) {
            sessions.remove(id);
        }
        answer
    }

    pub(crate) fn live_cancel(&self, opening: &Opening, session_id: &str) {
        let mut sessions = self.live.lock().unwrap();
        if sessions
            .get(session_id)
            .is_some_and(|session| session.belongs_to(opening))
        {
            sessions.remove(session_id);
        }
    }
}

struct Worker {
    service: Weak<TranscriptionService>,
    id: String,
    owner: Opening,
    updates: watch::Sender<Answer>,
}

impl Worker {
    async fn run(
        self,
        permit: OwnedSemaphorePermit,
        engine: Box<dyn Transcriber>,
        chunks: mpsc::Receiver<Chunk>,
    ) {
        let work = async {
            let answer = tokio::time::timeout(LIFETIME, self.recognize(engine, chunks))
                .await
                .unwrap_or(Err(TranscribeError::TimedOut));
            drop(permit);
            let _ = self.updates.send(answer);
            // Let the final poll collect the answer. Do not retain abandoned
            // results or keep a slot reserved while waiting.
            sleep(IDLE).await;
        };
        tokio::select! {
            biased;
            _ = self.owner.closed() => {}
            _ = self.updates.closed() => {}
            _ = work => {}
        }
    }

    async fn recognize(
        &self,
        engine: Box<dyn Transcriber>,
        mut chunks: mpsc::Receiver<Chunk>,
    ) -> Answer {
        let mut window = Window::default();
        let mut batch = Vec::with_capacity(QUEUE);
        let mut deadline = Instant::now() + IDLE;
        loop {
            // Combine chunks accumulated during slow recognition. Never run
            // another engine just to catch up with stale previews.
            timeout_at(deadline, chunks.recv_many(&mut batch, QUEUE))
                .await
                .map_err(|_| TranscribeError::TimedOut)?;
            let last = batch.last().ok_or(TranscribeError::SessionEnded)?;
            deadline = last.received + IDLE;
            let finish = last.finish;
            for chunk in batch.drain(..) {
                window.extend(chunk.samples);
            }
            let words = timeout_at(deadline, window.hear(&*engine, finish))
                .await
                .map_err(|_| TranscribeError::TimedOut)??;
            if words.done {
                return Ok(words);
            }
            self.updates
                .send(Ok(words))
                .map_err(|_| TranscribeError::SessionEnded)?;
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        if let Some(service) = self.service.upgrade() {
            service.live.lock().unwrap().remove(&self.id);
        }
    }
}

#[cfg(test)]
mod tests;
