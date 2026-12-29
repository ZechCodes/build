"""Which profile Dory gets: the one that is chosen in a folder that a page in Build edits. The program writes only `status.json` there.

    active.json      {"format": 1, "profile": "standard"}
    profiles/        <id>.json; "standard" is the one that came with the program
    status.json      what is in use, and why the chosen one isn't
Whatever is wrong in the folder, there is always a profile: the last good one, or Standard.
"""
import asyncio, json, os, re, stat, time
from contextlib import contextmanager

from prompts import FORMAT, MOST_BYTES, STANDARD, Broken, as_json, read

QUIET = 1.0      # Seconds between two looks. A file that didn't change between them isn't being written.
LONGEST = 1.0    # Seconds to wait for the disk, and for Dory to count.
ID = re.compile(r"[a-z0-9-]{1,64}")
NEW_STATUS = "status.json.new"
FOLDER = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC


class Prompts:
    def __init__(self, folder, count, note):
        """`count(profile)` tells how many tokens it has for Dory."""
        self.folder, self.count, self.note = folder, count, note
        self.built_in = self.profile = STANDARD   # `built_in`: what is used when no other is chosen.
        self.settled, self.trouble = None, None
        self.busy = asyncio.Lock()

    def begin_with(self, built_in):
        """The mode's own profile takes the place of another mode's."""
        if self.profile.id == self.built_in.id: self.profile = built_in
        self.built_in = built_in

    async def current(self):
        """The profile for a conversation that begins now."""
        async with self.busy:
            try: found = await self.in_time(self.look)
            except Exception: found = None, None, "The chosen profile couldn't be read in time."
            if found != self.settled or self.profile.tokens is None: await self.settle(*found)
            if self.folder: await self.tell()
            return self.profile

    async def watch(self, idle, read_ahead):
        """Has Dory read a changed profile before the next conversation, once the files are quiet and while nobody is talking."""
        before = None
        while True:
            await asyncio.sleep(QUIET)
            try:
                found = await asyncio.to_thread(self.look) if idle() else None
                if found and found == before != self.settled and idle():
                    was = self.profile
                    if (await self.current()).hash != was.hash: await read_ahead(self.profile)
                before = found
            except Exception as e: self.note("watch_failed", kind=type(e).__name__)

    @staticmethod
    async def in_time(work): return await asyncio.wait_for(asyncio.to_thread(work), LONGEST)

    def look(self):
        """What is chosen: its ID, the bytes of its file, and what is wrong with that."""
        if not self.folder: return self.built_in.id, None, None
        try:
            with opened(self.folder, FOLDER, "folder with the profiles") as folder:
                id = as_json(contents("active.json", folder, "file active.json"), "The file active.json").get("profile")
                if not isinstance(id, str) or not ID.fullmatch(id): raise Broken("The file active.json has no profile ID of small letters, digits and hyphens.")
                if id == STANDARD.id: return self.built_in.id, None, None
                with opened("profiles", FOLDER, "folder of the profiles", folder) as profiles:
                    return id, contents(f"{id}.json", profiles, "file of the chosen profile"), None
        except Broken as e: return None, None, str(e)

    async def settle(self, id, data, trouble):
        self.settled, self.trouble = (id, data, trouble), trouble
        try:
            if trouble: raise Broken(trouble)
            self.profile = await self.counted(self.built_in if data is None else read(id, data, self.built_in))
            self.note("profile_loaded", id=self.profile.id, hash=self.profile.hash, tokens=self.profile.tokens)
        except Exception as e:
            self.trouble = str(e) if isinstance(e, Broken) else "The chosen profile couldn't be read."
            self.note("profile_refused", kind=type(e).__name__, uses=self.profile.id)
            if self.profile.tokens is None: self.profile = await self.counted(self.profile)

    async def counted(self, profile):
        try: tokens = await asyncio.wait_for(self.count(profile), LONGEST)
        except Exception: tokens = None
        return profile.counted(tokens)

    async def tell(self):
        now = {"format": FORMAT, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "in_use": self.profile.id, "loaded": self.profile.hash,
               "error": self.trouble, "tokens": self.profile.tokens}
        try: await self.in_time(lambda: self.write(json.dumps(now) + "\n"))
        except Exception as e: self.note("status_failed", kind=type(e).__name__)

    def write(self, text):
        with opened(self.folder, FOLDER, "folder with the profiles") as folder:
            try: os.unlink(NEW_STATUS, dir_fd=folder)
            except FileNotFoundError: pass
            with open(os.open(NEW_STATUS, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o644, dir_fd=folder), "w") as file: file.write(text)
            os.rename(NEW_STATUS, "status.json", src_dir_fd=folder, dst_dir_fd=folder)


@contextmanager
def opened(path, how, what, folder=None):
    """A file or folder that is really there: links aren't followed."""
    try: it = os.open(path, how, dir_fd=folder)
    except FileNotFoundError: raise Broken(f"The {what} is missing.") from None
    except (OSError, ValueError): raise Broken(f"The {what} can't be opened, or isn't a plain {'folder' if how == FOLDER else 'file'}.") from None
    try: yield it
    finally: os.close(it)


def contents(name, folder, what):
    with opened(name, FILE, what, folder) as it:
        if not stat.S_ISREG(os.fstat(it).st_mode): raise Broken(f"The {what} isn't a plain file.")
        with open(it, "rb", closefd=False) as file: return file.read(MOST_BYTES + 1)
