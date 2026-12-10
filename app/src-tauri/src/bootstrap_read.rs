//! Bound native bootstrap concurrency even when the renderer retires a suspended IPC read.
use std::sync::atomic::{AtomicBool, Ordering};

static READING: AtomicBool = AtomicBool::new(false);
static OBSERVING: AtomicBool = AtomicBool::new(false);

pub(crate) struct BootstrapRead(&'static AtomicBool);
impl BootstrapRead {
    pub(crate) fn begin() -> Result<Self, &'static str> {
        Self::acquire(&READING, "CONNECTION_BOOTSTRAP_BUSY")
    }
    pub(crate) fn observation() -> Result<Self, &'static str> {
        Self::acquire(&OBSERVING, "SERVICE_LIFECYCLE_OBSERVE_FAILED")
    }
    fn acquire(state: &'static AtomicBool, code: &'static str) -> Result<Self, &'static str> {
        state
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self(state))
            .map_err(|_| code)
    }
}
impl Drop for BootstrapRead {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_retired_reader_cannot_queue_unbounded_native_jobs() {
        let read = BootstrapRead::begin().unwrap();
        assert!(BootstrapRead::begin().is_err());
        let observation = BootstrapRead::observation().unwrap();
        assert!(BootstrapRead::observation().is_err());
        drop(observation);
        drop(read);
        assert!(BootstrapRead::begin().is_ok());
    }
}
