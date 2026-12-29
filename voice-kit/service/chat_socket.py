"""Checks for the trusted endpoint used by native chat on Linux."""
import os
import socket
import stat
import struct
from pathlib import Path


class UnsafeSocket(OSError):
    pass


def private_socket(name):
    path = Path(name)
    parent = path.parent
    folder, node = parent.lstat(), path.lstat()
    if (parent.resolve() != parent or not stat.S_ISDIR(folder.st_mode)
            or folder.st_uid != os.geteuid() or folder.st_mode & 0o077
            or not stat.S_ISSOCK(node.st_mode) or node.st_uid != os.geteuid()):
        raise UnsafeSocket("Chat socket must be owned by you and in a private directory.")


def check_peer(connection):
    credentials = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
    _, uid, _ = struct.unpack("3i", credentials)
    if uid != os.geteuid():
        raise UnsafeSocket("Chat socket peer must run as your user.")
