use crate::carrier::OutboundEnvelope;
use serde_json::{json, Value};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedSender;
use webrtc::data_channel::DataChannel;

type Route = (String, Arc<str>, UnboundedSender<OutboundEnvelope>);
static ROUTES: LazyLock<Mutex<[Option<Route>; 2]>> = LazyLock::new(|| Mutex::new([None, None]));
pub fn remember(
    session: &str,
    binding: &Arc<str>,
    out: &UnboundedSender<OutboundEnvelope>,
    _: &Value,
) {
    let i = match session {
        "probe-a" => 0,
        "probe-b" => 1,
        _ => return,
    };
    ROUTES.lock().unwrap()[i].get_or_insert_with(|| (session.into(), binding.clone(), out.clone()));
}
#[derive(Default)]
struct Mark {
    first: Option<Instant>,
    last: Option<Instant>,
    size: usize,
    channel: Option<Arc<dyn DataChannel>>,
}
static MARKS: LazyLock<Mutex<[Mark; 2]>> = LazyLock::new(|| Mutex::new(Default::default()));

pub fn token(out: &OutboundEnvelope) -> Option<usize> {
    if let OutboundEnvelope::Clear { payload, .. } = out {
        return payload.get("probe")?.as_u64().map(|v| v as usize);
    }
    None
}
pub fn sent(index: Option<usize>, channel: &Arc<dyn DataChannel>, size: usize) {
    if let Some(i) = index {
        let first = Some(Instant::now());
        MARKS.lock().unwrap()[i] = Mark {
            first,
            last: None,
            size,
            channel: Some(channel.clone()),
        };
    }
}
pub fn last(index: Option<usize>) {
    if let Some(i) = index {
        MARKS.lock().unwrap()[i].last = Some(Instant::now());
    }
}

pub fn enqueue(other: bool, page: Value) -> (Instant, Instant) {
    let routes = ROUTES.lock().unwrap();
    let make = |i: usize, payload| {
        let (session, binding, out) = routes[i].as_ref().unwrap();
        (
            out,
            OutboundEnvelope::Clear {
                session_id: session.clone(),
                binding_id: binding.clone(),
                payload,
                unsent: Default::default(),
            },
        )
    };
    let (a, large) = make(0, page);
    let (b, small) = make(
        other as usize,
        json!({"probe":1,"type":"changes","sequence":1}),
    );
    *MARKS.lock().unwrap() = Default::default();
    let t = Instant::now();
    a.send(large).unwrap();
    let u = Instant::now();
    b.send(small).unwrap();
    (t, u)
}
pub async fn finish(other: bool, t: Instant, u: Instant, big: Instant, small: Instant) {
    let mut m = loop {
        {
            let mut marks = MARKS.lock().unwrap();
            if marks.iter().all(|x| x.last.is_some()) {
                break std::mem::take(&mut *marks);
            }
        }
        tokio::task::yield_now().await;
    };
    let check = |ch: Arc<dyn DataChannel>| async move {
        let pending = ch.outstanding_bytes().await.unwrap();
        if pending > 0 {
            while ch.outstanding_bytes().await.unwrap() != 0 {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        }
        (pending, Instant::now())
    };
    let (a, b) = tokio::join!(
        check(m[0].channel.take().unwrap()),
        check(m[1].channel.take().unwrap())
    );
    for (i, start, end, (pending, drained)) in [(0, t, big, a), (1, u, small, b)] {
        let first = m[i].first.unwrap();
        let last = m[i].last.unwrap();
        println!(
            "HP wire {} {} {} {} {} {} {} {} {}",
            other,
            i,
            m[i].size,
            (first - start).as_nanos(),
            (last - first).as_nanos(),
            end.saturating_duration_since(last).as_nanos(),
            (end - start).as_nanos(),
            pending,
            (drained - start).as_nanos()
        );
    }
}
pub fn cpu() -> u64 {
    let mut t = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: writable timespec. Includes both ends of the fixture.
    assert_eq!(
        unsafe { libc::clock_gettime(libc::CLOCK_PROCESS_CPUTIME_ID, &mut t) },
        0
    );
    t.tv_sec as u64 * 1_000_000_000 + t.tv_nsec as u64
}
thread_local! {
    pub static SIGNAL: std::cell::RefCell<Option<std::sync::mpsc::Sender<()>>> = const {std::cell::RefCell::new(None)};
    pub static WAIT: std::cell::Cell<Duration> = const {std::cell::Cell::new(Duration::ZERO)};
}
pub fn writer_enter() {
    if let Some(send) = SIGNAL.take() {
        send.send(()).unwrap();
    }
}
pub fn writer_time(time: Duration) {
    WAIT.set(WAIT.get() + time);
}

#[test]
#[ignore]
fn profile_scope() {
    use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
    let root = tempfile::tempdir().unwrap();
    let state = Arc::new(crate::app::AppMutex::new(
        crate::app::AppState::new_unrooted(root.path(), "main", true, "unused"),
    ));
    let project = |id| {
        ScopeSet::builder()
            .exclusive(&OwnerChain::project(id), ScopeLevel::Project)
            .build()
    };
    let clock = crate::timing::FrameClock::new();
    for _ in 0..120 {
        for contested in [false, true] {
            let a = state.scopes().reserve("probe", project("a"), None).unwrap();
            let s = state.clone();
            let waiter = contested.then(|| std::thread::spawn(move || drop(s.lock().unwrap())));
            if contested {
                state.scopes().wait_for_queue_len(1);
            }
            let s = state.clone();
            let c = clock.clone();
            let b = std::thread::spawn(move || {
                let timer = c.frame("entity.seen");
                let t = Instant::now();
                let grant = s.scopes().reserve("probe", project("b"), None).unwrap();
                let u = Instant::now();
                let g = timer.lock_reserved(&s, grant);
                let elapsed = u.elapsed();
                drop(g);
                println!(
                    "HP scope {contested} {} {}",
                    (u - t).as_nanos(),
                    elapsed.as_nanos()
                );
            });
            if let Some(w) = waiter {
                state.scopes().wait_for_queue_len(2);
                std::thread::sleep(Duration::from_millis(10));
                drop(a);
                w.join().unwrap();
            }
            b.join().unwrap();
        }
    }
}

static PUSH: Mutex<Vec<(usize, u128, u128, u64)>> = Mutex::new(Vec::new());
pub fn push(size: usize, first: Duration, total: Duration, cpu: u64) {
    PUSH.lock()
        .unwrap()
        .push((size, first.as_nanos(), total.as_nanos(), cpu));
}
pub fn take_pushes() {
    println!(
        "HP pushes {}",
        json!(std::mem::take(&mut *PUSH.lock().unwrap()))
    );
}
