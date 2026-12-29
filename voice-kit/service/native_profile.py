"""Immutable native speech instructions loaded at the start of a conversation."""
import asyncio
import os
import stat
from pathlib import Path

from chat_protocol import InvalidReply, decode, fields, need, string

FILE_LIMIT = 64 * 1024
INSTRUCTION_LIMIT = 4096
STANDARD = "You are a voice assistant in Build. Speak in concise, natural English."


def read_profile(file):
    parent = file.parent
    if parent.resolve() != parent:
        raise InvalidReply()
    folder = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        about = os.fstat(folder)
        need(about.st_uid == os.geteuid() and not about.st_mode & 0o022)
        fd = os.open(file.name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=folder)
        try:
            about = os.fstat(fd)
            need(stat.S_ISREG(about.st_mode) and about.st_nlink == 1 and about.st_uid == os.geteuid()
                 and not about.st_mode & 0o077)
            with open(fd, "rb", closefd=False) as opened:
                data = opened.read(FILE_LIMIT + 1)
        finally:
            os.close(fd)
    finally:
        os.close(folder)
    need(len(data) <= FILE_LIMIT)
    profile = fields(decode(data))
    need(set(profile) == {"format", "instructions"} and type(profile["format"]) is int and profile["format"] == 1)
    instructions = string(profile["instructions"], INSTRUCTION_LIMIT)
    need(bool(instructions.strip()))
    return instructions


class Profiles:
    def __init__(self, file, note):
        self.file = Path(file) if file else None
        self.note = note
        self.instructions, self.own = STANDARD, False

    async def current(self):
        if self.file is not None:
            try:
                self.instructions = await asyncio.wait_for(asyncio.to_thread(read_profile, self.file), 1)
                self.own = True
            except (OSError, InvalidReply, TimeoutError):
                self.own = False
                self.note("profile_refused")
        return self.instructions
