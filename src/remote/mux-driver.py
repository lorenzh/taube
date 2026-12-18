#!/usr/bin/env python3
"""Generation-bound mux requests over a verified Linux OpenSSH master.

`mux.ts` runs this part and `mux-launch.py` as one Python program, in that
order. This part defines no name of the other one; the entry point lives at
the end of `mux-launch.py`.
"""
import array
import errno
import fcntl
import json
import os
import select
import socket
import stat
import struct
import time
from contextlib import ExitStack, contextmanager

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


def remaining(deadline):
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise TimeoutError("mux deadline expired")
    return seconds


class MuxEOF(OSError):
    """The peer closed the connection between frames."""


class MuxUnavailable(OSError):
    """No listener was present at the approved socket."""


def exact(sock, length, deadline=None, eof_at_start=False):
    data = b""
    while len(data) < length:
        if deadline is not None:
            sock.settimeout(remaining(deadline))
        chunk = sock.recv(length - len(data))
        if not chunk:
            if eof_at_start and not data:
                raise MuxEOF("mux peer closed the connection")
            raise OSError("truncated mux frame")
        data += chunk
    return data


def receive(sock, deadline=None):
    length, = struct.unpack("!I", exact(sock, 4, deadline, eof_at_start=True))
    if length > 65536:
        raise OSError("oversize mux packet")
    return exact(sock, length, deadline)


def snapshot(path):
    info = os.lstat(path)
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
        raise OSError("unexpected socket")
    return info.st_dev, info.st_ino, info.st_ctime_ns


def process_fields(pid):
    with open(f"/proc/{pid}/stat", encoding="utf-8") as process:
        fields = process.read().rsplit(")", 1)[1].split()
    if fields[0] in ("Z", "X"):
        raise OSError("mux process exited")
    return fields


def peer(sock):
    pid, uid, _ = struct.unpack("3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if uid != os.getuid() or pid <= 0:
        raise OSError("unexpected mux peer")
    return pid, uid, process_fields(pid)[19]


class ConnectionLost(OSError):
    error_code = "connection_lost"

    def __init__(self, host):
        super().__init__("could not bind the required SSH master generation")
        self.fix = {"argv": ["taube", "hosts", "connect", host], "runOn": "local"}


class Mux:
    def __init__(self, path, deadline, host=None):
        try:
            self.identity = snapshot(path)
        except FileNotFoundError as error:
            raise MuxUnavailable("mux socket is missing") from error
        self.socket = socket.socket(socket.AF_UNIX)
        self.deadline = deadline
        self.path = path
        self.host = host
        try:
            try:
                self.io(self.socket.connect, path)
            except (FileNotFoundError, ConnectionRefusedError) as error:
                raise MuxUnavailable("mux listener is unavailable") from error
            self.identity += peer(self.socket)
            if snapshot(path) != self.identity[:3]:
                raise OSError("socket changed during connect")
            self.io(send, self.socket, words(HELLO, 4))
            if self.io(receive, self.socket, self.deadline)[:8] != words(HELLO, 4):
                raise OSError("unsupported mux protocol")
            self.io(send, self.socket, words(ALIVE, 1))
            if self.io(receive, self.socket, self.deadline) != words(0x80000005, 1, self.identity[3]):
                raise OSError("mux PID differs from kernel peer")
        except BaseException:
            self.close()
            raise

    def io(self, action, *args):
        self.socket.settimeout(remaining(self.deadline))
        return action(*args)

    def close(self):
        self.socket.close()

    def start(self, command, descriptors):
        request = words(NEW_SESSION, 2) + string(b"") + words(0, 0, 0, 0, 0)
        self.io(send, self.socket, request + string(b"") + string(command))
        for fd in descriptors:
            ancillary = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [fd]))]
            self.io(self.socket.sendmsg, [b"\0"], ancillary)

    def wait(self):
        reply = self.io(receive, self.socket, self.deadline)
        if reply[:8] in (words(0x80000002, 2), words(0x80000003, 2)):
            raise Refused(reply[12:].decode("utf-8", errors="replace"))
        if len(reply) != 12 or reply[:8] != words(SESSION_OPENED, 2):
            raise OSError("invalid session reply")
        exit_message = self.io(receive, self.socket, self.deadline)
        if len(exit_message) != 12 or exit_message[:8] != words(EXIT_MESSAGE) + reply[8:]:
            raise OSError("invalid exit reply")
        exit_code, = struct.unpack("!I", exit_message[8:])
        if exit_code > 255:
            raise OSError("invalid remote exit code")
        return exit_code

    def stop(self, force):
        peer_fd = None
        try:
            if force and hasattr(os, "pidfd_open"):
                pid, _, start = self.identity[3:]
                try:
                    peer_fd = os.pidfd_open(pid)
                except OSError as error:
                    if error.errno != errno.ENOSYS:
                        raise
                if peer_fd is not None and process_fields(pid)[19] != start:
                    raise OSError("verified SSH master changed before shutdown")
            self.io(send, self.socket, words(0x10000005 if force else 0x10000009, 2))
            try:
                reply = self.io(receive, self.socket, self.deadline)
            except MuxEOF:
                # OpenSSH can close after TERMINATE without acknowledging it.
                # Only the exit of the pinned peer resolves that outcome.
                if force and peer_fd is not None:
                    poll = select.poll()
                    poll.register(peer_fd, select.POLLIN)
                    timeout_ms = max(0, self.deadline - time.monotonic()) * 1000
                    if any(events & select.POLLIN for _, events in poll.poll(timeout_ms)):
                        return
                raise OSError("SSH shutdown outcome unknown: mux closed without confirmation") from None
            if reply != words(0x80000001, 2):
                raise OSError("master refused shutdown or sent an invalid reply")
        finally:
            if peer_fd is not None:
                os.close(peer_fd)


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


