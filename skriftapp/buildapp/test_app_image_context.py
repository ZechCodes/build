from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.parametrize("ignore_name", [".dockerignore", ".containerignore"])
def test_app_image_context_excludes_runtime_test_support(ignore_name):
    containerfile = (ROOT / "skriftapp/Containerfile").read_text().splitlines()
    assert "COPY skriftapp/buildapp ./buildapp" in containerfile

    ignore_rules = (ROOT / ignore_name).read_text().splitlines()
    support_path = "skriftapp/buildapp/dev_runtime_test_support.py"
    assert support_path in ignore_rules, f"{ignore_name} must exclude {support_path}"
    assert Path(__file__).resolve().relative_to(ROOT).as_posix() in ignore_rules


def test_app_image_ships_the_public_guides():
    containerfile = (ROOT / "skriftapp/Containerfile").read_text().splitlines()
    assert "COPY docs/how-to/ /docs/how-to/" in containerfile
    assert "COPY docs/articles/ /docs/articles/" in containerfile
