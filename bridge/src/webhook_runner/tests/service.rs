//! The background service's order and lifetime with a fake runner: recover
//! first (retrying with backoff), then dial, then work; stop at once.

use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use tokio::time::Instant;

use crate::store::StoreError;
use crate::webhook_runner::{ServiceSteps, ServiceTiming, StopSignal, WebhookService};

#[derive(Debug, Clone, PartialEq, Eq)]
enum Event {
    Recovered(bool),
    Dialed,
    Ticked { prune: bool },
}

#[derive(Default)]
struct FakeSteps {
    events: Mutex<Vec<(Event, Instant)>>,
    failures_left: Mutex<usize>,
    stop: StopSignal,
    /// Each tick waits for one message here, as a tick held on the app lock.
    hold_ticks: Mutex<Option<mpsc::Receiver<()>>>,
    busy: bool,
}

impl FakeSteps {
    fn failing(times: usize) -> Self {
        Self {
            failures_left: Mutex::new(times),
            ..Self::default()
        }
    }

    fn record(&self, event: Event) {
        self.events.lock().unwrap().push((event, Instant::now()));
    }

    fn events(&self) -> Vec<Event> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .map(|(e, _)| e.clone())
            .collect()
    }

    fn times_of(&self, wanted: &Event) -> Vec<Instant> {
        let events = self.events.lock().unwrap();
        events
            .iter()
            .filter(|(e, _)| e == wanted)
            .map(|(_, at)| *at)
            .collect()
    }

    fn count(&self, matches: impl Fn(&Event) -> bool) -> usize {
        self.events().iter().filter(|e| matches(e)).count()
    }
}

impl ServiceSteps for FakeSteps {
    fn recover_after_restart(&self) -> Result<usize, StoreError> {
        let failing = {
            let mut failures_left = self.failures_left.lock().unwrap();
            let failing = *failures_left > 0;
            if failing {
                *failures_left -= 1;
            }
            failing
        };
        self.record(Event::Recovered(!failing));
        if failing {
            return Err(StoreError::MutationInvalid("store busy".into()));
        }
        Ok(0)
    }

    fn tick(&self, prune: bool) -> bool {
        self.record(Event::Ticked { prune });
        if let Some(hold) = &*self.hold_ticks.lock().unwrap() {
            let _ = hold.recv();
        }
        self.busy
    }

    fn stop_signal(&self) -> StopSignal {
        self.stop.clone()
    }
}

fn timing() -> ServiceTiming {
    ServiceTiming {
        recovery_first: Duration::from_secs(1),
        recovery_cap: Duration::from_secs(30),
        idle: Duration::from_secs(1),
        prune_every: Duration::from_secs(10),
    }
}

/// Start the service on `steps`; its socket records the dial and then
/// waits for shutdown, as the real socket does.
fn start(
    steps: &Arc<FakeSteps>,
) -> (
    tokio::task::JoinHandle<()>,
    crate::webhook_runner::ServiceStop,
) {
    let (service, stop) = WebhookService::new(steps.clone(), timing());
    let dialer = steps.clone();
    let task = tokio::spawn(service.serve(move |shutdown| async move {
        dialer.record(Event::Dialed);
        shutdown.await;
    }));
    (task, stop)
}

