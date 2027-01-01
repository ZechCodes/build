//! Wake on the first active agent and keep one final reading owed after work.

use super::working_turns::TurnActivity;
use crate::app::{off_the_workers, AppMutex};
use crate::device_metrics::{DeviceMetricsService, DriveSample};
use std::future::Future;
use std::sync::{Arc, Weak};
use tokio::sync::watch;
use tokio::time::{sleep_until, Instant};

pub(super) fn spawn_drive_sampler(state: &Arc<AppMutex>, metrics: Weak<DeviceMetricsService>) {
    let activity = state.tabs().working_turns().subscribe();
    let state = Arc::downgrade(state);
    tokio::spawn(run_drive_sampler(activity, move || {
        let state = state.upgrade();
        let metrics = metrics.upgrade();
        async move {
            let state = state?;
            let metrics = metrics?;
            off_the_workers(move || {
                let roots = match &state.read_view().load().observations {
                    Some(published) => published.scopes.storage_roots(),
                    None => state.lock().unwrap().metric_storage_roots(),
                };
                drop(state);
                metrics.sample_drives(&roots)
            })
            .await
        }
    }));
}

async fn run_drive_sampler<F>(
    mut activity: watch::Receiver<TurnActivity>,
    mut sample: impl FnMut() -> F,
) where
    F: Future<Output = Option<DriveSample>>,
{
    let mut next_at = Instant::now();
    let mut sampled_stop = 0;
    loop {
        let TurnActivity { active, stops } = *activity.borrow_and_update();
        if !active && stops == sampled_stop {
            if activity.changed().await.is_err() {
                return;
            }
            continue;
        }
        if Instant::now() < next_at {
            tokio::select! {
                biased;
                changed = activity.changed() => {
                    if changed.is_err() {
                        return;
                    }
                }
                _ = sleep_until(next_at) => {}
            }
            continue;
        }
        let Some(result) = sample().await else {
            return;
        };
        next_at = Instant::from_std(result.next_at);
        if result.sampled {
            sampled_stop = stops;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device_metrics::DRIVE_SAMPLE_INTERVAL;
    use std::future::ready;
    use std::time::Duration;
    use tokio::sync::{mpsc, watch};
    use tokio::time::{advance, Instant};

    fn activity(active: bool, stops: u64) -> TurnActivity {
        TurnActivity { active, stops }
    }

    #[tokio::test(start_paused = true)]
    async fn device_metrics_samples_when_work_is_due_and_once_after_the_last_stop() {
        let (turns, activity_rx) = watch::channel(activity(false, 0));
        let (samples, mut readings) = mpsc::unbounded_channel();
        let task = tokio::spawn(run_drive_sampler(activity_rx, move || {
            let now = Instant::now();
            samples.send(now).unwrap();
            ready(Some(DriveSample {
                next_at: (now + DRIVE_SAMPLE_INTERVAL).into_std(),
                sampled: true,
            }))
        }));
        let start = Instant::now();

        advance(DRIVE_SAMPLE_INTERVAL).await;
        assert!(readings.try_recv().is_err(), "idle since startup");
        turns.send_replace(activity(true, 0));
        let first = readings.recv().await.unwrap();
        assert_eq!(first, start + DRIVE_SAMPLE_INTERVAL);
        advance(DRIVE_SAMPLE_INTERVAL).await;
        assert_eq!(
            readings.recv().await.unwrap(),
            first + DRIVE_SAMPLE_INTERVAL
        );

        advance(Duration::from_secs(10)).await;
        turns.send_replace(activity(false, 1));
        tokio::task::yield_now().await;
        assert!(readings.try_recv().is_err(), "stop before the deadline");
        turns.send_replace(activity(true, 1));
        turns.send_replace(activity(false, 2));
        assert_eq!(
            readings.recv().await.unwrap(),
            first + 2 * DRIVE_SAMPLE_INTERVAL
        );

        advance(2 * DRIVE_SAMPLE_INTERVAL).await;
        assert!(readings.try_recv().is_err(), "idle after the final reading");
        turns.send_replace(activity(true, 2));
        assert_eq!(
            readings.recv().await.unwrap(),
            first + 4 * DRIVE_SAMPLE_INTERVAL
        );

        drop(turns);
        task.await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn device_metrics_a_live_read_can_defer_the_final_background_sample() {
        let (turns, activity_rx) = watch::channel(activity(false, 1));
        let (samples, mut readings) = mpsc::unbounded_channel();
        let mut sampled = false;
        let task = tokio::spawn(run_drive_sampler(activity_rx, move || {
            let now = Instant::now();
            samples.send((now, sampled)).unwrap();
            let result = DriveSample {
                next_at: (now + DRIVE_SAMPLE_INTERVAL).into_std(),
                sampled,
            };
            sampled = true;
            ready(Some(result))
        }));

        let (first, sampled) = readings.recv().await.unwrap();
        assert!(!sampled);
        assert_eq!(
            readings.recv().await.unwrap(),
            (first + DRIVE_SAMPLE_INTERVAL, true)
        );
        advance(2 * DRIVE_SAMPLE_INTERVAL).await;
        assert!(readings.try_recv().is_err());
        drop(turns);
        task.await.unwrap();
    }
}
