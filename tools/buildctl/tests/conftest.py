import os

import pytest


@pytest.fixture(autouse=True)
def isolate_bridge_environment(monkeypatch):
    """Require tests that exercise bridge launch variables to set their own values."""
    for name in tuple(os.environ):
        if name.startswith("BRIDGE_"):
            monkeypatch.delenv(name)
