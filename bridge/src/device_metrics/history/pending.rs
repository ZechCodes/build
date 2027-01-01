//! Readings not yet written, in a bucket for each second.

use super::bucket::{start_of, Bucket};
use super::store::FINE_SECONDS;
use super::{Sample, SeriesInfo};
use std::collections::{BTreeMap, HashMap};

/// Hours of readings when the file cannot be written; the oldest go first.
const MOST_BUCKETS: usize = 4096;

#[derive(Default)]
pub(super) struct Pending {
    batch: Batch,
    /// When each series was last read, so a reused reading counts once.
    recorded: HashMap<String, i64>,
}

/// Buckets by start and series id, and what each series is.
#[derive(Default)]
pub(super) struct Batch {
    pub series: HashMap<String, SeriesInfo>,
    pub buckets: BTreeMap<(i64, String), Bucket>,
}

impl Pending {
    pub fn add(&mut self, sample: Sample) {
        let id = sample.series.id.clone();
        if self.recorded.insert(id.clone(), sample.at) == Some(sample.at) {
            return;
        }
        let key = (start_of(sample.at, FINE_SECONDS), id.clone());
        let bucket = Bucket::of(
            sample.value,
            sample.peak.unwrap_or(sample.value),
            sample.total,
            sample.at,
        );
        self.batch.series.insert(id, sample.series);
        self.batch.add(key, bucket);
    }

    pub fn take(&mut self) -> Batch {
        std::mem::take(&mut self.batch)
    }

    /// Keep a batch that could not be written, beside anything newer.
    pub fn put_back(&mut self, unwritten: Batch) {
        for (id, info) in unwritten.series {
            self.batch.series.entry(id).or_insert(info);
        }
        for (key, bucket) in unwritten.buckets {
            self.batch.add(key, bucket);
        }
    }
}

impl Batch {
    fn add(&mut self, key: (i64, String), bucket: Bucket) {
        self.buckets
            .entry(key)
            .and_modify(|into| into.merge(&bucket))
            .or_insert(bucket);
        while self.buckets.len() > MOST_BUCKETS {
            self.buckets.pop_first();
        }
    }
}