async fn until(ready: impl Fn() -> bool) {
    tokio::time::timeout(Duration::from_secs(120), async {
        while !ready() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the service got there");
}

#[tokio::test(start_paused = true)]
async fn recovery_retries_with_backoff_and_the_socket_dials_only_after_it() {
    let steps = Arc::new(FakeSteps::failing(2));
    let (task, stop) = start(&steps);
    until(|| steps.count(|e| matches!(e, Event::Ticked { .. })) > 0).await;
    stop.stop();
    task.await.unwrap();

    let events = steps.events();
    assert_eq!(
        events[..5],
        [
            Event::Recovered(false),
            Event::Recovered(false),
            Event::Recovered(true),
            Event::Dialed,
            Event::Ticked { prune: true },
        ]
    );
    let failed = steps.times_of(&Event::Recovered(false));
    let recovered = steps.times_of(&Event::Recovered(true));
    assert!(failed[1] - failed[0] >= Duration::from_secs(1));
    assert!(recovered[0] - failed[1] >= Duration::from_secs(2));
}

#[tokio::test(start_paused = true)]
async fn a_stop_during_recovery_backoff_ends_the_service_without_dialing() {
    let steps = Arc::new(FakeSteps::failing(usize::MAX));
    let (task, stop) = start(&steps);
    until(|| steps.count(|e| *e == Event::Recovered(false)) >= 3).await;
    let stopped_at = Instant::now();
    stop.stop();
    task.await.unwrap();
    assert!(Instant::now() - stopped_at < Duration::from_secs(1));
    assert!(steps.stop.is_stopped());
    assert_eq!(steps.count(|e| *e == Event::Dialed), 0);
    assert_eq!(steps.count(|e| matches!(e, Event::Ticked { .. })), 0);
}

#[tokio::test(start_paused = true)]
async fn recovery_runs_once_however_often_the_socket_reconnects() {
    let steps = Arc::new(FakeSteps::default());
    let (service, stop) = WebhookService::new(steps.clone(), timing());
    // A socket that ends at once: the service keeps working without it and
    // never recovers again.
    let dialer = steps.clone();
    let task = tokio::spawn(service.serve(move |_shutdown| async move {
        dialer.record(Event::Dialed);
    }));
    until(|| steps.count(|e| matches!(e, Event::Ticked { .. })) >= 5).await;
    stop.stop();
    task.await.unwrap();
    assert_eq!(steps.count(|e| matches!(e, Event::Recovered(_))), 1);
}

#[tokio::test(start_paused = true)]
async fn pruning_runs_on_the_first_tick_and_then_once_per_interval() {
    let steps = Arc::new(FakeSteps::default());
    let (task, stop) = start(&steps);
    tokio::time::sleep(Duration::from_secs(25)).await;
    stop.stop();
    task.await.unwrap();
    let ticks = steps.count(|e| matches!(e, Event::Ticked { .. }));
    let prunes = steps.count(|e| *e == Event::Ticked { prune: true });
    assert_eq!(prunes, 3, "at 0 s, 10 s and 20 s");
    assert!(
        (20..=27).contains(&ticks),
        "an idle tick each second: {ticks}"
    );
}

/// Real time: a paused clock never advances while work is always ready.
/// With an hour's idle wait, 50 ticks in a few seconds can only come from
/// running again at once after a busy tick.
#[tokio::test]
async fn a_busy_tick_runs_again_without_waiting() {
    let steps = Arc::new(FakeSteps {
        busy: true,
        ..FakeSteps::default()
    });
    let hour = Duration::from_secs(3600);
    let (service, stop) = WebhookService::new(
        steps.clone(),
        ServiceTiming {
            idle: hour,
            prune_every: hour,
            ..timing()
        },
    );
    let task = tokio::spawn(service.serve(|shutdown| shutdown));
    tokio::time::timeout(Duration::from_secs(10), async {
        while steps.count(|e| matches!(e, Event::Ticked { .. })) < 50 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("50 busy ticks without the idle wait");
    stop.stop();
    task.await.unwrap();
}

#[tokio::test]
async fn a_stop_while_a_tick_waits_on_the_app_lock_returns_at_once() {
    let (release, hold) = mpsc::channel();
    let steps = Arc::new(FakeSteps::default());
    *steps.hold_ticks.lock().unwrap() = Some(hold);
    let (task, stop) = start(&steps);
    until(|| steps.count(|e| matches!(e, Event::Ticked { .. })) > 0).await;

    stop.stop();
    // The runner's signal is set before anything is awaited, so the held
    // tick claims and posts nothing once it gets the lock.
    assert!(steps.stop.is_stopped());
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("serve returns without waiting for the held tick")
        .unwrap();
    release.send(()).unwrap();
    assert_eq!(steps.count(|e| matches!(e, Event::Ticked { .. })), 1);
}
