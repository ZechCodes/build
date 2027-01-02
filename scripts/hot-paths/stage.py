"""Export a private source tree, wiring opt-in timing probes into its lib tests only."""

import subprocess
import sys
import tarfile
from pathlib import Path

here = Path(__file__).resolve().parent
dest = Path(sys.argv[1]).resolve()
dest.mkdir(mode=0o700)  # refuse an existing tree
with subprocess.Popen(
    ["git", "archive", "HEAD"], stdout=subprocess.PIPE, cwd=here.parents[1]
) as archive:
    with tarfile.open(fileobj=archive.stdout, mode="r|") as files:
        files.extractall(dest, filter="data")
    assert archive.wait() == 0

bridge = dest / "bridge"
src = bridge / "src"


def edit(path, before, after):
    file = src / path
    text = file.read_text()
    assert text.count(before) == 1, (path, before)
    file.write_text(text.replace(before, after))


def add(path, body):
    with (src / path).open("a") as file:
        file.write("\n" + body + "\n")


# A unit test does not need a second library built as an integration-test dependency.
edit("../Cargo.toml", 'build-bridge = { path = ".", features = ["testing"] }', "")
edit("../Cargo.lock", '\n "build-bridge",', "")
for target, helper in (
    ("common", "common/mod"),
    ("relay_session", "support/relay_session"),
    ("peer", "rtc_clear"),
):
    text = (bridge / f"tests/{helper}.rs").read_text()
    if target == "peer":
        text = text.split("/// A page with its peer up")[0]
        text = text.replace(
            'mod common;\n#[path = "support/relay_session.rs"]\nmod relay_session;', ""
        )
        text = text.replace("use relay_session::", "use crate::relay_session::")
        text += (here / "peer.rs").read_text()
    (src / f"{target}.rs").write_text(
        "#![allow(unused)]\n" + text.replace("build_bridge::", "crate::")
    )
    add("lib.rs", f"#[cfg(test)] mod {target};")
add("lib.rs", "#[cfg(test)] mod probe;")
(src / "probe.rs").write_text((here / "probe.rs").read_text())
add("app/tests/runtime/lock_hold_busy.rs", (here / "actions.rs").read_text())
add("store/read_pool.rs", (here / "pool.rs").read_text())
edit(
    "timing/phase_samples.rs",
    "let permit = spent.permit_wait.unwrap_or_default();",
    """if let Some(cpu) = spent.handler_cpu { samples.record(method, "cpu", cpu); }
    let permit = spent.permit_wait.unwrap_or_default();""",
)
edit(
    "carrier/clear.rs",
    "out.send(OutboundEnvelope::Clear {",
    """crate::probe::remember(&session, &binding_id, &out, &payload);
                    out.send(OutboundEnvelope::Clear {""",
)
edit(
    "rtc.rs",
    "let _unsent = outbound.unsent();",
    """let token = crate::probe::token(&outbound);
        let _unsent = outbound.unsent();""",
)
edit(
    "rtc.rs",
    "for message in chunk::split(&json) {",
    """let mut first = true;
        for message in chunk::split(&json) {
            if first { crate::probe::sent(token, &channel, json.len()); first = false; }""",
)
edit(
    "rtc.rs",
    "send.writing.store(!envelopes.is_empty(), Ordering::Release);",
    """crate::probe::last(token);
        send.writing.store(!envelopes.is_empty(), Ordering::Release);""",
)
edit(
    "store/writer.rs",
    "let guard = self.lock_connection();\n        let acquired = Instant::now();",
    """crate::probe::writer_enter();
        let guard = self.lock_connection();
        let acquired = Instant::now();
        crate::probe::writer_time(acquired.duration_since(started));""",
)
edit(
    "http/runtime.rs",
    "mod tests {\n    pub(super) mod advertised;",
    "pub(crate) mod tests {\n    pub(super) mod advertised;",
)
edit("http/runtime.rs", "    mod subscriptions;", "    pub(crate) mod subscriptions;")
edit(
    "http/runtime/tests/subscriptions.rs",
    "mod stream_bounds;",
    "pub(crate) mod stream_bounds;",
)
bounds = "http/runtime/tests/subscriptions/stream_bounds.rs"
edit(
    bounds,
    "let runtime = runtime_with(padded_execution(pushes.clone()), Arc::new(BearerFamilies));",
    """let execution = padded_execution(pushes.clone());
    mount_probe(pushes, execution).await
}
async fn mount_probe(pushes: Arc<Pushes>, execution: Arc<ExecutionService>) -> Bounds {
    let runtime = runtime_with(execution, Arc::new(BearerFamilies));""",
)
add(bounds, (here / "https.rs").read_text())
edit(
    "app/tests/runtime/lock_hold_busy.rs",
    'samples.record_client_total(\n                &format!("mcp.control:{}", action.tool_name()),',
    """println!("HP mcpbytes {} {}",action.tool_name(),wire_len);
            samples.record_client_total(
                &format!("mcp.control:{}", action.tool_name()),""",
)
edit(
    "app/tests/runtime/lock_hold_busy.rs",
    'let response: Value = serde_json::from_str(&response).unwrap();\n            println!("HP mcpbytes',
    """let wire_len = response.len();
            let response: Value = serde_json::from_str(&response).unwrap();
            println!("HP mcpbytes""",
)
edit(
    "execution/session.rs",
    "let mut encoded = EncodedEvent::new(payload, fence)?;\n        encoded.snapshot = snapshot;",
    """let at = std::time::Instant::now();
        let cpu = crate::probe::cpu();
        let mut encoded = EncodedEvent::new(payload, fence)?;
        let size=encoded.bytes().len();
        let first=at.elapsed();
        encoded.snapshot = snapshot;""",
)
edit(
    "execution/session.rs",
    "let result = binding.binding.sink.try_send(encoded);",
    """let result = binding.binding.sink.try_send(encoded);
        crate::probe::push(size, first, at.elapsed(), crate::probe::cpu()-cpu);""",
)
edit(
    "app/read_context.rs",
    "self.publish_snapshot_projection();\n        self.publish_read_metadata_only();",
    """let _projection=crate::timing::phase_samples::phase("metadata.projection");
        self.publish_snapshot_projection();
        drop(_projection);
        let _admission=crate::timing::phase_samples::phase("metadata.admission");
        self.publish_read_metadata_only();""",
)


attention = "app/board/attention.rs"
edit(
    attention,
    "let mut attention: std::collections::HashMap<_, _> = self",
    """let _map = crate::timing::phase_samples::phase("attention.map");
        let mut attention: std::collections::HashMap<_, _> = self""",
)
edit(
    attention,
    "let keys = || attention.keys().map(String::as_str);",
    """drop(_map);
        let _live = crate::timing::phase_samples::phase("attention.keys");
        let keys = || attention.keys().map(String::as_str);""",
)
edit(
    attention,
    "store.save_attention(&attention, &live)",
    """drop(_live);
        let _save = crate::timing::phase_samples::phase("attention.save");
        store.save_attention(&attention, &live)""",
)
