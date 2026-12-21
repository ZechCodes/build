import os

import pytest


@pytest.fixture(autouse=True)
def isolate_bridge_environment(monkeypatch):
    """Require tests that exercise bridge launch variables to set their own values."""
    for name in tuple(os.environ):
        if name.startswith("BRIDGE_"):
            monkeypatch.delenv(name)


@pytest.fixture(autouse=True)
def isolate_heavy_build_policy(monkeypatch):
    """Keep this machine's heavy-build policy out of tests; each test installs its own."""
    for name in ("BUILD_HEAVY_POLICY", "XDG_CONFIG_HOME", "CARGO_TARGET_DIR"):
        monkeypatch.delenv(name, raising=False)
