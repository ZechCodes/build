"""The only code of voice-kit that deletes folders. What a link leads to may be another service's or the user's, so it is never touched."""
import shutil

from .trouble import INSTALL, Trouble


def check_no_link(folder):
    if folder.is_symlink(): raise Trouble(f"{folder} is a link, and has to be a folder. voice-kit doesn't touch what it leads to.", INSTALL)


def delete(own, one):
    """A file, a link or a folder with all that is in it, if it is somewhere in `own`, the service's folder. A link in it goes, not what it leads to."""
    if ".." in one.parts or own not in one.parents: raise Trouble(f"{one} isn't voice-kit's, so it stays as it is.", INSTALL)
    for folder in (own, *(parent for parent in one.parents if own in parent.parents)): check_no_link(folder)
    if one.is_dir() and not one.is_symlink(): shutil.rmtree(one)
    else: one.unlink(missing_ok=True)


def drop_if_empty(*folders):
    """Those that nothing is left in. The system refuses the others, and links."""
    for folder in folders:
        try: folder.rmdir()
        except OSError: pass
