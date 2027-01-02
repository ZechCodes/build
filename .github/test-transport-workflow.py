"""Transport and bridge harness CI contracts; run with Python's standard library, without CI dispatch.

This deliberately recognizes only the workflow's current job/step layout. YAML
syntax belongs to actionlint and the separate YAML check; these tests exercise
install order and the actual image gate expressions against job outcomes.
"""

import ast
import json
import re
import tomllib
import unittest
from pathlib import Path

WORKFLOW = Path(__file__).parent / "workflows" / "ci.yml"


def job_blocks(source):
    headers = list(re.finditer(r"^  ([a-z][a-z0-9-]*):\s*$", source, re.MULTILINE))
    return {
        header[1]: source[header.end():headers[index + 1].start()
                          if index + 1 < len(headers) else len(source)]
        for index, header in enumerate(headers)
    }


def job_condition(block):
    match = re.search(r"^    if: (.+?)(?=\n    [a-z]|\Z)", block, re.MULTILINE | re.DOTALL)
    if not match:
        raise AssertionError("job needs an explicit condition")
    value = match[1].strip()
    if value.startswith(">-"):
        value = value[2:].strip()
    if not (value.startswith("${{") and value.endswith("}}")):
        raise AssertionError("expected a GitHub expression")
    return value[3:-2].strip()


def evaluate_condition(expression, context, cancelled=False):
    """Interpret CI conditions and the desktop matrix expression without eval."""
    expression = expression.replace("&&", " and ").replace("||", " or ")
    expression = re.sub(r"!(?!=)", " not ", expression)
    tree = ast.parse(" ".join(expression.split()), mode="eval")

    def visit(node):
        if isinstance(node, ast.Constant) and isinstance(node.value, (str, bool)):
            return node.value
        if isinstance(node, ast.Name):
            return context[node.id]
        if isinstance(node, ast.Attribute):
            return visit(node.value)[node.attr]
        if isinstance(node, ast.Subscript):
            return visit(node.value)[visit(node.slice)]
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
            return not visit(node.operand)
        return evaluate_operation(node, visit, cancelled)

    return visit(tree.body)


def evaluate_operation(node, visit, cancelled):
    # GitHub returns the selected operand for && and ||, including the
    # JSON string passed to fromJSON in a matrix expression.
    if isinstance(node, ast.BoolOp):
        for operand in node.values:
            value = visit(operand)
            if bool(value) == isinstance(node.op, ast.Or):
                return value
        return value
    if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
            and node.func.id == "fromJSON" and len(node.args) == 1
            and not node.keywords):
        return json.loads(visit(node.args[0]))
    if isinstance(node, ast.Compare) and len(node.ops) == 1:
        left, right = visit(node.left), visit(node.comparators[0])
        if isinstance(node.ops[0], ast.Eq):
            return left == right
        if isinstance(node.ops[0], ast.NotEq):
            return left != right
    if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
            and node.func.id == "cancelled" and not node.args
            and not node.keywords):
        return cancelled
    raise AssertionError(f"unsupported expression node: {ast.dump(node)}")


def needs(block):
    match = re.search(r"^    needs: \[([^\]]+)\]$", block, re.MULTILINE)
    if not match:
        raise AssertionError("expected an explicit needs list")
    return [value.strip() for value in match[1].split(",")]


