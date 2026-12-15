"""Private entry point for the systemd service that owns the deployment locks."""

from .cli import main

if __name__ == "__main__":
    raise SystemExit(main(_in_service=True))
