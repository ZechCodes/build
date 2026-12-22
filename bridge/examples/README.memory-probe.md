# Offline bridge memory probe

This branch is an experiment for Build task #1749. The example has no daemon
entry point and only uses generated data. It does not open a database, read
bridge state, start a socket, or inspect another process.

On 64-bit Linux with glibc, run from `bridge/` with a new output directory.

```sh
nice -n 10 cargo build --release --locked -j 6 --features memory-probe --example memory_probe
python3 examples/run_memory_probe.py target/release/examples/memory_probe /tmp/bridge-memory-run
```

The runner starts a fresh process for each sample, interleaving the four modes
across five repeats. Each process sets its own data limit and the runner stops
only its child if RSS reaches 6 GiB or the run exceeds ten minutes. The modes
use the system allocator with defaults, with `M_ARENA_MAX=8`, with
`PR_SET_THP_DISABLE=1`, and with both. The runner removes inherited allocator
and loader overrides. It does not change kernel settings. Record the host's
THP policy separately when comparing machines.

The repository's busy-lock fixture supplies the scale reference of 200
conversations, 190 worktrees and 700 tasks. Synthetic conversations contain
50–100 messages with generated 256-byte to 12-KiB bodies and tool activity.
The example keeps `Thread`, published `ReadViewSlot`/`SharedHistory`, task
chunks, and `DiffCache` state live. Each of 239 workers renders pages, assembles
reply envelopes, and allocates temporary diff summaries. A quarter of the
turns build and drop a candidate containing two to five owner histories per
unit of scale. Some turns materialize the board and 12 refresh an owner
history each round. Work is issued in batches of 12. The main thread samples after each
round, when all workers have released their temporary replies. `--scale`
increases the fixture counts together, up to four times, with the same worker
count. No object count or payload-size distribution was available from the
live sample.

Live bytes are Rust layout sizes net of frees, including reallocations and
cross-thread frees. The counted allocator delegates to `System`. RSS and
anonymous huge pages come from the probe's own `smaps_rollup`. Faults come
from `getrusage(RUSAGE_SELF)`. The rate covers work rounds and excludes seed
construction, the post-work idle period, and the trim diagnostic. The runner
reports number of faults per worker turn alongside faults per second so that
throughput changes are visible. `tail_rss_change_mib` compares the median RSS
of the last five rounds with the preceding five, using smaller windows for a
short smoke run.

The main RSS sample is taken after a twelve-second idle period with workers and
fixture still alive, with samples before idle and at three seconds. Those
samples also sum the RSS and anonymous huge pages of unnamed `rw-p` mappings
from the probe's own `smaps`, excluding named mappings such as `[heap]`.
A subsequent `malloc_trim(0)` samples what glibc can
return immediately without dropping the fixture. `malloc_info` provides arena
count and allocator totals before and after trim. Rust layout sizes exclude
native allocations and allocator overhead, and some allocated bytes may be
nonresident. The difference between RSS and live bytes is therefore not an
exact count of allocator retention. Trim savings are evidence of reclaimable
allocator pages in this process. This setup does not measure the daemon's
native libraries, I/O, caches, traffic, fork rate, or client latency.

## Forced collapse experiment

Run the three-setting comparison at each fixture size using separate outputs.

```sh
python3 examples/run_memory_probe.py target/release/examples/memory_probe /tmp/collapse-reference --collapse --rounds 24 --repeats 3
python3 examples/run_memory_probe.py target/release/examples/memory_probe /tmp/collapse-larger --collapse --rounds 24 --repeats 3 --scale 4
```

With workers parked after the idle sample, the executable enumerates its own
unnamed writable private mappings and `[heap]`. `mincore` selects wholly
contained 2 MiB-aligned regions with at least one resident 4 KiB page. The
experiment budgets a full 2 MiB of growth per selected range below the
runner's RSS stop. It records how many resident candidates were attempted,
accepted, refused by the kernel, or skipped at the ceiling. Accepted advice
includes any ranges that were already huge.

`MADV_COLLAPSE` requests synchronous collapse of this candidate set. It is an
upper-bound probe of short-term backing growth. Natural khugepaged promotion
depends on VMA history, kernel policy, and time. Memory is sampled on either
side of the sweep, then eight more rounds test whether the effect persists.
Post-sweep work time and faults exclude the collapse syscall time. The
process-local THP-off control checks that every attempted range is refused.
