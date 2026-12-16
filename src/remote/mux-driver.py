#!/usr/bin/env python3
"""Linux OpenSSH master supervision and generation-bound mux requests."""
import argparse
import errno
import fcntl
import hashlib
import json
import array
import ctypes
import os
import secrets
import select
import signal
import subprocess
import sys
import tempfile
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


def candidate_executable(args, fd):
    info = os.fstat(fd)
    expected = args["executable"]
    with os.fdopen(os.dup(fd), "rb") as stream:
        image = stream.read()
    if (executable_identity(info) != expected["inode"] or not stat.S_ISREG(info.st_mode)
            or info.st_uid != 0 or info.st_mode & 0o022
            or hashlib.sha256(image).hexdigest() != expected["sha256"]):
        raise OSError("SSH executable changed before launch")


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


def publish(path, approval):
    fd, temporary = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".mux-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as record:
            json.dump(approval, record)
        os.replace(temporary, path)
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass


def clear_stale(path):
    try:
        original = snapshot(path)
    except FileNotFoundError:
        return
    with socket.socket(socket.AF_UNIX) as probe:
        probe.settimeout(0.5)
        try:
            probe.connect(path)
        except OSError as error:
            if error.errno != errno.ECONNREFUSED:
                raise
            if snapshot(path) == original:
                os.unlink(path)
            return
    raise OSError("occupied mux control socket")


def wait_for_master(args, child, deadline):
    while child.poll() is None and time.monotonic() < deadline:
        try:
            mux = Mux(args["path"], min(deadline, time.monotonic() + 0.5))
        except MuxUnavailable:
            time.sleep(0.03)
            continue
        try:
            if (mux.identity[3] != child.pid or
                    executable_identity(os.stat(f"/proc/{child.pid}/exe")) != args["executable"]["inode"]):
                raise OSError("mux peer is not the launched SSH child")
            return binding(mux)
        finally:
            mux.close()
    raise OSError("detached SSH master did not become ready")


def supervise(args, child, approval):
    gen = approval["generation"]
    idle_since = None
    activity = None
    while child.poll() is None:
        moment = time.monotonic()
        try:
            with guard(args, moment + 0.15):
                with lease(args, gen, moment + 0.2) as fd:
                    stamp = os.fstat(fd).st_mtime_ns
                    if idle_since is None or stamp != activity:
                        idle_since = time.monotonic()
                        activity = stamp
                    revoked = read_marker(args["marker"]) != approval
                    expired = args["idle"] is not None and time.monotonic() - idle_since >= args["idle"]
                    if revoked or expired:
                        if not revoked:
                            os.unlink(args["marker"])
                        unlink_owned(args["path"], approval["socket"])
                        child.terminate()
                        return
        except TimeoutError:
            idle_since = None
        time.sleep(0.1)


def unlink_owned(path, identity):
    try:
        if ":".join(map(str, snapshot(path))) == identity:
            os.unlink(path)
    except FileNotFoundError:
        pass


def unlink_pinned(path, fd):
    if fd is None:
        return
    owned = os.fstat(fd)
    try:
        current = os.lstat(path)
        if (owned.st_dev, owned.st_ino) == (current.st_dev, current.st_ino):
            os.unlink(path)
    except FileNotFoundError:
        pass


def cleanup(args, child, approval, private, alias_fd):
    with guard(args, time.monotonic() + 2):
        if approval and read_marker(args["marker"]) == approval:
            os.unlink(args["marker"])
        unlink_pinned(args["path"], alias_fd)
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
    unlink_pinned(private, alias_fd)
    if approval:
        try:
            os.unlink(args["marker"] + "." + approval["generation"] + ".lease")
        except FileNotFoundError:
            pass


ASKPASS = r"""#!/usr/bin/python3
import os, sys, termios
fd = os.open(os.environ["TAUBE_MUX_TTY"], os.O_RDWR | os.O_NOCTTY)
confirm = os.environ.get("SSH_ASKPASS_PROMPT") == "confirm"
old = termios.tcgetattr(fd)
try:
    if not confirm:
        mode = termios.tcgetattr(fd)
        mode[3] &= ~termios.ECHO
        termios.tcsetattr(fd, termios.TCSADRAIN, mode)
    os.write(fd, (sys.argv[1] + " ").encode())
    with os.fdopen(os.dup(fd), "r") as terminal:
        answer = terminal.readline().rstrip("\r\n")
finally:
    termios.tcsetattr(fd, termios.TCSADRAIN, old)
    if not confirm:
        os.write(fd, b"\n")
    os.close(fd)
print(answer)
if confirm and answer.lower() != "yes":
    raise SystemExit(1)
"""


