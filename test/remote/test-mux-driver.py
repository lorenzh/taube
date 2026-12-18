#!/usr/bin/env python3
"""Exercise the shipped mux driver with socketpairs, without an SSH service."""
import array
from contextlib import redirect_stderr
import io
import json
import os
from pathlib import Path
import runpy
import socket
import stat
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

def load_driver():
    """Compose the driver parts the way mux.ts does, entry point part last."""
    parts = sorted((Path(__file__).parents[2] / "src/remote").glob("mux-*.py"))
    guard = 'if __name__ == "__main__"'
    last = [part for part in parts if guard in part.read_text(encoding="utf-8")]
    if len(last) != 1:
        raise AssertionError("the mux driver needs exactly one entry point part")
    ordered = [part for part in parts if part not in last] + last
    program = "\n".join(part.read_text(encoding="utf-8") for part in ordered)
    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False) as combined:
        combined.write(program)
    try:
        return runpy.run_path(combined.name)
    finally:
        os.unlink(combined.name)


driver = load_driver()
words, send, receive = (driver[key] for key in ("words", "send", "receive"))


class Connected:
    def __init__(self, client):
        self.client = client

    def connect(self, _path):
        pass

    def __getattr__(self, name):
        return getattr(self.client, name)


class DriverTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = str(Path(directory.name) / "mux")
        os.mknod(path, stat.S_IFSOCK | 0o600)
        self.args = dict(path=path, marker=path + ".connected", host="build",
                         generation="first", destination="lab", configIdentity="config",
                         command="fixture command", force=False)
        with open("/proc/self/stat", encoding="utf-8") as process:
            start = process.read().rsplit(")", 1)[1].split()[19]
        executable = driver["executable_identity"](os.stat("/proc/self/exe"))
        self.args["executable"] = {"inode": executable, "sha256": "fixture"}
        self.approval = dict(schemaVersion=1, launch="detached-mux-v2", generation="first",
                             executable=executable,
                             destination="lab", configIdentity="config",
                             socket=":".join(map(str, driver["snapshot"](path))),
                             peer=driver["process_key"](os.getpid(), start),
                             owner=driver["process_key"](os.getppid(), driver["process_fields"](os.getppid())[19]))
        driver["publish"](self.args["marker"], self.approval)
        self.operations = []

    def fixture(self, operation, *, pid=None, before_alive=None):
        client, server = socket.socketpair()
        server.settimeout(2)
        errors = []

        def exchange():
            try:
                with server:
                    self.assertEqual(receive(server), words(1, 4))
                    send(server, words(1, 4))
                    self.assertEqual(receive(server), words(driver["ALIVE"], 1))
                    if before_alive:
                        before_alive()
                    send(server, words(0x80000005, 1, pid or os.getpid()))
                    if server.recv(1, socket.MSG_PEEK):
                        request = receive(server)
                        self.operations.append(request)
                        operation(server, request)
            except Exception as error:
                errors.append(error)

        worker = threading.Thread(target=exchange)
        worker.start()
        self.addCleanup(self.finish, worker, errors)
        self.addCleanup(client.close)
        return patch.object(socket, "socket", return_value=Connected(client))

    def finish(self, worker, errors):
        worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertFalse(errors, errors)

    def deadline(self):
        return time.monotonic() + 1

    def relay(self, args=None, deadline=None):
        return driver["relay"](args or self.args, deadline if deadline is not None else self.deadline())

    def descriptors(self, server):
        for _ in range(3):
            data, rights, _, _ = server.recvmsg(1, socket.CMSG_SPACE(4))
            self.assertEqual(data, b"\0")
            for _, _, raw in rights:
                yield from array.array("i", raw)

    def test_startup_returns_only_the_launched_ssh_child_binding(self):
        child = SimpleNamespace(pid=os.getpid(), poll=lambda: None)
        with self.fixture(self.unexpected):
            binding = driver["wait_for_master"](self.args, child, self.deadline())
        self.assertEqual(binding["peer"], self.approval["peer"])

        supervisor = SimpleNamespace(pid=os.getppid(), poll=lambda: None)
        with self.fixture(self.unexpected):
            with self.assertRaisesRegex(OSError, "not the launched SSH child"):
                driver["wait_for_master"](self.args, supervisor, self.deadline())

    def test_bound_session_streams_before_exit_and_passes_exact_exit_status(self):
        read_fd, write_fd = os.pipe()
        self.addCleanup(os.close, read_fd)
        self.addCleanup(os.close, write_fd)
        received = threading.Event()

        def run(server, request):
            self.assertEqual(request[:8], words(driver["NEW_SESSION"], 2))
            self.assertTrue(request.endswith(b"fixture command"))
            stdin, stdout, stderr = self.descriptors(server)
            try:
                send(server, words(driver["SESSION_OPENED"], 2, 42))
                os.write(stdout, b"before exit\n")
                self.assertTrue(received.wait(1), "output arrived only after exit")
                send(server, words(driver["EXIT_MESSAGE"], 42, 255))
            finally:
                for fd in (stdin, stdout, stderr):
                    os.close(fd)

        streamed = []
        def consume():
            streamed.append(os.read(read_fd, 8192))
            received.set()

        reader = threading.Thread(target=consume, daemon=True)
        reader.start()
        with self.fixture(run):
            self.assertEqual(driver["relay"](self.args, self.deadline(), (0, write_fd, 2)), 255)
        reader.join(1)
        self.assertEqual(streamed, [b"before exit\n"])
        self.assertEqual(len(self.operations), 1)

    def test_no_session_for_wrong_context_expiry_revocation_and_legacy_marker(self):
        for changed in ({"generation": "other"}, {"configIdentity": "other"},
                        {"destination": "other"}):
            with self.assertRaises(driver["ConnectionLost"]):
                self.relay(self.args | changed)
        with self.assertRaises(driver["ConnectionLost"]):
            self.relay(deadline=0)
        driver["publish"](self.args["marker"], self.approval | {"launch": "legacy"})
        with self.assertRaises(driver["ConnectionLost"]):
            self.relay()
        os.unlink(self.args["marker"])
        with self.assertRaises(driver["ConnectionLost"]):
            self.relay()
        self.assertEqual(self.operations, [])

    def replace(self):
        os.rename(self.args["path"], self.args["path"] + ".parked")
        os.mknod(self.args["path"], stat.S_IFSOCK | 0o600)

    def test_replacement_during_kernel_and_mux_identity_check_never_dispatches(self):
        with self.fixture(self.unexpected, before_alive=self.replace):
            with self.assertRaises(driver["ConnectionLost"]):
                self.relay()
        with self.fixture(self.unexpected):
            with self.assertRaises(driver["ConnectionLost"]):
                self.relay()
        self.assertEqual(self.operations, [])

    def unexpected(self, _server, _request):
        self.fail("unapproved request reached the peer")

    def test_reused_pid_and_generation_rotation_never_revive_authority(self):
        with self.fixture(self.unexpected, pid=os.getpid() + 1):
            with self.assertRaises(driver["ConnectionLost"]):
                self.relay()
        bogus = self.approval["peer"].rsplit(":", 1)[0] + ":0"
        driver["publish"](self.args["marker"], self.approval | {"peer": bogus})
        with self.fixture(self.unexpected):
            with self.assertRaises(driver["ConnectionLost"]):
                self.relay()
        driver["publish"](self.args["marker"], self.approval | {"owner": "different process"})
        with self.fixture(self.unexpected):
            with self.assertRaises(driver["ConnectionLost"]):
                self.relay()
        driver["publish"](self.args["marker"], self.approval | {"generation": "second"})
        with self.assertRaises(driver["ConnectionLost"]):
            self.relay()
        self.assertEqual(self.operations, [])

    def test_launch_rejects_an_executable_that_does_not_match_the_pin(self):
        fd = os.open("/proc/self/exe", os.O_RDONLY)
        try:
            expected = driver["executable_identity"](os.fstat(fd))
            with self.assertRaises(OSError):
                driver["candidate_executable"]({"executable": {"inode": expected, "sha256": "0" * 64}}, fd)
        finally:
            os.close(fd)

    def test_correct_socket_and_pid_cannot_substitute_a_different_executable(self):
        wrong = "1:2"
        driver["publish"](self.args["marker"], self.approval | {"executable": wrong})
        with self.fixture(self.unexpected), self.assertRaises(driver["ConnectionLost"]):
            self.relay(self.args | {"executable": {"inode": wrong}})
        self.assertEqual(self.operations, [])

    def test_old_watch_finishes_on_first_endpoint_after_second_generation_opens(self):
        opened = threading.Event()
        finish_watch = threading.Event()
        delivered = []

        def endpoint(name, command):
            def handle(server, request):
                self.assertTrue(request.endswith(command.encode()))
                for fd in self.descriptors(server):
                    os.close(fd)
                delivered.append((name, command))
                send(server, words(driver["SESSION_OPENED"], 2, 42))
                if name == "first":
                    opened.set()
                    self.assertTrue(finish_watch.wait(4))
                send(server, words(driver["EXIT_MESSAGE"], 42, 0))
            return handle

        first = self.fixture(endpoint("first", "watch"))
        second = self.fixture(endpoint("second", "list"))
        completed = []
        def watch():
            completed.append(self.relay(self.args | {"command": "watch"}, time.monotonic() + 5))
        with first:
            active = threading.Thread(target=watch)
            active.start()
            try:
                self.assertTrue(opened.wait(2))
                Path(self.args["marker"]).unlink()
                with patch.object(socket, "socket", side_effect=AssertionError("unexpected connection")):
                    with self.assertRaises(driver["ConnectionLost"]):
                        self.relay(self.args | {"command": "send"})
                    driver["publish"](self.args["marker"], self.approval | {"generation": "second"})
                    with self.assertRaises(driver["ConnectionLost"]):
                        self.relay(self.args | {"command": "send"})
                with second:
                    self.assertEqual(self.relay(self.args | {"generation": "second", "command": "list"}), 0)
            finally:
                finish_watch.set()
                active.join(3)
        self.assertEqual(completed, [0])
        self.assertEqual(delivered, [("first", "watch"), ("second", "list")])

    def test_pending_old_generation_is_rejected_and_new_generation_executes_once(self):
        outcomes = []
        def attempt():
            try:
                self.relay()
            except driver["ConnectionLost"]:
                outcomes.append("connection_lost")

        with driver["guard"](self.args, self.deadline()):
            pending = threading.Thread(target=attempt)
            pending.start()
            driver["publish"](self.args["marker"], self.approval | {"generation": "second"})
        pending.join(2)
        self.assertEqual(outcomes, ["connection_lost"])
        self.assertEqual(self.operations, [])

        def run(server, request):
            self.assertTrue(request.endswith(b"fixture command"))
            for fd in self.descriptors(server):
                os.close(fd)
            send(server, words(driver["SESSION_OPENED"], 2, 42))
            send(server, words(driver["EXIT_MESSAGE"], 42, 0))

        with self.fixture(run):
            self.assertEqual(self.relay(self.args | {"generation": "second"}), 0)
        self.assertEqual(len(self.operations), 1)

    def test_full_reply_never_connects_for_stale_generation_or_withdrawn_approval(self):
        reply = self.args | {"command": "_mux-operation-v1 dispatch --session fixture"}
        with patch.object(socket, "socket", side_effect=AssertionError("unexpected connection")):
            with self.assertRaises(driver["ConnectionLost"]):
                self.relay(reply | {"generation": "stale"})
            os.unlink(self.args["marker"])
            with self.assertRaises(driver["ConnectionLost"]):
                self.relay(reply)
        self.assertEqual(self.operations, [])

    def test_lost_follow_up_exit_is_uncertain_without_second_session_request(self):
        def run(server, request):
            self.assertTrue(request.endswith(b"_mux-operation-v1 dispatch --session fixture"))
            for fd in self.descriptors(server):
                os.close(fd)
            send(server, words(driver["SESSION_OPENED"], 2, 42))

        with self.fixture(run):
            with self.assertRaises(driver["Uncertain"]):
                self.relay(self.args | {"command": "_mux-operation-v1 dispatch --session fixture"})
        self.assertEqual(len(self.operations), 1)
        self.assertTrue(os.path.exists(self.args["marker"]))

    def test_deadline_closes_active_descriptor_and_keeps_outcome_uncertain(self):
        def run(server, _request):
            for fd in self.descriptors(server):
                os.close(fd)
            send(server, words(driver["SESSION_OPENED"], 2, 42))
            self.assertEqual(server.recv(1), b"")

        with self.fixture(run):
            with self.assertRaises(driver["Uncertain"]):
                self.relay(deadline=time.monotonic() + 0.15)
        self.assertEqual(len(self.operations), 1)

    def test_graceful_shutdown_revokes_before_sending_stop(self):
        def run(server, request):
            self.assertEqual(request, words(0x10000009, 2))
            self.assertFalse(os.path.exists(self.args["marker"]))
            self.assertFalse(os.path.exists(self.args["path"]))
            send(server, words(0x80000001, 2))

        with self.fixture(run):
            self.assertTrue(driver["shutdown"](self.args, self.deadline()))
        with self.assertRaises(driver["ConnectionLost"]):
            self.relay()


    def test_forced_shutdown_terminates_only_the_verified_master(self):
        def run(server, request):
            self.assertEqual(request, words(0x10000005, 2))
            self.assertFalse(os.path.exists(self.args["marker"]))
            send(server, words(0x80000001, 2))

        with self.fixture(run):
            self.assertTrue(driver["shutdown"](self.args | {"force": True}, self.deadline()))
        self.assertEqual(self.operations, [words(0x10000005, 2)])

    def test_forced_eof_resolves_only_after_verified_exit_and_leaves_replacement(self):
        reader, writer = os.pipe()
        self.addCleanup(os.close, writer)
        self.addCleanup(self.close_pipe, reader)

        def run(server, request):
            self.assertEqual(request, words(0x10000005, 2))
            self.assertFalse(os.path.exists(self.args["marker"]))
            os.mknod(self.args["path"], stat.S_IFSOCK | 0o600)
            server.shutdown(socket.SHUT_WR)
            os.write(writer, b"exited")

        force = self.args | {"force": True}
        # A forced stop can interrupt active channel leases.
        with driver["lease"](self.args, "first", self.deadline(), shared=True):
            with self.fixture(run), patch.object(os, "pidfd_open", return_value=reader, create=True) as pin:
                self.assertTrue(driver["shutdown"](force, self.deadline()))
        pin.assert_called_once_with(os.getpid())
        self.assertTrue(os.path.exists(self.args["path"]))
        self.assertEqual(self.operations, [words(0x10000005, 2)])

    def close_pipe(self, descriptor):
        try:
            os.close(descriptor)
        except OSError:
            pass

    def test_force_eof_with_live_verified_peer_reports_unknown(self):
        def run(server, request):
            self.assertEqual(request, words(0x10000005, 2))
            server.shutdown(socket.SHUT_WR)

        with self.fixture(run):
            with self.assertRaisesRegex(OSError, "shutdown outcome unknown"):
                driver["shutdown"](self.args | {"force": True}, time.monotonic() + 0.3)
        self.assertEqual(self.operations, [words(0x10000005, 2)])

    def test_forced_truncated_reply_is_an_error_even_when_peer_exits(self):
        reader, writer = os.pipe()
        self.addCleanup(os.close, writer)
        self.addCleanup(self.close_pipe, reader)

        def run(server, _request):
            server.sendall(words(8))
            server.shutdown(socket.SHUT_WR)
            os.write(writer, b"exited")

        with self.fixture(run), patch.object(os, "pidfd_open", return_value=reader, create=True):
            with self.assertRaisesRegex(OSError, "truncated mux frame"):
                driver["shutdown"](self.args | {"force": True}, self.deadline())

    def test_graceful_eof_still_requires_acknowledgment(self):
        def run(server, request):
            self.assertEqual(request, words(0x10000009, 2))

        with self.fixture(run), patch.object(os, "pidfd_open", create=True) as pin:
            with self.assertRaisesRegex(OSError, "shutdown outcome unknown"):
                driver["shutdown"](self.args, self.deadline())
        pin.assert_not_called()

    def test_missing_approval_and_unverified_approval_have_distinct_results(self):
        argv = ["mux-driver", "stop", json.dumps(self.args | {
            "deadline": time.time() * 1000 + 1000, "force": True,
        })]
        os.unlink(self.args["marker"])
        with patch.object(sys, "argv", argv), patch.object(os, "write") as report:
            self.assertEqual(driver["main"](), 0)
        report.assert_called_once_with(3, b"not_connected\n")
        driver["publish"](self.args["marker"], self.approval | {"executable": "replacement"})
        diagnostic = io.StringIO()
        with patch.object(sys, "argv", argv), patch.object(os, "write") as report, redirect_stderr(diagnostic):
            self.assertEqual(driver["main"](), 2)
        report.assert_not_called()
        self.assertIn("unapproved mux generation", diagnostic.getvalue())
        self.assertTrue(os.path.exists(self.args["path"]))
        self.assertEqual(self.operations, [])

    def test_missing_listener_with_stale_approval_reports_not_connected(self):
        os.unlink(self.args["path"])
        self.assertFalse(driver["shutdown"](self.args | {"force": True}, self.deadline()))
        self.assertFalse(os.path.exists(self.args["marker"]))
        self.assertEqual(self.operations, [])

    def test_deadline_allows_only_channel_eof_teardown_after_dispatch(self):
        reader, writer = os.pipe()
        self.addCleanup(os.close, reader)
        deadline = time.monotonic() + 0.25

        def run(server, _request):
            stdin, stdout, stderr = self.descriptors(server)
            try:
                send(server, words(driver["SESSION_OPENED"], 2, 42))
                self.assertEqual(os.read(stdin, 1), b"")
                self.assertGreaterEqual(time.monotonic(), deadline)
                send(server, words(driver["EXIT_MESSAGE"], 42, 143))
            finally:
                for fd in (stdin, stdout, stderr):
                    os.close(fd)

        timeout = threading.Timer(max(0, deadline - time.monotonic()), os.close, (writer,))
        timeout.start()
        try:
            with self.fixture(run):
                code = driver["relay"](self.args | {"teardownMs": 500}, deadline, (reader, 1, 2))
            self.assertEqual(code, 143)
            self.assertEqual(len(self.operations), 1)
        finally:
            timeout.join(1)

    def test_idle_deadline_starts_after_active_lease_releases(self):
        terminated = threading.Event()

        class Child:
            def poll(self):
                return 0 if terminated.is_set() else None

            def terminate(self):
                terminated.set()

        args = self.args | {"idle": 0.02}
        with driver["lease"](args, "first", self.deadline(), shared=True):
            worker = threading.Thread(target=driver["supervise"], args=(args, Child(), self.approval), daemon=True)
            worker.start()
            self.assertFalse(terminated.wait(0.3))
            self.assertTrue(os.path.exists(args["marker"]))
        self.assertTrue(terminated.wait(2))
        worker.join(1)
        self.assertFalse(os.path.exists(args["marker"]))
        self.assertFalse(os.path.exists(args["path"]))

    def test_request_blocked_on_guard_never_connects_after_expiry(self):
        deadline = time.monotonic() + 0.06
        with driver["guard"](self.args, self.deadline()):
            with patch.object(socket, "socket", side_effect=AssertionError("unexpected connection")):
                with self.assertRaises(driver["ConnectionLost"]):
                    self.relay(deadline=deadline)
        self.assertEqual(self.operations, [])


    def test_closed_input_before_dispatch_never_opens_mux(self):
        reader, writer = os.pipe()
        os.close(writer)
        try:
            with patch.object(socket, "socket", side_effect=AssertionError("unexpected connection")):
                with self.assertRaises(driver["ConnectionLost"]):
                    driver["relay"](self.args | {"teardownMs": 2000}, self.deadline(), (reader, 1, 2))
        finally:
            os.close(reader)
        self.assertEqual(self.operations, [])


if __name__ == "__main__":
    unittest.main()
