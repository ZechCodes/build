"""The service as systemd runs it for the user: it sees only its own files and those it needs, and nothing of what the user's session offers."""
from .place import HOME
from .trouble import INSTALL, Trouble

# Voice can't wait: without the weight, other work that fills the processor would leave too little for it to keep up with the user.
# RestrictSUIDSGID, ProtectHostname and the like are left out: with them, the helpers' own sandbox can't be made.
TEXT = """# Made by voice-kit, for {folder}. `voice-kit remove {id}` takes it away.
[Unit]
Description=Build voice service "{id}"
StartLimitIntervalSec=0

[Service]
ExecStart=/usr/bin/env -i PATH=/usr/bin LANG=C.UTF-8 "VOICE_MODELS={version}" "{version}/front/bin/python" -I -B "{version}/service/serve.py" "{version}/settings.json" --state "{state}"
Restart=on-failure
RestartSec=10
TimeoutStopSec=20
RuntimeDirectory=build-voice-{id}
RuntimeDirectoryMode=0700
UMask=0077
StandardOutput=null
StandardError=truncate:{state}/errors.txt
LimitCORE=0
CPUWeight=2000
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=read-only
TemporaryFileSystem="{home}:ro"
BindReadOnlyPaths={seen}
BindPaths="{state}"
InaccessiblePaths={hidden}
PrivateTmp=yes
PrivateDevices=yes
PrivateNetwork={alone}
RestrictAddressFamilies=AF_UNIX AF_INET AF_NETLINK
RestrictRealtime=yes
LockPersonality=yes
SystemCallArchitectures=native

[Install]
WantedBy=default.target
"""
# In the folder with the user's sockets: whoever can use one of these can do anything that the user can, or listen to them.
HIDDEN = "bus systemd gnupg keyring gcr pulse pipewire-0 pipewire-0-manager"


def text(place, version, settings):
    seen = [place.folder, settings.speech.resolve(), settings.voice_folder.resolve(), *([settings.profile.parent] if settings.profile else [])]
    return TEXT.format(id=place.id, folder=place.folder, version=version, state=place.state, home=HOME, seen=" ".join(f'"{one}"' for one in seen),
                       hidden=" ".join(f"-%t/{one}" for one in HIDDEN.split()), alone="no" if settings.port or "port" in settings.chat else "yes")


def version_of(place):
    """The version that the unit on this computer runs. None if there is no unit, or if it isn't as voice-kit made it."""
    if place.unit.is_symlink() or not place.unit.is_file(): return None
    found = place.unit.read_bytes()
    return next((one for one in place.whole() if (one / "unit").read_bytes() == found), None)


def check_ours(place):
    """Before it is changed or taken away."""
    if place.unit.exists(follow_symlinks=False) and not version_of(place):
        raise Trouble(f"{place.unit} isn't as voice-kit made it, so it stays as it is. Move it elsewhere or delete it, and try again.", INSTALL)
