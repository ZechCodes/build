//! A one-shot barrier on the calling thread, immediately before opening SQL.
use std::cell::RefCell;
thread_local! {
    static NEXT: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
}

pub(in crate::app) fn on_next_save(f: impl FnOnce() + 'static) {
    NEXT.with(|next| assert!(next.replace(Some(Box::new(f))).is_none()));
}

pub(super) fn before_sql() {
    if let Some(hook) = NEXT.with(RefCell::take) {
        hook();
    }
}
