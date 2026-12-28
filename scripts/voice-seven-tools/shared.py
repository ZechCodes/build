"""Says where the Dory service's own files are: in `voice-kit/service`, which the kit is installed from too. In the installed copy they are beside this one.
Also where `setup.sh` puts the models, unless it was told otherwise."""
import os, sys
from pathlib import Path

KIT = Path(__file__).resolve().parents[2] / "voice-kit/service"
if KIT.is_dir() and str(KIT) not in sys.path: sys.path.append(str(KIT))
os.environ.setdefault("VOICE_MODELS", str(Path.home() / ".local/share/build-voice-seven-tools"))
