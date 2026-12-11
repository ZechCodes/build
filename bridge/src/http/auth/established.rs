//! Admission hints for previously verified bearers of live Openings.
//! Only a fresh issuer lookup can turn an expired credential into authority.

use super::{
    AuthorizationLease, Evidence, FindOpening, HttpGrantBinding, TokenDigest, CACHE_LIMIT,
};
use std::collections::HashMap;
use tokio::time::Instant;

#[derive(Default)]
pub(super) struct EstablishedBearers(HashMap<TokenDigest, EstablishedBearer>);

struct EstablishedBearer {
    binding: HttpGrantBinding,
    opening: AuthorizationLease,
    seen_at: Instant,
}

impl EstablishedBearers {
    pub(super) fn remember(&mut self, evidence: &Evidence, opening: AuthorizationLease) {
        self.0.insert(
            evidence.credential_digest,
            EstablishedBearer {
                binding: evidence.binding.clone(),
                opening,
                seen_at: Instant::now(),
            },
        );
        if self.0.len() > CACHE_LIMIT {
            self.0.retain(|_, hint| hint.opening.is_valid());
        }
        if self.0.len() > CACHE_LIMIT {
            if let Some(digest) = self
                .0
                .iter()
                .min_by_key(|(_, hint)| hint.seen_at)
                .map(|(d, _)| *d)
            {
                self.0.remove(&digest);
            }
        }
    }

    pub(super) fn binding(
        &mut self,
        digest: &TokenDigest,
        find_opening: &FindOpening,
    ) -> Option<HttpGrantBinding> {
        let hint = self.0.get_mut(digest)?;
        if !hint.opening.is_valid() {
            let Some(opening) = find_opening(&hint.binding) else {
                self.forget(digest);
                return None;
            };
            hint.opening = opening;
        }
        Some(hint.binding.clone())
    }

    pub(super) fn forget(&mut self, digest: &TokenDigest) {
        self.0.remove(digest);
    }
}
