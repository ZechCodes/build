//! Running a pinned revision: inputs, verdicts and the failure codes.

use super::*;

#[test]
fn the_exact_body_bytes_arrive_on_stdin() {
    let fixture = Fixture::new();
    let revision = fixture.pin("hex.sh", "od -An -v -tx1 | tr -d ' \\n'");
    let mut body: Vec<u8> = (0..=255u8).collect();
    body.extend_from_slice(b"$(touch pwned)`id`\n\r\0");
    let expected: String = body.iter().map(|byte| format!("{byte:02x}")).collect();
    let input = fixture.run(&revision, &request(&body)).unwrap();
    assert_eq!(input.text(), expected);
}

#[test]
fn request_fields_arrive_as_variables_and_never_as_syntax() {
    let fixture = Fixture::new();
    let marker = fixture.root().join("pwned");
    let hostile = format!("'\"; touch {0}; $(touch {0}) `touch {0}`", marker.display());
    let revision = fixture.pin(
        "env.sh",
        "printf '%s|%s|%s|%s|%s' \"$BUILD_WEBHOOK_DELIVERY_ID\" \"$BUILD_WEBHOOK_RECEIVED_AT\" \
         \"$BUILD_WEBHOOK_SCRIPT_REVISION\" \"$BUILD_WEBHOOK_HEADER_STRIPE_SIGNATURE\" \
         \"$BUILD_WEBHOOK_HEADER_X_HUB_SIGNATURE_256\"",
    );
    let request = WebhookRequest::new(
        DeliveryId::new("dlv_42").unwrap(),
        b"{}".to_vec(),
        "2026-12-13T03:00:00.123Z".parse().unwrap(),
        vec![
            SignatureMetadata::new("Stripe-Signature", hostile.as_bytes()).unwrap(),
            SignatureMetadata::new("x-hub-signature-256", b"sha256=00ff").unwrap(),
        ],
    )
    .unwrap();
    let input = fixture.run(&revision, &request).unwrap();
    assert_eq!(
        input.text(),
        format!("dlv_42|2026-12-13T03:00:00.123Z|{revision}|{hostile}|sha256=00ff")
    );
    assert!(
        !marker.exists(),
        "a request field was evaluated as shell syntax"
    );
}

#[test]
fn a_zero_exit_with_valid_output_is_agent_input() {
    let fixture = Fixture::new();
    let revision = fixture.pin("ok.sh", "printf 'line one\\n\\tindented\\r\\n'");
    let input = fixture.run(&revision, &request(b"")).unwrap();
    assert_eq!(input.text(), "line one\n\tindented\r\n");
    assert_eq!(input.delivery_id().as_str(), "dlv_1");
    assert_eq!(input.revision(), &revision);
    assert_eq!(input.into_text(), "line one\n\tindented\r\n");
}

#[test]
fn a_nonzero_exit_is_a_failure_without_its_output() {
    let fixture = Fixture::new();
    let failure = fixture
        .output_of("echo STDOUT-SECRET; echo STDERR-SECRET >&2; exit 3")
        .unwrap_err();
    assert_eq!(failure, HandlerFailure::ExitFailed(ExitFailure::Code(3)));
    assert_eq!(failure.code(), "handler_exit_failed");
    let shown = format!("{failure} {failure:?}");
    assert!(!shown.contains("SECRET"), "{shown}");
}

#[test]
fn a_signal_death_is_an_exit_failure() {
    let fixture = Fixture::new();
    assert_eq!(
        fixture.output_of("echo partial; kill -9 $$").unwrap_err(),
        HandlerFailure::ExitFailed(ExitFailure::Signal(9))
    );
}

#[test]
fn empty_output_is_its_own_failure() {
    let fixture = Fixture::new();
    assert_eq!(
        fixture.output_of("true").unwrap_err(),
        HandlerFailure::OutputEmpty
    );
    assert_eq!(
        fixture.output_of("printf ' \\n\\t\\n'").unwrap_err(),
        HandlerFailure::OutputEmpty
    );
}

#[test]
fn output_that_is_not_plain_text_is_invalid() {
    let fixture = Fixture::new();
    for body in [
        "printf '\\377\\376'",
        "printf 'clear\\033[2J'",
        "printf 'nul\\000byte'",
        "printf 'bell\\007'",
        "printf 'del\\177'",
        "printf '\\302\\233'",
    ] {
        assert_eq!(
            fixture.output_of(body).unwrap_err(),
            HandlerFailure::OutputInvalid,
            "{body}"
        );
    }
}