def process_key(pid, start):
    with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as boot:
        return f"{boot.read().strip()}:{pid}:{start}"


def binding(mux):
    dev, inode, changed, pid, _, start = mux.identity
    return {"socket": f"{dev}:{inode}:{changed}", "peer": process_key(pid, start)}


def read_marker(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as record:
        info = os.fstat(record.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            return None
        try:
            value = json.loads(record.read(8193))
        except (ValueError, UnicodeError):
            return None
        return value if isinstance(value, dict) else None


@contextmanager
def lock(path, deadline, shared=False):
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise OSError("invalid mux lock")
        mode = fcntl.LOCK_SH if shared else fcntl.LOCK_EX
        while True:
            if time.monotonic() >= deadline:
                raise TimeoutError("mux lock deadline expired")
            try:
                fcntl.flock(fd, mode | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                time.sleep(min(0.02, max(0, deadline - time.monotonic())))
        yield fd
    finally:
        os.close(fd)


def guard(args, deadline):
    return lock(args["marker"] + ".guard", deadline)


def lease(args, generation, deadline, shared=False):
    return lock(args["marker"] + "." + generation + ".lease", deadline, shared)


def executable_identity(info):
    return f"{info.st_dev}:{info.st_ino}"


def verified(args, marker, deadline):
    if (not marker or marker.get("schemaVersion") != 1
            or marker.get("launch") != "detached-mux-v2"
            or marker.get("executable") != args["executable"]["inode"]
            or marker.get("generation") != args["generation"]
            or marker.get("destination") != args["destination"]
            or marker.get("configIdentity") != args["configIdentity"]):
        raise OSError("unapproved mux generation")
    mux = Mux(args["path"], deadline)
    try:
        pid = mux.identity[3]
        if executable_identity(os.stat(f"/proc/{pid}/exe")) != marker["executable"]:
            raise OSError("mux peer executable differs from the approved SSH executable")
        parent = int(process_fields(pid)[1])
        owner = process_key(parent, process_fields(parent)[19])
        if marker.get("owner") != owner:
            raise OSError("mux launch supervisor changed")
        if any(marker.get(key) != value for key, value in binding(mux).items()):
            raise OSError("mux binding changed")
        return mux
    except BaseException:
        mux.close()
        raise


def writer_closed(fd):
    poll = select.poll()
    flags = select.POLLHUP | select.POLLRDHUP | select.POLLERR
    poll.register(fd, flags)
    return any(events & flags for _, events in poll.poll(0))


def relay(args, deadline, descriptors=(0, 1, 2), started=lambda: None):
    mux = None
    submitted = False
    def check_cancellation():
        if args.get("teardownMs") and writer_closed(descriptors[0]):
            raise OSError("mux request cancelled before dispatch")
    try:
        with ExitStack() as active:
            with guard(args, deadline):
                check_cancellation()
                marker = read_marker(args["marker"])
                mux = verified(args, marker, deadline)
                fd = active.enter_context(lease(args, args["generation"], deadline, shared=True))
                os.utime(fd)
                active.callback(os.utime, fd)
                # The guard serializes revocation and dispatch. The authenticated
                # descriptor is also the only path used for command delivery.
                if snapshot(args["path"]) != mux.identity[:3]:
                    raise OSError("mux path changed before dispatch")
                check_cancellation()
                submitted = True
                started()
                mux.start(args["command"].encode(), descriptors)
            mux.deadline += args.get("teardownMs", 0) / 1000
            return mux.wait()
    except OSError as error:
        if submitted:
            raise Uncertain("mux session outcome uncertain; do not retry") from error
        raise ConnectionLost(args["host"]) from error
    finally:
        if mux is not None:
            mux.close()


def shutdown(args, deadline):
    with guard(args, deadline):
        marker = read_marker(args["marker"])
        if marker is None and not os.path.lexists(args["marker"]):
            return False
        if not marker or marker.get("launch") != "detached-mux-v2":
            raise OSError("could not verify the SSH shutdown approval")
        request = {**args, "generation": marker.get("generation"), "configIdentity": marker.get("configIdentity")}
        os.unlink(args["marker"])
        try:
            mux = verified(request, marker, deadline)
        except MuxUnavailable:
            return False
        try:
            unlink_owned(args["path"], marker["socket"])
            mux.stop(args["force"])
        finally:
            mux.close()
        return True


def unlink_owned(path, identity):
    try:
        if ":".join(map(str, snapshot(path))) == identity:
            os.unlink(path)
    except FileNotFoundError:
        pass
