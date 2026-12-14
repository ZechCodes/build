//! The runner as a daemon service: recover once, dial the socket, then work
//! in bounded blocking ticks until the daemon stops.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;
use tokio::time::Instant;

use super::admission::AgentRoster;
use super::runner::{StopSignal, WebhookRunner};
use crate::store::StoreError;
use crate::webhook_inbox::WebhookMessageSink;

/// What the service drives. [`WebhookRunner`] is the one implementation;
/// every method blocks and runs on the blocking pool.
pub trait ServiceSteps: Send + Sync + 'static {
    /// Return every call the last process left running. Must succeed before
    /// the socket dials and before the first claim.
    fn recover_after_restart(&self) -> Result<usize, StoreError>;
    /// One bounded round of work. Returns whether more may be waiting.
    fn tick(&self, prune: bool) -> bool;
    /// The signal every step reads before it claims, runs or posts.
    fn stop_signal(&self) -> StopSignal;
}

impl<A> ServiceSteps for WebhookRunner<A>
where
    A: WebhookMessageSink + AgentRoster + Send + 'static,
{
    fn recover_after_restart(&self) -> Result<usize, StoreError> {
        WebhookRunner::recover_after_restart(self)
    }

    fn tick(&self, prune: bool) -> bool {
        WebhookRunner::tick(self, prune)
    }

    fn stop_signal(&self) -> StopSignal {
        WebhookRunner::stop_signal(self)
    }
}

/// The service's pacing.
#[derive(Debug, Clone, Copy)]
pub struct ServiceTiming {
    /// The wait after the first failed recovery; it doubles to the cap.
    pub recovery_first: Duration,
    pub recovery_cap: Duration,
    /// The wait after a tick that found nothing to do.
    pub idle: Duration,
    /// How often reported outcomes and retired keys are pruned.
    pub prune_every: Duration,
}

impl Default for ServiceTiming {
    fn default() -> Self {
        Self {
            recovery_first: Duration::from_secs(1),
            recovery_cap: Duration::from_secs(30),
            idle: Duration::from_secs(1),
            prune_every: Duration::from_secs(60 * 60),
        }
    }
}

/// Resolves when the daemon stops; handed to the socket.
pub type Shutdown = Pin<Box<dyn Future<Output = ()> + Send>>;

/// Stops the service. Never waits: the runner's signal is set first, so a
/// tick still running (or still waiting for the app lock) claims, runs and
/// posts nothing more, then every await of the service ends.
pub struct ServiceStop {
    runner: StopSignal,
    shutdown: watch::Sender<bool>,
}

impl ServiceStop {
    pub fn stop(&self) {
        self.runner.stop();
        self.shutdown.send_replace(true);
    }
}

pub struct WebhookService<S> {
    steps: Arc<S>,
    timing: ServiceTiming,
    shutdown: watch::Receiver<bool>,
}

impl<S: ServiceSteps> WebhookService<S> {
    pub fn new(steps: Arc<S>, timing: ServiceTiming) -> (Self, ServiceStop) {
        let (sender, shutdown) = watch::channel(false);
        let stop = ServiceStop {
            runner: steps.stop_signal(),
            shutdown: sender,
        };
        let service = Self {
            steps,
            timing,
            shutdown,
        };
        (service, stop)
    }

    /// Recover, retrying with backoff; then start the socket `dial` returns
    /// and work beside it until stopped. Nothing is dialed or claimed until
    /// recovery succeeded, and a stop during the backoff ends the service
    /// with neither. The socket redials on its own; this never recovers
    /// again.
    pub async fn serve<D, F>(self, dial: D)
    where
        D: FnOnce(Shutdown) -> F,
        F: Future<Output = ()>,
    {
        if !self.recover().await {
            return;
        }
        let socket = dial(Box::pin(stopped(self.shutdown.clone())));
        tokio::join!(socket, self.work());
    }

    async fn recover(&self) -> bool {
        let mut wait = self.timing.recovery_first;
        loop {
            let steps = self.steps.clone();
            let recovered = self
                .until_stopped(tokio::task::spawn_blocking(move || {
                    steps.recover_after_restart()
                }))
                .await;
            match recovered {
                None => return false,
                Some(Ok(Ok(_))) => return true,
                Some(Ok(Err(error))) => crate::logline::say(format!(
                    "webhook runner: restart recovery failed: {error}; retrying in {} s",
                    wait.as_secs()
                )),
                Some(Err(_)) => crate::logline::say("webhook runner: restart recovery panicked"),
            }
            if self.until_stopped(tokio::time::sleep(wait)).await.is_none() {
                return false;
            }
            wait = (wait * 2).min(self.timing.recovery_cap);
        }
    }

    async fn work(&self) {
        let mut next_prune = Instant::now();
        loop {
            let prune = Instant::now() >= next_prune;
            if prune {
                next_prune = Instant::now() + self.timing.prune_every;
            }
            let steps = self.steps.clone();
            let tick = tokio::task::spawn_blocking(move || steps.tick(prune));
            let busy = match self.until_stopped(tick).await {
                None => return,
                Some(busy) => busy.unwrap_or(false),
            };
            let pause = if busy {
                Duration::ZERO
            } else {
                self.timing.idle
            };
            if self
                .until_stopped(tokio::time::sleep(pause))
                .await
                .is_none()
            {
                return;
            }
        }
    }

    /// `step`'s output, or `None` once the service is stopped. A blocking
    /// step is left to finish on its own; the runner's signal stops it.
    async fn until_stopped<T>(&self, step: impl Future<Output = T>) -> Option<T> {
        tokio::select! {
            biased;
            () = stopped(self.shutdown.clone()) => None,
            output = step => Some(output),
        }
    }
}

/// Resolves once a stop was sent, or its sender is gone.
async fn stopped(mut shutdown: watch::Receiver<bool>) {
    let _ = shutdown.wait_for(|stopped| *stopped).await;
}
