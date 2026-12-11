"""Render the install section shared by bridge release and promotion."""

import argparse
import sys


INSTALL_NOTES = {
    "stable": "Install:\n\n    curl -fsSL https://getbuild.ing/install.sh | sh",
    "prerelease": (
        "This is a pre-release cut from `dev`.\n\n"
        "Download this build from the assets below."
    ),
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=[*INSTALL_NOTES, "promote"])
    mode = parser.parse_args().mode
    if mode in INSTALL_NOTES:
        print(INSTALL_NOTES[mode])
        return

    notes = sys.stdin.read()
    prerelease = f"\n\n{INSTALL_NOTES['prerelease']}\n\n"
    stable = f"\n\n{INSTALL_NOTES['stable']}\n\n"
    if notes.count(prerelease) == 1 and stable not in notes:
        notes = notes.replace(prerelease, stable, 1)
    elif notes.count(stable) != 1 or prerelease in notes:
        parser.error("expected exactly one bridge install section in the release notes")
    sys.stdout.write(notes)


if __name__ == "__main__":
    main()