#[test]
fn output_is_bounded() {
    let fixture = Fixture::new();
    let at_limit = fixture.pin("at.sh", "head -c 1024 /dev/zero | tr '\\0' a");
    let input = fixture
        .run_with(
            &at_limit,
            &request(b""),
            limits(Duration::from_secs(10), 1024),
        )
        .unwrap();
    assert_eq!(input.text().len(), 1024);

    let over = fixture.pin("over.sh", "head -c 1025 /dev/zero | tr '\\0' a");
    assert_eq!(
        fixture
            .run_with(&over, &request(b""), limits(Duration::from_secs(10), 1024))
            .unwrap_err(),
        HandlerFailure::OutputTooLarge
    );

    let endless = fixture.pin("endless.sh", "yes");
    let started = Instant::now();
    assert_eq!(
        fixture
            .run_with(
                &endless,
                &request(b""),
                limits(Duration::from_secs(20), 1024)
            )
            .unwrap_err(),
        HandlerFailure::OutputTooLarge
    );
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "overflow waited for the deadline"
    );
}

#[test]
fn a_script_that_outlives_its_deadline_times_out() {
    let fixture = Fixture::new();
    let revision = fixture.pin("slow.sh", "echo started; sleep 30; echo finished");
    let started = Instant::now();
    let failure = fixture
        .run_with(
            &revision,
            &request(b""),
            limits(Duration::from_millis(300), 1024),
        )
        .unwrap_err();
    assert_eq!(failure, HandlerFailure::TimedOut);
    assert!(started.elapsed() < Duration::from_secs(5));
    assert!(fixture.runs_dir_is_empty());
}

#[test]
fn limits_are_bounded() {
    assert!(HandlerLimits::new(Duration::ZERO, 1024).is_none());
    assert!(HandlerLimits::new(Duration::from_secs(1), 0).is_none());
    assert!(HandlerLimits::new(MAX_DEADLINE + Duration::from_millis(1), 1024).is_none());
    assert!(HandlerLimits::new(Duration::from_secs(1), MAX_OUTPUT_BYTES + 1).is_none());
    assert!(HandlerLimits::new(MAX_DEADLINE, MAX_OUTPUT_BYTES).is_some());
}

#[test]
fn a_script_that_ignores_a_large_body_still_succeeds() {
    let fixture = Fixture::new();
    let revision = fixture.pin("ignore.sh", "echo ignored");
    let body = vec![b'x'; MAX_BODY_BYTES];
    assert_eq!(
        fixture.run(&revision, &request(&body)).unwrap().text(),
        "ignored\n"
    );
}

#[test]
fn a_missing_interpreter_is_a_setup_failure() {
    let fixture = Fixture::new();
    let path = fixture.root().join("project").join("broken.sh");
    fs::write(&path, "#!/nonexistent/interpreter\necho hi\n").unwrap();
    let revision = fixture.store.pin(&path).unwrap();
    assert_eq!(
        fixture.run(&revision, &request(b"")).unwrap_err(),
        HandlerFailure::SetupFailed
    );
}

#[test]
fn failure_codes_are_distinct_and_stable() {
    let codes: Vec<&str> = [
        HandlerFailure::RunnerUnsupported,
        HandlerFailure::RevisionUnavailable,
        HandlerFailure::SetupFailed,
        HandlerFailure::TimedOut,
        HandlerFailure::ExitFailed(ExitFailure::Code(1)),
        HandlerFailure::OutputTooLarge,
        HandlerFailure::OutputInvalid,
        HandlerFailure::OutputEmpty,
    ]
    .iter()
    .map(|failure| {
        assert_eq!(failure.to_string(), failure.code());
        failure.code()
    })
    .collect();
    assert_eq!(
        codes,
        [
            "handler_runner_unsupported",
            "handler_revision_unavailable",
            "handler_setup_failed",
            "handler_timed_out",
            "handler_exit_failed",
            "handler_output_too_large",
            "handler_output_invalid",
            "handler_output_empty",
        ]
    );
}

#[test]
fn concurrent_runs_of_different_revisions_stay_apart() {
    let fixture = Fixture::new();
    let script = |label: &str| {
        format!(
            "cat >/dev/null; sleep 0.1; printf '%s %s' {label} \"$BUILD_WEBHOOK_SCRIPT_REVISION\""
        )
    };
    let first = fixture.pin("first.sh", &script("first"));
    let second = fixture.pin("second.sh", &script("second"));
    std::thread::scope(|scope| {
        let runs: Vec<_> = (0..8)
            .map(|index| {
                let (label, revision) = if index % 2 == 0 {
                    ("first", &first)
                } else {
                    ("second", &second)
                };
                let fixture = &fixture;
                scope.spawn(move || {
                    let body = format!("call {index}");
                    let input = fixture.run(revision, &request(body.as_bytes())).unwrap();
                    assert_eq!(input.text(), format!("{label} {revision}"));
                })
            })
            .collect();
        for run in runs {
            run.join().unwrap();
        }
    });
    assert!(fixture.runs_dir_is_empty());
}

#[test]
fn each_run_gets_a_private_empty_scratch_directory() {
    let fixture = Fixture::new();
    let text = fixture
        .output_of(
            "touch leftover; [ \"$HOME\" = \"$PWD\" ] && [ \"$TMPDIR\" = \"$PWD\" ] && \
             stat -c %a . && ls -A | wc -l",
        )
        .unwrap();
    assert_eq!(text, "700\n1\n");
    assert!(fixture.runs_dir_is_empty(), "scratch survived the run");
}
