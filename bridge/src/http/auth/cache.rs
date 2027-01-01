use super::*;

struct LookupAdmission {
    lane: Lane,
    _job: AdmissionPermit,
    _opening: Option<OpeningRenewalPermit>,
}

impl HttpAuthVerifier {
    pub(super) async fn evidence(
        &self,
        token: &str,
        source: Option<IpAddr>,
        mode: VerificationMode,
    ) -> Verification {
        let (mut pending, waiting) = match self.prepare(token, source, &mode)? {
            Prepared::Ready(evidence) => return Ok(evidence),
            Prepared::Pending(receiver, permit) => (receiver, permit),
        };
        let result = tokio::time::timeout(NETWORK_DEADLINE * 2, async {
            pending
                .wait_for(|value| value.is_some())
                .await
                .map_err(|_| AuthError::Unavailable)?
                .clone()
                .ok_or(AuthError::Unavailable)?
        })
        .await
        .map_err(|_| AuthError::Unavailable)?;
        drop(waiting);
        // This request owns its Opening slot even when it joins another job.
        match result {
            Err(AuthError::IssuerOutage)
                if !matches!(mode, VerificationMode::OpeningRenewal(_)) =>
            {
                Err(AuthError::Unavailable)
            }
            other => other,
        }
    }

    /// A private copy for one timely renewal. Never publish this deadline
    /// through cached(), even to another Opening using the same bearer.
    pub(in crate::http) fn continue_opening(
        &self,
        digest: TokenDigest,
    ) -> Result<VerifiedHttpGrant, AuthError> {
        let mut cache = self
            .inner
            .cache
            .lock()
            .map_err(|_| AuthError::Unavailable)?;
        let entry = cache.get_mut(&digest).ok_or(AuthError::Unavailable)?;
        let prior = entry.evidence.as_ref().ok_or(AuthError::Unavailable)?;
        let now = Instant::now();
        let deadline = now + self.inner.freshness.window;
        let grant = VerifiedHttpGrant::mint(Arc::new(Evidence {
            binding: prior.binding.clone(),
            credential_digest: digest,
            token_state: entry.state.clone(),
            deadline,
            refresh_at: now + self.inner.freshness.refresh_after,
        }))?;
        entry.retain_until = Some(deadline);
        Ok(grant)
    }

    fn prepare(
        &self,
        token: &str,
        source: Option<IpAddr>,
        mode: &VerificationMode,
    ) -> Result<Prepared, AuthError> {
        if self.inner.closed.load(Ordering::Acquire) {
            return Err(AuthError::Closed);
        }
        let digest = token_digest(token)?;
        let mut cache = self
            .inner
            .cache
            .lock()
            .map_err(|_| AuthError::Unavailable)?;
        let now = Instant::now();
        let evidence = cached(&cache, &digest, now);
        if matches!(mode, VerificationMode::Cached) {
            if let Some(evidence) = evidence {
                return Ok(Prepared::Ready(evidence.clone()));
            }
        }
        let expected_binding = match evidence {
            Some(_) => None,
            None => self.inner.established_binding(&digest)?,
        };
        let lane = self.admit_source(
            source,
            mode,
            evidence.is_some() || expected_binding.is_some(),
            now,
        )?;
        let waiting = self.inner.waiters.try_acquire(lane)?;
        cache.retain(|_, entry| {
            entry.pending.is_some()
                || entry.retain_until.is_some_and(|until| until > now)
                || entry.evidence.as_ref().is_some_and(|e| e.deadline > now)
        });
        if cache.len() >= CACHE_LIMIT && !cache.contains_key(&digest) {
            return Err(AuthError::Overloaded);
        }
        if let Some(receiver) = cache.get(&digest).and_then(|entry| entry.pending.as_ref()) {
            return Ok(Prepared::Pending(receiver.clone(), waiting));
        }
        // The task owns this permit, so cancelling its caller cannot expand the
        // background queue. Waiters and outstanding work have separate limits.
        let job = self.inner.jobs.try_acquire(lane)?;
        let entry = cache.entry(digest).or_insert_with(|| CacheEntry {
            retain_until: None,
            state: Arc::new(TokenState {
                revoked: AtomicBool::new(false),
                verifier_closed: self.inner.closed.clone(),
                authority_changed: self.inner.authority_changed.clone(),
            }),
            evidence: None,
            expected_binding: None,
            pending: None,
        });
        let (sender, receiver) = watch::channel(None);
        entry.pending = Some(receiver.clone());
        entry.expected_binding = expected_binding;
        let opening = match mode {
            VerificationMode::OpeningRenewal(permit) => Some(permit.clone()),
            _ => None,
        };
        self.start_lookup(
            digest,
            token.to_owned(),
            entry.state.clone(),
            sender,
            LookupAdmission {
                lane,
                _job: job,
                _opening: opening,
            },
        );
        Ok(Prepared::Pending(receiver, waiting))
    }