def launch(args, deadline):
    child = None
    approval = None
    alias_fd = None
    try:
        with guard(args, deadline):
            clear_stale(args["path"])
            env = {**os.environ, "SSH_ASKPASS_REQUIRE": "never"}
            with tempfile.TemporaryDirectory(dir=os.path.dirname(args["path"])) as startup:
                if args.get("tty"):
                    helper = os.path.join(startup, "askpass")
                    with open(helper, "w", encoding="utf-8") as script:
                        script.write(ASKPASS)
                    os.chmod(helper, 0o700)
                    env.update(SSH_ASKPASS_REQUIRE="force", SSH_ASKPASS=helper, TAUBE_MUX_TTY=args["tty"])
                with tempfile.TemporaryFile() as log:
                    private = os.path.join(os.path.dirname(args["path"]), secrets.token_hex(10))
                    escaped = private.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%")
                    argv = [args["argv"][0], "-o", f'ControlPath="{escaped}"', *args["argv"][1:]]
                    parent = os.getpid()
                    libc = ctypes.CDLL(None, use_errno=True)

                    def retain_supervisor():
                        if libc.prctl(1, signal.SIGTERM, 0, 0, 0) != 0 or os.getppid() != parent:
                            os._exit(126)

                    exe = os.open("/usr/bin/ssh", os.O_RDONLY)
                    try:
                        candidate_executable(args, exe)
                        child = subprocess.Popen(
                            argv, executable=f"/proc/self/fd/{exe}", pass_fds=(exe,),
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=log,
                            start_new_session=True, env=env, preexec_fn=retain_supervisor)
                    finally:
                        os.close(exe)
                    try:
                        wait_for_master({**args, "path": private}, child, deadline)
                        # OpenSSH owns only the private pathname. A draining
                        # generation cannot unlink a successor's published alias.
                        os.link(private, args["path"], follow_symlinks=False)
                        alias_fd = os.open(args["path"], os.O_PATH | os.O_NOFOLLOW)
                        owned = os.fstat(alias_fd)
                        original = os.lstat(private)
                        if (original.st_dev, original.st_ino) != (owned.st_dev, owned.st_ino):
                            os.close(alias_fd)
                            alias_fd = None
                            raise OSError("published socket changed during launch")
                        identity = wait_for_master(args, child, deadline)
                    except OSError as error:
                        log.seek(0)
                        detail = log.read(8192).decode(errors="replace").strip()
                        raise OSError(detail or str(error)) from error
            approval = {
                "schemaVersion": 1, "launch": "detached-mux-v2",
                "destination": args["destination"], "configIdentity": args["configIdentity"],
                "generation": secrets.token_hex(24),
                "executable": args["executable"]["inode"],
                "owner": process_key(os.getpid(), process_fields(os.getpid())[19]), **identity,
            }
            publish(args["marker"], approval)
        # Close the readiness pipe so the CLI can exit while the supervisor lives.
        # wait_for_master matched the published socket peer to this SSH child.
        print(f"ready {child.pid}", flush=True)
        with open(os.devnull, "wb") as sink:
            os.dup2(sink.fileno(), 1)
            os.dup2(sink.fileno(), 2)
        supervise(args, child, approval)
    finally:
        if child is not None:
            try:
                cleanup(args, child, approval, private, alias_fd)
            finally:
                if alias_fd is not None:
                    os.close(alias_fd)


def dump_config(args):
    # Use the same image check as launch. exec keeps the query under the
    # caller's output bound and deadline without spawning a second process.
    fd = os.open("/usr/bin/ssh", os.O_RDONLY)
    try:
        candidate_executable(args, fd)
        argv = args["argv"]
        os.execve(fd, [argv[0], "-G", *argv[1:]], os.environ)
    finally:
        os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("launch", "relay", "stop", "config"))
    parser.add_argument("request")
    parsed = parser.parse_args()
    args = json.loads(parsed.request)
    if parsed.action == "config":
        try:
            dump_config(args)
        except OSError as error:
            print(str(error), file=sys.stderr)
            return 1
    deadline = time.monotonic() + max(0, (args["deadline"] - time.time() * 1000) / 1000)
    # A private result fd keeps transport failures separate from remote stderr
    # and preserves every remote exit status without reserving one as a sentinel.
    try:
        if parsed.action == "launch":
            def interrupted(_signal, _frame):
                raise InterruptedError("detached SSH startup cancelled")
            signal.signal(signal.SIGTERM, interrupted)
            signal.signal(signal.SIGINT, interrupted)
            launch(args, deadline)
        elif parsed.action == "stop":
            result = "disconnected" if shutdown(args, deadline) else "not_connected"
            os.write(3, (result + "\n").encode())
            return 0
        else:
            def started():
                os.write(3, b"started\n")
            return relay(args, deadline, started=started)
    except (ConnectionLost, Refused, Uncertain) as error:
        os.write(3, (error.error_code + "\n").encode())
        return 1
    except OSError as error:
        print(str(error), file=sys.stderr)
        return 2 if parsed.action == "stop" else 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
