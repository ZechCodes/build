"""Select public-page icons while assembling a hosted channel's app image.

Sign-in, the public shell, and the generated homepage share /landing/favicon.*.
Their URLs stay stable; the dev image receives the same inverted assets as its SPA.
"""

from pathlib import Path
from shutil import copyfile

from buildapp.build_channel import BuildChannel, provide_build_channel


def install_landing_icons(build_channel: BuildChannel, app_dir: Path) -> None:
    if build_channel != "dev":
        return
    for extension in ("png", "svg"):
        copyfile(
            app_dir / "static" / f"favicon-dev.{extension}",
            app_dir / "landing" / f"favicon.{extension}",
        )


if __name__ == "__main__":
    install_landing_icons(provide_build_channel(), Path(__file__).parent)
