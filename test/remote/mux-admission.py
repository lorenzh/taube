#!/usr/bin/env python3
"""Linux OpenSSH mux v4 prototype. No SSH process or network fallback."""
import argparse
import array
import os
import secrets
import shlex
import socket
import stat
import struct
import time

HELLO = 1
ALIVE = 0x10000004
NEW_SESSION = 0x10000002
SESSION_OPENED = 0x80000006
EXIT_MESSAGE = 0x80000004


def words(*values):
    return struct.pack(f"!{len(values)}I", *values)


def string(value):
    return words(len(value)) + value


def send(sock, data):
    sock.sendall(string(data))


def exact(sock, length):
    data = b""
    while len(data) < length:
        chunk = sock.recv(length - len(data))
        if not chunk:
            raise OSError("mux connection closed")
        data += chunk
    return data


def receive(sock):
    length, = struct.unpack("!I", exact(sock, 4))
    if length > 65536:
        raise OSError("oversize mux packet")
    return exact(sock, length)


def snapshot(path):
    info = os.lstat(path)
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
        raise OSError("unexpected socket")
    return info.st_dev, info.st_ino, info.st_ctime_ns


def peer(sock):
    pid, uid, _ = struct.unpack("3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if uid != os.getuid() or pid <= 0:
        raise OSError("unexpected mux peer")
    with open(f"/proc/{pid}/stat", encoding="utf-8") as process:
        fields = process.read().rsplit(")", 1)[1].split()
    if fields[0] in ("Z", "X"):
        raise OSError("mux peer exited")
    return pid, uid, fields[19]


class ConnectionLost(OSError):
    error_code = "connection_lost"

    def __init__(self, host):
        super().__init__("could not bind the required SSH master generation")
        self.fix = {"argv": ["taube", "hosts", "connect", host], "runOn": "local"}


class Mux:
    def __init__(self, path, deadline, host=None):
        self.identity = snapshot(path)
        self.socket = socket.socket(socket.AF_UNIX)
        self.deadline = deadline
        self.path = path
        self.host = host
        try:
            self.io(self.socket.connect, path)
            self.identity += peer(self.socket)
            if snapshot(path) != self.identity[:3]:
                raise OSError("socket changed during connect")
            self.io(send, self.socket, words(HELLO, 4))
            if self.io(receive, self.socket)[:8] != words(HELLO, 4):
                raise OSError("unsupported mux protocol")
            self.io(send, self.socket, words(ALIVE, 1))
            if self.io(receive, self.socket) != words(0x80000005, 1, self.identity[3]):
                raise OSError("mux PID differs from kernel peer")
        except BaseException:
            self.close()
            raise

    def io(self, action, *args):
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("mux deadline expired")
        self.socket.settimeout(remaining)
        return action(*args)

    def close(self):
        self.socket.close()

    def open(self, command, descriptors):
        try:
            if snapshot(self.path) != self.identity[:3]:
                raise OSError("control socket replaced before session request")
        except OSError as error:
            raise ConnectionLost(self.host) from error
        request = words(NEW_SESSION, 2) + string(b"") + words(0, 0, 0, 0, 0)
        try:
            self.io(send, self.socket, request + string(b"") + string(command))
            for fd in descriptors:
                ancillary = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [fd]))]
                self.io(self.socket.sendmsg, [b"\0"], ancillary)
            reply = self.io(receive, self.socket)
            if reply[:8] in (words(0x80000002, 2), words(0x80000003, 2)):
                reason = reply[12:].decode("utf-8", errors="replace")
                raise Refused(reason)
            if len(reply) != 12 or reply[:8] != words(SESSION_OPENED, 2):
                raise OSError("invalid session reply")
            session_id = reply[8:]
            exit_message = self.io(receive, self.socket)
            if len(exit_message) != 12 or exit_message[:8] != words(EXIT_MESSAGE) + session_id:
                raise OSError("invalid exit reply")
            return struct.unpack("!I", exit_message[8:])[0]
        except OSError as error:
            raise Uncertain("mux session outcome uncertain; do not retry") from error


class Refused(Exception):
    """The master explicitly refused the request."""

    @property
    def error_code(self):
        if str(self) == "Session open refused by peer":
            return "ssh_channel_refused"
        return "mux_request_refused"


class Uncertain(Exception):
    """The request may have reached the master."""

    error_code = "ssh_operation_uncertain"


def approve(path, destination, config, deadline):
    mux = Mux(path, deadline)
    try:
        return (destination, config, secrets.token_hex(24), mux.identity)
    finally:
        mux.close()


def admit(path, approval, destination, config, generation, deadline, *, host):
    """Return a verified open mux connection, or classify a pre-start failure."""
    try:
        if time.monotonic() >= deadline:
            raise TimeoutError("mux deadline expired")
        if approval[:3] != (destination, config, generation):
            raise OSError("approval context differs")
        mux = Mux(path, deadline, host=host)
        if mux.identity != approval[3]:
            mux.close()
            raise OSError("approved master replaced")
        return mux
    except OSError as error:
        raise ConnectionLost(host) from error


def deadline():
    return time.monotonic() + 5


def rejected(action):
    try:
        action()
    except ConnectionLost:
        return
    raise AssertionError("unexpected admission success")


def lab(first, second, journal):
    with open(os.devnull, "rb") as stdin:
        files = (stdin.fileno(), 1, 2)
        command = f"printf 'ran\\n' >> {shlex.quote(journal)}".encode()
        approval = approve(first, "loopback", "lab", deadline())
        args = (first, approval, "loopback", "lab", approval[2])
        good = admit(*args, deadline(), host="lab")
        try:
            assert good.open(command, files) == 0
        finally:
            good.close()
        pending = admit(*args, deadline(), host="lab")
        os.rename(first, first + ".parked")
        try:
            rejected(lambda: admit(*args, deadline(), host="lab"))
            os.rename(second, first)
            try:
                rejected(lambda: pending.open(command, files))
                rejected(lambda: admit(*args, deadline(), host="lab"))
            finally:
                os.rename(first, second)
        finally:
            pending.close()
            os.rename(first + ".parked", first)
        with open(journal, encoding="utf-8") as entries:
            assert entries.read() == "ran\n"
        print("PASS: approved command ran once; absent and replacement sockets admitted no command")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lab", nargs=3, required=True, metavar=("MASTER_A", "MASTER_B", "JOURNAL"))
    lab(*parser.parse_args().lab)
