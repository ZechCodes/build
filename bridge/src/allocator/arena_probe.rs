//! Offline probe available only in integration-test builds of the bridge.

use std::sync::{mpsc, Mutex};

pub(super) fn print_malloc_info() {
    const WORKERS: usize = 96;

    let park = Mutex::new(());
    let (ready, workers) = mpsc::channel();
    std::thread::scope(|scope| {
        // Keep each allocating thread alive until glibc reports its arenas.
        // An exited thread can leave an arena available for the next worker.
        let hold = park.lock().unwrap();
        for _ in 0..WORKERS {
            let (ready, park) = (ready.clone(), &park);
            scope.spawn(move || {
                let buffer = vec![1_u8; 16 * 1024];
                std::hint::black_box(&buffer);
                ready.send(()).unwrap();
                drop(ready);
                let _hold = park.lock().unwrap();
                std::hint::black_box(buffer);
            });
        }
        drop(ready);
        for _ in 0..WORKERS {
            workers.recv().unwrap();
        }

        // SAFETY: the probe owns the duplicated stdout descriptor. fdopen
        // transfers it to the stream, which fclose flushes and closes.
        unsafe {
            let fd = libc::dup(libc::STDOUT_FILENO);
            assert!(fd >= 0, "duplicate stdout");
            let stream = libc::fdopen(fd, c"w".as_ptr());
            if stream.is_null() {
                libc::close(fd);
                panic!("open malloc_info output stream");
            }
            let result = libc::malloc_info(0, stream);
            assert_eq!(libc::fclose(stream), 0, "flush malloc_info output");
            assert_eq!(result, 0, "collect malloc_info");
        }
        drop(hold);
    });
}