class TransportWorkflow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = WORKFLOW.read_text()
        cls.jobs = job_blocks(cls.source)

    def job(self, name):
        self.assertTrue(name in self.jobs, f"missing {name} job")
        return self.jobs[name]

    def assert_node_pins(self, block):
        self.assertRegex(block, r'node-version: [\'"]22\.23\.4[\'"]')
        self.assertRegex(block, r"npm install (?:--global|-g) npm@12\.0\.2(?:\s|$)")

    def assert_consumer_install(self, job, directory, consumer_command):
        block = self.job(job)
        self.assert_node_pins(block)
        transport = re.search(r"run: npm ci --prefix transport/js --ignore-scripts(?:\s|$)", block)
        self.assertIsNotNone(transport, "install transport's lock without lifecycle scripts first")
        consumer = re.search(
            rf"working-directory: {directory}\n\s+run: {re.escape(consumer_command)}(?:\s|$)",
            block,
        )
        self.assertIsNotNone(consumer, "install the consumer's committed lock")
        self.assertLess(transport.start(), consumer.start())

    def test_filter_exports_transport(self):
        self.assertIn("transport: ${{ steps.filter.outputs.transport }}", self.job("changes"))

    def test_no_external_transport_checkout_or_python_override(self):
        self.assertNotRegex(self.source, r"git clone[^\n]*build-secure-transport")
        self.assertNotIn("../build-secure-transport", self.source)
        self.assertNotIn("BUILD_SECURE_TRANSPORT_PY:", self.source)
        self.assertNotIn("/tmp/bst", self.source)

    def test_bridge_uv_pin_precedes_test(self):
        block = self.job("bridge")
        self.assertRegex(block, r'version: [\'"]0\.13\.4[\'"]')
        self.assertLess(block.index("Install uv"), block.index("run: cargo test --all"))

    def test_every_workflow_installs_the_same_exact_rust(self):
        pins = {}
        for path in sorted(WORKFLOW.parent.glob("*.yml")):
            source = path.read_text()
            steps = re.findall(r"^( +)uses: dtolnay/rust-toolchain@.*\n((?:\1.*\n)*)", source, re.MULTILINE)
            if not steps:
                continue
            pin = re.search(r'^  RUST_VERSION: "(\d+\.\d+\.\d+)"$', source, re.MULTILINE)
            self.assertIsNotNone(pin, f"{path.name} must pin an exact Rust release")
            pins[path.name] = pin[1]
            self.assertEqual(len(steps), source.count("dtolnay/rust-toolchain@"), path.name)
            for _, inputs in steps:
                self.assertIn("toolchain: ${{ env.RUST_VERSION }}", inputs, path.name)
        self.assertLessEqual({"ci.yml", "release.yml", "timing.yml"}, pins.keys())
        self.assertEqual(len(set(pins.values())), 1, pins)

    def test_transport_job_runs_every_binding(self):
        block = self.job("transport")
        self.assertRegex(block, r'version: [\'"]0\.13\.4[\'"]')
        self.assert_node_pins(block)
        self.assertIn("npm ci --prefix transport/js --ignore-scripts", block)
        self.assertRegex(block, r"python -m unittest discover -s (?:transport/)?python/tests(?:\s|$)")
        self.assertRegex(block, r"python -m unittest discover -s (?:transport/)?compatibility(?:\s|$)")
        self.assertRegex(block, r"npm test --prefix transport/js(?:\s|$)")
        self.assertRegex(block, r"cargo test(?: --locked)? --lib transport(?:\s|$)")
        self.assertRegex(block, r"cargo test(?: --locked)? --test transport_vectors(?:\s|$)")
        self.assertRegex(block, r"cargo test(?: --locked)? --test interop_python(?:\s|$)")
        self.assertIn("--frozen", block)

    def test_http_runtime_lock_includes_required_bridge_dependencies(self):
        # The harness is a separate workspace. Its bridge entry omits dev
        # dependencies, and Cargo qualifies ambiguous names with a version.
        bridge = WORKFLOW.parents[2] / "bridge"
        manifest = tomllib.loads((bridge / "Cargo.toml").read_text())
        lock = tomllib.loads((bridge / "tests/http_runtime_harness/Cargo.lock").read_text())
        package = next(p for p in lock["package"] if p["name"] == manifest["package"]["name"])
        locked = {dep.split()[0] for dep in package["dependencies"]}
        for name, spec in manifest["dependencies"].items():
            options = spec if isinstance(spec, dict) else {}
            if not options.get("optional"):
                dependency = options.get("package", name)
                self.assertIn(dependency, locked, f"Refresh HTTP runtime Cargo.lock for {dependency}")

    def test_http_runtime_harness_runs_its_own_package(self):
        block = self.job("bridge-http-runtime")
        self.assertNotIn("continue-on-error", block)
        self.assertNotIn("\n    defaults:", block, "manifest paths are relative to the repository root")
        manifest = "bridge/tests/http_runtime_harness/Cargo.toml"
        for command in (
            f"cargo test --locked --manifest-path {manifest}",
            f"cargo fmt --check --manifest-path {manifest}",
            f"cargo clippy --locked --manifest-path {manifest} --all-targets -- -D warnings",
        ):
            self.assertRegex(block, rf"run: nice -n 10 {re.escape(command)}(?:\n|$)")

    def test_full_suites_run_on_every_dispatch_and_only_on_dispatch(self):
        for name in ("bridge", "bridge-http-runtime", "interop", "transport", "web", "web-e2e",
                     "spa", "landing", "scripts", "skriftapp", "skriftapp-postgres", "shell", "buildctl"):
            with self.subTest(job=name):
                block = self.job(name)
                self.assertNotIn("\n    needs:", block)
                self.assertIn(name, needs(self.job("validation")))
                for event in ("push", "workflow_dispatch"):
                    context = {"github": {"event_name": event}}
                    self.assertEqual(evaluate_condition(job_condition(block), context),
                                     event == "workflow_dispatch")

    def test_existing_bridge_interop_remains(self):
        block = self.job("interop")
        self.assertIn("cargo test --test interop_python -- --nocapture", block)

    def test_spa_install_order_and_tests(self):
        self.assert_consumer_install("spa", "spa", "npm ci --legacy-peer-deps")
        block = self.job("spa")
        for command in ("npm run lint", "npx vitest run", "npm run test:captures"):
            self.assertIn(command, block)

    def test_web_install_order_and_tests(self):
        self.assert_consumer_install("web", "web", "npm ci")
        block = self.job("web")
        self.assertRegex(block, r"working-directory: web\n\s+run: npm test(?:\s|$)")

    def test_web_requires_bridge_extension_tests_and_locked_typecheck(self):
        block = self.job("web")
        directory = "bridge/tests/fixtures"
        install = f"nice -n 10 npm ci --prefix {directory} --ignore-scripts"
        self.assertIn(install, block)
        self.assertNotIn("continue-on-error", block)
        self.assertNotIn("\n    defaults:", block, "these commands run from the repository root")
        package = json.loads((WORKFLOW.parents[2] / directory / "package.json").read_text())
        lock = json.loads((WORKFLOW.parents[2] / directory / "package-lock.json").read_text())
        for script in ("test:compaction", "typecheck:compaction"):
            command = f"nice -n 10 npm run --prefix {directory} {script}"
            self.assertIn(command, block)
            self.assertLess(block.index(install), block.index(command))
            self.assertNotRegex(package["scripts"][script], r"[;&|]", "a failed checker must fail its CI step")
        for dependency, version in package["devDependencies"].items():
            self.assertRegex(version, r"^\d+\.\d+\.\d+$", "checker dependencies must be pinned")
            self.assertEqual(lock["packages"][f"node_modules/{dependency}"]["version"], version)
        self.assertEqual(package["scripts"]["test:compaction"], "node --test pi-compaction-extension.test.mjs pi-default-extension.test.mjs")
        self.assertEqual(package["scripts"]["typecheck:compaction"], "node check-pi-compaction-types.mjs node_modules/typescript/bin/tsc node_modules/@types")

    def test_images_publishers_and_deployments_require_direct_success(self):
        for tier in ("app", "relay"):
            build = f"build-{tier}"
            for name in (build, f"publish-{tier}-latest", f"deploy-{tier}"):
                block = self.job(name)
                expression = job_condition(block)
                self.assertIn("!cancelled()", expression)
                required = {"validation", "changes" if name == build else build}
                dependencies = required | ({"changes"} if name.startswith("deploy-") else set())
                self.assertEqual(dependencies, set(needs(block)))
                for event in ("push", "workflow_dispatch"):
                    jobs = {job: {"result": "success"} for job in needs(block)}
                    if "changes" in jobs:
                        jobs["changes"]["outputs"] = {tier: "true"}
                    github = {"event_name": event, "ref": "refs/heads/main"}
                    context = {"github": github, "needs": jobs}
                    self.assertTrue(evaluate_condition(expression, context), name)
                    self.assertFalse(evaluate_condition(expression, context, cancelled=True))
                    for job in required:
                        for result in ("failure", "cancelled", "skipped", "error", ""):
                            with self.subTest(job=name, need=job, result=result):
                                jobs[job]["result"] = result
                                self.assertFalse(evaluate_condition(expression, context))
                        jobs[job]["result"] = "success"
                    github["ref"] = "refs/heads/dev"
                    self.assertFalse(evaluate_condition(expression, context))
                    github.update(ref="refs/heads/main", event_name="pull_request")
                    self.assertFalse(evaluate_condition(expression, context))
                    if name == build:
                        github["event_name"] = event
                        jobs["changes"]["outputs"][tier] = "false"
                        self.assertFalse(evaluate_condition(expression, context))


if __name__ == "__main__":
    unittest.main(verbosity=2)
