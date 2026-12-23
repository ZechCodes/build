//! One-shot barriers on the calling thread at save, lookup and snapshot install boundaries.
use std::cell::RefCell;
use std::collections::VecDeque;

type InstallProbes = VecDeque<Box<dyn FnOnce()>>;

thread_local! {
    static SNAPSHOT_INSTALLS: RefCell<InstallProbes> = const { RefCell::new(VecDeque::new()) };
}

pub(in crate::app) fn before_next_snapshot_install(f: impl FnOnce() + 'static) {
    SNAPSHOT_INSTALLS.with_borrow_mut(|installs| installs.push_back(Box::new(f)));
}

pub(in crate::app) fn at_snapshot_install() {
    if let Some(hook) = SNAPSHOT_INSTALLS.with_borrow_mut(VecDeque::pop_front) {
        hook();
    }
}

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
