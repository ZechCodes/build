//! What a span of time keeps of its readings, and how spans combine.

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Bucket {
    pub samples: u64,
    pub sum: f64,
    pub maximum: f64,
    pub first_at: i64,
    pub last_at: i64,
    /// Capacity at `last_at`.
    pub total: Option<u64>,
}

impl Bucket {
    pub fn of(value: f64, maximum: f64, total: Option<u64>, at: i64) -> Self {
        Self {
            samples: 1,
            sum: value,
            maximum,
            first_at: at,
            last_at: at,
            total,
        }
    }

    /// Combine two spans. Summing keeps the average weighted by reading.
    pub fn merge(&mut self, other: &Self) {
        if other.last_at >= self.last_at {
            self.total = other.total;
        }
        self.samples += other.samples;
        self.sum += other.sum;
        self.maximum = self.maximum.max(other.maximum);
        self.first_at = self.first_at.min(other.first_at);
        self.last_at = self.last_at.max(other.last_at);
    }
}

/// The start of the span of `width` seconds that holds `at`.
pub(super) fn start_of(at: i64, width: i64) -> i64 {
    at.div_euclid(width) * width
}

/// Fold time-ordered buckets into wider ones.
pub(super) fn widen(
    buckets: impl IntoIterator<Item = (i64, Bucket)>,
    width: i64,
) -> Vec<(i64, Bucket)> {
    let mut wide: Vec<(i64, Bucket)> = Vec::new();
    for (start, bucket) in buckets {
        let start = start_of(start, width);
        match wide.last_mut() {
            Some((last, into)) if *last == start => into.merge(&bucket),
            _ => wide.push((start, bucket)),
        }
    }
    wide
}
