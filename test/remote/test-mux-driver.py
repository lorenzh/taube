#!/usr/bin/env python3
"""Exercise the shipped mux driver with socketpairs, without an SSH service."""
import array
import os
from pathlib import Path
import runpy
import socket
import stat
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

driver = runpy.run_path(str(Path(__file__).parents[2] / "src/remote/mux-driver.py"))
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
        self.approval = dict(schemaVersion=1, launch="detached-mux-v1", generation="first",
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
