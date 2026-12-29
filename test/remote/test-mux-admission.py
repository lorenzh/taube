#!/usr/bin/env python3
"""Exercise mux admission with connected socketpairs and replaceable socket inodes."""
import array
import os
from pathlib import Path
import runpy
import socket
import stat
import tempfile
import threading
import unittest
from unittest.mock import patch

mux = runpy.run_path(str(Path(__file__).with_name("mux-admission.py")))


class ConnectedSocket:
    def __init__(self, client):
        self.client = client

    def connect(self, _path):
        pass

    def __getattr__(self, name):
        return getattr(self.client, name)


class AdmissionTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.path = temporary.name + "/mux"
        os.mknod(self.path, stat.S_IFSOCK | 0o600)
        self.requests = []

    def fixture(self, *, pid=None, reply=None):
        client, server = socket.socketpair()
        server.settimeout(3)
        errors = []

        def exchange():
            try:
                with server:
                    self.serve(server, pid, reply)
            except (BrokenPipeError, ConnectionResetError):
                return
            except Exception as error:
                errors.append(error)

        worker = threading.Thread(target=exchange)
        worker.start()
        self.addCleanup(self.finish, worker, errors)
        self.addCleanup(client.close)
        return patch.object(socket, "socket", return_value=ConnectedSocket(client))

    def finish(self, worker, errors):
        worker.join(4)
        self.assertFalse(worker.is_alive())
        self.assertFalse(errors, errors)

    def serve(self, server, pid, reply):
        receive, send, words = (mux[key] for key in ("receive", "send", "words"))
        for request, response in (
            (words(1, 4), words(1, 4)),
            (words(mux["ALIVE"], 1), words(0x80000005, 1, pid or os.getpid())),
        ):
            self.assertEqual(receive(server), request)
            send(server, response)
        if not server.recv(1, socket.MSG_PEEK):
            return
        self.requests.append(receive(server))
        for _ in range(3):
            data, descriptors, _, _ = server.recvmsg(1, socket.CMSG_SPACE(4))
            self.assertEqual(data, b"\0")
            for _, _, raw in descriptors:
                for descriptor in array.array("i", raw):
                    os.close(descriptor)
        if reply is not None:
            send(server, reply)
            return
        send(server, words(mux["SESSION_OPENED"], 2, 42))
        send(server, words(mux["EXIT_MESSAGE"], 42, 0))

    def approve(self):
        with self.fixture():
            return mux["approve"](self.path, "receiver", "config", mux["deadline"]())

    def admit(self, approval, **changes):
        args = dict(path=self.path, approval=approval, destination="receiver",
                    config="config", generation=approval[2], deadline=mux["deadline"](), host="build")
        return mux["admit"](**(args | changes))

    def replace(self):
        os.rename(self.path, self.path + ".old")
        os.mknod(self.path, stat.S_IFSOCK | 0o600)

    def test_allowed_operation_opens_channel_and_passes_descriptors(self):
        approval = self.approve()
        with self.fixture():
            channel = self.admit(approval)
            try:
                self.assertEqual(channel.open(b"fixture-command", (0, 1, 2)), 0)
            finally:
                channel.close()
        self.assertEqual(len(self.requests), 1)
        self.assertTrue(self.requests[0].endswith(b"fixture-command"))

    def test_replacement_before_and_after_admission(self):
        approval = self.approve()
        with self.fixture():
            pending = self.admit(approval)
            self.replace()
            try:
                with self.assertRaises(mux["ConnectionLost"]) as failure:
                    pending.open(b"must-not-run", (0, 1, 2))
                self.assertEqual(failure.exception.error_code, "connection_lost")
                self.assertEqual(failure.exception.fix["argv"], ["taube", "hosts", "connect", "build"])
            finally:
                pending.close()
        with self.fixture(), self.assertRaises(OSError):
            self.admit(approval)
        self.assertEqual(self.requests, [])

    def test_missing_socket_wrong_context_wrong_pid_and_expired_deadline(self):
        approval = self.approve()
        for change in (dict(generation="other"), dict(config="other"), dict(destination="other")):
            with self.assertRaises(OSError):
                self.admit(approval, **change)
        with self.fixture(pid=os.getpid() + 1), self.assertRaises(OSError):
            self.admit(approval)
        with self.assertRaises(mux["ConnectionLost"]) as failure:
            self.admit(approval, deadline=0)
        self.assertIsInstance(failure.exception.__cause__, TimeoutError)
        os.unlink(self.path)
        with self.assertRaises(OSError):
            self.admit(approval)
        self.assertEqual(self.requests, [])

    def test_refusal_and_uncertain_outcomes(self):
        approval = self.approve()
        refusal = mux["words"](0x80000003, 2) + mux["string"](b"Session open refused by peer")
        for reply, error in ((refusal, mux["Refused"]), (b"", mux["Uncertain"])):
            with self.fixture(reply=reply):
                channel = self.admit(approval)
                try:
                    with self.assertRaises(error) as failure:
                        channel.open(b"attempt-once", (0, 1, 2))
                    expected = "ssh_channel_refused" if error is mux["Refused"] else "ssh_operation_uncertain"
                    self.assertEqual(failure.exception.error_code, expected)
                finally:
                    channel.close()
        self.assertEqual(len(self.requests), 2)


if __name__ == "__main__":
    unittest.main()
