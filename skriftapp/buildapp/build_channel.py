"""Read the hosted Build channel from the app YAML selected by Skrift."""

from functools import lru_cache
from pathlib import Path
from typing import Literal

import yaml
from skrift.config import get_config_path

BuildChannel = Literal["dev", "prod"]


@lru_cache(maxsize=1)
def _read_build_channel(config_path: Path) -> BuildChannel:
    # Read the literal value so image assembly uses the same setting without
    # resolving unrelated environment variables in the deployment config.
    try:
        with config_path.open() as config_file:
            config = yaml.safe_load(config_file)
    except FileNotFoundError:
        return "dev"
    return "prod" if isinstance(config, dict) and config.get("build_channel") == "prod" else "dev"


def provide_build_channel() -> BuildChannel:
    return _read_build_channel(get_config_path().absolute())


if __name__ == "__main__":
    print(provide_build_channel())
