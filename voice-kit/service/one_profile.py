"""Dory's prompt from the one file that the user names, instead of a folder in which one is chosen."""
import os, stat
from pathlib import Path

from prompt_folder import FOLDER, Prompts, contents, opened
from prompts import Broken

WRITABLE_BY_OTHERS = stat.S_IWGRP | stat.S_IWOTH


def text_of(file):
    """The bytes of the profile, if nobody else can change it."""
    try:
        with opened(file.parent, FOLDER, "folder of the profile") as folder:
            about = os.stat(file.name, dir_fd=folder, follow_symlinks=False)
            if about.st_uid != os.getuid() or about.st_mode & WRITABLE_BY_OTHERS: raise Broken("Somebody else could change the profile.")
            return contents(file.name, folder, "profile")
    except FileNotFoundError: raise Broken("The profile is missing.") from None


class OneProfile(Prompts):
    """That file, or the one that comes with the program if there is none. Nothing is written beside it."""

    def __init__(self, file, count, note):
        super().__init__(None, count, note)
        self.file = file and Path(file)

    def look(self):
        if not self.file: return super().look()
        try: return "own", text_of(self.file), None
        except Broken as e: return None, None, str(e)