    fn admit_source(
        &self,
        source: Option<IpAddr>,
        mode: &VerificationMode,
        known: bool,
        now: Instant,
    ) -> Result<Lane, AuthError> {
        if known
            || matches!(
                mode,
                VerificationMode::GrantRefresh | VerificationMode::OpeningRenewal(_)
            )
        {
            return Ok(Lane::Established);
        }
        self.inner
            .unknown_sources
            .lock()
            .map_err(|_| AuthError::Unavailable)?
            .admit(source, now)?;
        Ok(Lane::Unknown)
    }

    fn start_lookup(
        &self,
        digest: TokenDigest,
        token: String,
        state: Arc<TokenState>,
        sender: watch::Sender<Option<Verification>>,
        admission: LookupAdmission,
    ) {
        let inner = self.inner.clone();
        tokio::spawn(async move {
            let result = inner
                .lookup(&token, digest, state.clone(), admission.lane)
                .await;
            let result = inner.finish(digest, &state, result);
            let _ = sender.send(Some(result));
            // A disconnected caller can release its waiter while this job is
            // still running. Keep both job permits until verification settles.
            drop(admission);
        });
    }
}

fn cached<'a>(
    cache: &'a HashMap<TokenDigest, CacheEntry>,
    digest: &TokenDigest,
    now: Instant,
) -> Option<&'a Arc<Evidence>> {
    let entry = cache.get(digest)?;
    let evidence = entry.evidence.as_ref()?;
    (!entry.state.revoked.load(Ordering::Acquire) && evidence.deadline > now).then_some(evidence)
}

impl VerifierInner {
    fn established_binding(
        &self,
        digest: &TokenDigest,
    ) -> Result<Option<HttpGrantBinding>, AuthError> {
        let Some(find) = self.find_opening.get() else {
            return Ok(None);
        };
        let mut established = self
            .established
            .lock()
            .map_err(|_| AuthError::Unavailable)?;
        Ok(established.binding(digest, find.as_ref()))
    }

    fn remember_binding(&self, evidence: &Evidence) {
        let Some(opening) = self
            .find_opening
            .get()
            .and_then(|find| find(&evidence.binding))
        else {
            return;
        };
        if let Ok(mut established) = self.established.lock() {
            if !self.closed.load(Ordering::Acquire) {
                established.remember(evidence, opening);
            }
        }
    }

    fn finish(
        &self,
        digest: TokenDigest,
        state: &Arc<TokenState>,
        mut result: Verification,
    ) -> Verification {
        let Ok(mut cache) = self.cache.lock() else {
            return Err(AuthError::Unavailable);
        };
        let Some(entry) = cache.get_mut(&digest) else {
            return Err(AuthError::Unavailable);
        };
        if !Arc::ptr_eq(&entry.state, state) {
            return Err(AuthError::Unavailable);
        }
        let expected = entry.expected_binding.take();
        let prior_binding = entry
            .evidence
            .as_ref()
            .map(|seen| &seen.binding)
            .or(expected.as_ref());
        if prior_binding
            .zip(result.as_ref().ok())
            .is_some_and(|(old, new)| *old != new.binding)
        {
            result = Err(AuthError::BindingMismatch);
        }
        entry.pending = None;
        match &result {
            Ok(evidence) => {
                entry.evidence = Some(evidence.clone());
                self.remember_binding(evidence);
            }
            Err(AuthError::InvalidCredential | AuthError::BindingMismatch | AuthError::Expired) => {
                state.revoked.store(true, Ordering::Release);
                self.authority_changed.notify_waiters();
                cache.remove(&digest);
                if let Ok(mut established) = self.established.lock() {
                    established.forget(&digest);
                }
            }
            Err(_) if entry.evidence.is_none() => {
                cache.remove(&digest);
            }
            Err(_) => (),
        }
        result
    }
}
