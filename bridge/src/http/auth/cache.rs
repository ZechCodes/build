use super::*;

impl HttpAuthVerifier {
    pub(super) async fn evidence(
        &self,
        token: &str,
        source: Option<IpAddr>,
        mode: VerificationMode,
    ) -> Verification {
        let (mut pending, waiting) = match self.prepare(token, source, mode)? {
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
        result
    }

    fn prepare(
        &self,
        token: &str,
        source: Option<IpAddr>,
        mode: VerificationMode,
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
        if let (VerificationMode::Cached, Some(evidence)) = (mode, evidence) {
            return Ok(Prepared::Ready(evidence.clone()));
        }
        let lane = self.admit_source(source, mode, evidence.is_some(), now)?;
        let waiting = self.inner.waiters.try_acquire(lane)?;
        cache.retain(|_, entry| {
            entry.pending.is_some() || entry.evidence.as_ref().is_some_and(|e| e.deadline > now)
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
            state: Arc::new(TokenState {
                revoked: AtomicBool::new(false),
                verifier_closed: self.inner.closed.clone(),
                authority_changed: self.inner.authority_changed.clone(),
            }),
            evidence: None,
            pending: None,
        });
        let (sender, receiver) = watch::channel(None);
        entry.pending = Some(receiver.clone());
        self.start_lookup(
            digest,
            token.to_owned(),
            entry.state.clone(),
            sender,
            job,
            lane,
        );
        Ok(Prepared::Pending(receiver, waiting))
    }

    fn admit_source(
        &self,
        source: Option<IpAddr>,
        mode: VerificationMode,
        known: bool,
        now: Instant,
    ) -> Result<Lane, AuthError> {
        if known || mode == VerificationMode::OpeningRenewal {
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
        job: AdmissionPermit,
        lane: Lane,
    ) {
        let inner = self.inner.clone();
        tokio::spawn(async move {
            let result = inner.lookup(&token, digest, state.clone(), lane).await;
            let result = inner.finish(digest, &state, result);
            let _ = sender.send(Some(result));
            drop(job);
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
        if let (Some(old), Ok(new)) = (&entry.evidence, &result) {
            if old.binding != new.binding {
                result = Err(AuthError::BindingMismatch);
            }
        }
        entry.pending = None;
        match &result {
            Ok(evidence) => entry.evidence = Some(evidence.clone()),
            Err(AuthError::InvalidCredential | AuthError::BindingMismatch | AuthError::Expired) => {
                state.revoked.store(true, Ordering::Release);
                self.authority_changed.notify_waiters();
                cache.remove(&digest);
            }
            Err(_) if entry.evidence.is_none() => {
                cache.remove(&digest);
            }
            Err(_) => (),
        }
        result
    }
}
