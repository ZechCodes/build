"""Requests to a server on this computer: on a socket, or on a port. Never through a proxy, and never on to another address."""
import http.client, json, socket

LARGEST = 1 << 20


class Refused(Exception):
    """It answered, but not with what was asked for."""

    def __init__(self, status): self.status = status


class OnSocket(http.client.HTTPConnection):
    def __init__(self, path, timeout, peer_check=None):
        super().__init__("127.0.0.1", timeout=timeout)
        self.path, self.peer_check = path, peer_check

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)
        if self.peer_check: self.peer_check(self.sock)


def ask(where, path, body=None, method=None, timeout=5):
    """What it answers, as JSON if it is that. `where` is {"socket": path} or {"port": number}. OSError if nobody is there."""
    connection = OnSocket(where["socket"], timeout) if "socket" in where else http.client.HTTPConnection("127.0.0.1", where["port"], timeout=timeout)
    try:
        connection.request(method or ("GET" if body is None else "POST"), path, body if body is None else json.dumps(body), {"Content-Type": "application/json"})
        answer = connection.getresponse()
        data = answer.read(LARGEST)
    except http.client.HTTPException as e: raise OSError("it isn't a web server") from e
    finally: connection.close()
    if answer.status != 200: raise Refused(answer.status)
    try: return json.loads(data)
    except ValueError: return data.decode(errors="replace")
