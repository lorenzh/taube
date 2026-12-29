#!/usr/bin/env python3
"""Detached OpenSSH master startup, supervision and the driver entry point.

`mux.ts` appends this part to `mux-driver.py` to form one Python program, so
the socket, marker and lock helpers below come from that part. The two files
keep each within the file-size rule of docs/development/code-structure.md,
which Biome cannot enforce for Python.
"""
import argparse
import ctypes
import errno
import hashlib
import json
import os
import secrets
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time


def candidate_executable(args, fd):
    info = os.fstat(fd)
    expected = args["executable"]
    with os.fdopen(os.dup(fd), "rb") as stream:
        image = stream.read()
    if (executable_identity(info) != expected["inode"] or not stat.S_ISREG(info.st_mode)
            or info.st_uid != 0 or info.st_mode & 0o022
            or hashlib.sha256(image).hexdigest() != expected["sha256"]):
        raise OSError("SSH executable changed before launch")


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
