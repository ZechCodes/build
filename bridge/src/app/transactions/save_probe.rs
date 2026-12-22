//! One-shot barriers on the calling thread at save and lookup boundaries.
use std::cell::RefCell;
thread_local! {
    static NEXT: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
}

pub(in crate::app) fn on_next_save(f: impl FnOnce() + 'static) {
    NEXT.with(|next| assert!(next.replace(Some(Box::new(f))).is_none()));
}

pub(in crate::app) fn at_save_boundary() {
    if let Some(hook) = NEXT.with(RefCell::take) {
        hook();
    }
}

thread_local! {
    static LOOKUP: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
}
pub(in crate::app) fn on_lookup(f: impl FnOnce() + 'static) {
    LOOKUP.with(|next| assert!(next.replace(Some(Box::new(f))).is_none()));
}
pub(in crate::app) fn before_lookup() {
    if let Some(hook) = LOOKUP.with(RefCell::take) {
        hook();
    }
}
