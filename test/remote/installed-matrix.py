#!/usr/bin/env python3
"""Caller-run #261 matrix. Requires the disposable loopback sshd in the lab guide."""
import argparse
import contextlib
import fcntl
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time


def require(condition, detail):
    if not condition:
        raise RuntimeError(detail)


def write_json(path, value):
    path.write_text(json.dumps(value) + "\n")


def poll(get, description, seconds=15):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        result = get()
        if result:
            return result
        time.sleep(0.025)
    raise RuntimeError("Timed out waiting for " + description)


def receiver(root, node, cli, argv):
    os.environ["LOSOFT_TAUBE_HOME"] = str(root / "receiver")
    with (root / "commands.jsonl").open("a") as log:
        log.write(json.dumps([os.environ["SSH_CONNECTION"], argv]) + "\n")
    os.chdir(root / "work")
    command = [node, cli, *argv]
    if (root / "withhold").exists() and argv[1:3] == ["sessions", "send"]:
        # Commit through the ordinary receiver, then hold its receipt off the wire.
        result = subprocess.run(command, stdout=subprocess.PIPE, timeout=20)
        require(result.returncode == 0, "Receiver did not commit the send")
        checkpoint = root / "accepted.tmp"
        write_json(checkpoint, json.loads(result.stdout))
        checkpoint.rename(root / "accepted.json")
        until = time.monotonic() + 30
        while not (root / "release").exists() and time.monotonic() < until:
            time.sleep(0.05)
        if (root / "release").exists():
            return 0
        raise RuntimeError("Withheld receipt fixture was not released")
    os.execv(node, command)


class Lab:
    def __init__(self, args):
        self.args = args
        self.root = args.sshd_log.parent / "matrix"
        self.root.mkdir(mode=0o700)
        self.work = self.root / "work"
        self.caller = self.root / "caller"
        self.receiving = self.root / "receiver"
        for path in (self.work, self.caller, self.receiving):
            path.mkdir()
        self.node = str(args.node.resolve())
        self.base = [self.node, str(args.receiver_cli.resolve())]
        self.cli = [self.node, str(args.cli.resolve())]
        self.log = self.root / "commands.jsonl"
        self.log.touch()
        self.home = self.root / "host-config"
        self.home.mkdir()
        self.children = []
        self.identity = ["--dispatcher", "lab"]
        peer = args.peer.resolve()
        write_json(self.work / ".acpxrc.json", {
            "agents": {"claude": {"argv": [self.node, str(peer), "mode-from-file"]}}
        })
        write_json(self.home / "config.json", {"hosts": {"lab": {
            "ssh": f"ssh://127.0.0.1:{args.port}",
            "command": [sys.executable, str(Path(__file__).resolve()), "_receiver",
                        str(self.root), *self.base],
        }}})

    def env(self, home):
        env = os.environ.copy()
        for key in ("CODEX_TOOL_CALL_ID", "CLAUDE_CODE_SESSION_ID", "CLAUDECODE",
                    "CLAUDE_CODE_CHILD_SESSION", "GROK_SESSION_ID", "GROK_EVENT",
                    "GROK_HOOK_EVENT", "TAUBE_INHERITED_CALLER_SIGNALS"):
            env.pop(key, None)
        env.update(LOSOFT_TAUBE_HOME=str(home), TAUBE_DISPATCHER="lab",
                   CODEX_THREAD_ID="loopback-fixture",
                   GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1",
                   GIT_CEILING_DIRECTORIES=str(self.root))
        return env

    def execute(self, args, home, *, base=False, expected=None, input_text=""):
        result = subprocess.run(
            [*(self.base if base else self.cli), *args],
            env=self.env(home), cwd=self.work if base else self.caller,
            input=input_text, text=True, capture_output=True, timeout=40,
        )
        output = result.stdout + result.stderr
        require(
            (result.returncode == 0 if expected is None else
             result.returncode != 0 and expected in output),
            f"{args}: exit {result.returncode}\n{output}",
        )
        return json.loads(result.stdout) if expected is None else output

    def host(self, *args):
        return self.execute(["hosts", *args, "--json"], self.home)

    def generation(self):
        inventory = self.host("--passive", "--connected")
        require(inventory["capabilities"]["generationBoundSessions"] is True,
                "Admission is disabled on this installed runtime")
        return inventory["hosts"][0]["masterGeneration"]

    def marker(self):
        markers = list((self.home / "ssh").glob("*.connected"))
        require(len(markers) == 1, f"Expected one marker: {markers}")
        return markers[0]

    def count(self):
        return len(self.log.read_text().splitlines())

    def auth(self):
        return self.args.sshd_log.read_text().count("Accepted publickey")

    def bound(self, generation, *args):
        output = ["--output", "json"] if args[0] in ("list", "resume", "continue") else []
        return ["sessions", *args, "--host", "lab", "--connected-only",
                "--master-generation", generation, *self.identity, *output]

    def session(self, generation, *args, expected=None):
        return self.execute(self.bound(generation, *args), self.home,
                            expected=expected)

    def seed(self, prompt, request, mode="normal", permission="deny", detach=False):
        (self.work / ".fixture-mode").write_text(mode)
        result = self.execute(
            ["dispatch", "claude", "--prompt", prompt, "--request-id", request,
             "--permission-mode", permission, "--output", "json", *self.identity,
             *(["--detach"] if detach else [])],
            self.receiving, base=True,
        )
        return result

    def terminal(self, session_id):
        return self.execute(["sessions", "wait", session_id, "--timeout-ms", "12000",
                             *self.identity],
                            self.receiving, base=True)["sessions"][0]

    def start(self, args):
        command = [*self.cli, *args]
        child = subprocess.Popen(command, cwd=self.caller, env=self.env(self.home),
                                 stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, text=True)
        self.children.append(child)
        return child

    def report(self, case):
        print(f"PASS {case}", flush=True)

    def relay_child(self, client):
        for task in Path(f"/proc/{client.pid}/task").iterdir():
            with contextlib.suppress(FileNotFoundError):
                for pid in (task / "children").read_text().split():
                    with contextlib.suppress(FileNotFoundError):
                        if b"\0relay\0" in Path(f"/proc/{pid}/cmdline").read_bytes():
                            return int(pid)
        return None

    def operations(self, gen):
        before = self.auth()
        first = self.seed("first answer", "one", mode="unique")["sessionId"]
        second = self.seed("second answer", "two")["sessionId"]
        self.session(gen, "wait", first, "--result-file", "answer.txt")
        self.session(gen, "wait", first, second, "--result-dir", "answers")
        require((self.caller / "answer.txt").read_text() == "first answer", "wrong file")
        require(sorted(p.read_text() for p in (self.caller / "answers").iterdir()) ==
                ["first answer", "second answer"], "wrong directory answers")
        require(not (self.work / "answer.txt").exists() and not (self.work / "answers").exists(),
                "result files were written on the receiver")
        self.report("wait with caller result file and directory")

        for decision in (["--option", "once"], ["--cancel"]):
            sid = self.seed("request permission", f"perm-{decision[0][2:]}",
                            permission="caller", detach=True)["sessionId"]
            request, = self.session(gen, "permissions", sid, "--wait")["requests"]
            require(self.session(gen, "permissions", sid)["requests"] == [request],
                    "permission listing differs from wait")
            require(self.session(gen, "permission", sid, request["requestId"],
                                 *decision)["accepted"] is True, "permission not accepted")
            self.terminal(sid)
        self.report("permission wait, list, decision and cancel")

        live = self.seed("request permission", "live", mode="compact",
                         permission="caller", detach=True)["sessionId"]
        try:
            request, = self.session(gen, "permissions", live, "--wait")["requests"]
            sent = self.session(gen, "send", live, "--prompt", "queued text")
            compact = self.session(gen, "compact", live)
            self.session(gen, "permission", live, request["requestId"], "--option", "once")
            turns = []
            def queued_turns():
                nonlocal turns
                turns = self.session(gen, "turns", live)["turns"]
                return {sent["messageId"], compact["messageId"]} <= {
                    turn.get("messageId") for turn in turns if turn["status"] == "completed"
                }
            try:
                poll(queued_turns, "completed send and compact turns")
            except RuntimeError as error:
                raise RuntimeError(f"{error}: {sent=}, {compact=}, {turns=}") from error
        finally:
            # The runner can finish on its own as soon as its queue is empty.
            with contextlib.suppress(RuntimeError):
                self.session(gen, "stop", live)
            self.terminal(live)
        self.report("send and advertised compact")

        def restored(form, source, prompt):
            result = self.session(gen, form, source, "--prompt", prompt)
            require(result["status"] == "completed" and result["sessionId"] != source
                    and result["resumedFromSessionId"] == source
                    and result["text"] == prompt, f"{form}: {result}")
        (self.work / ".fixture-mode").write_text("unique")
        restored("resume", first, "resumed answer")
        failed = self.seed("fail here", "failure", mode="fail-turn", detach=True)["sessionId"]
        require(self.terminal(failed)["status"] == "failed", "fixture did not fail")
        (self.work / ".fixture-mode").write_text("normal")
        restored("continue", failed, "continued answer")
        self.report("resume and continue")

        # Age one generated terminal record, leaving the other records as controls.
        for path in (self.receiving / "sessions").glob("*.json"):
            record = json.loads(path.read_text())
            session = record.get("session", {})
            if session.get("id") == second:
                session["startedAt"] = session["finishedAt"] = "2001-01-01T00:00:00.000Z"
                write_json(path, record)
                break
        else:
            raise RuntimeError("could not find terminal record to age")
        preview = self.session(gen, "prune", "--older-than", "1d")
        require(preview["selectedIds"] == [second] and path.exists(), str(preview))
        applied = self.session(gen, "prune", "--older-than", "1d", "--apply")
        require(applied["deletedCount"] == 1 and not path.exists(), str(applied))
        require(self.auth() == before, "session operations opened a new login")
        self.report("eligible prune preview and apply")

    def cancel_queued(self, gen):
        marker = self.marker()
        baseline = self.count(), self.auth()
        with Path(str(marker) + ".guard").open("a") as guard:
            fcntl.flock(guard, fcntl.LOCK_EX)
            child = self.start(self.bound(gen, "list"))
            poll(lambda: self.relay_child(child), "relay child behind held guard")
            child.terminate()
            stdout, stderr = child.communicate(timeout=8)
            require(child.returncode != 0, stdout + stderr)
        require((self.count(), self.auth()) == baseline, "cancelled request escaped guard")
        self.report("queued admission cancellation")

    def reconnect_with_watch(self, gen):
        def commands():
            return [json.loads(line) for line in self.log.read_text().splitlines()]

        initial = self.count()
        auth = self.auth()
        session_id = self.seed("old generation", "rotation-source")["sessionId"]
        watch = self.start(self.bound(gen, "watch", "--output", "json"))
        poll(lambda: self.count() > initial, "old receiver watch")
        old_peer, argv = commands()[initial]
        require(argv[1:3] == ["sessions", "watch"], str(argv))
        disconnect = self.start(["hosts", "disconnect", "lab", "--json"])
        try:
            poll(lambda: not self.host("--connected", "--passive")["hosts"],
                 "withdrawn generation during graceful disconnect")
            self.session(gen, "send", session_id, "--prompt", "revoked", expected="connection_lost")
            require((self.count(), self.auth()) == (initial+1, auth),
                    "withdrawn generation reached receiver")
            require(watch.poll() is None, "old watch ended before reconnect")
            connect = self.start(["hosts", "connect", "lab", "--persist", "forever", "--json"])
            stdout, stderr = connect.communicate(timeout=20)
            require(connect.returncode == 0, stdout + stderr)
            fresh = self.generation()
            require(fresh and fresh != gen and self.auth() == auth+1, "new generation not established")
            self.session(gen, "send", session_id, "--prompt", "stale", expected="connection_lost")
            self.session(fresh, "list")
            rows = commands()[initial:]
            require(len(rows) == 2 and rows[1][1][1:3] == ["sessions", "list"] and
                    rows[1][0] != old_peer and self.auth() == auth+1, str(rows))
        finally:
            if watch.poll() is None:
                watch.terminate()
            watch.communicate(timeout=10)
        stdout, stderr = disconnect.communicate(timeout=10)
        require(disconnect.returncode == 0, stdout + stderr)
        self.report("old watch, graceful disconnect, explicit reconnect and stale sends")
        return fresh

    def uncertain(self, gen):
        live = self.seed("request permission", "uncertain", permission="caller",
                         detach=True)["sessionId"]
        request, = self.session(gen, "permissions", live, "--wait")["requests"]
        checkpoint = self.root / "accepted.json"
        (self.root / "withhold").touch()
        baseline = self.count(), self.auth()
        child = self.start(self.bound(gen, "send", live, "--prompt", "once only"))
        try:
            receipt = poll(lambda: json.loads(checkpoint.read_text())
                           if checkpoint.exists() and checkpoint.stat().st_size else None,
                           "durable receiver-side send receipt")
            require(receipt["sessionId"] == live and receipt["messageId"], str(receipt))
            boot, peer, start = json.loads(self.marker().read_text())["peer"].split(":")
            with contextlib.ExitStack() as stack:
                fd = os.pidfd_open(int(peer))
                stack.callback(os.close, fd)
                stat = Path(f"/proc/{peer}/stat").read_text().rsplit(")", 1)[1].split()
                require(boot == Path("/proc/sys/kernel/random/boot_id").read_text().strip()
                        and start == stat[19], "master process identity changed")
                signal.pidfd_send_signal(fd, signal.SIGTERM)
            stdout, stderr = child.communicate(timeout=12)
            require(child.returncode != 0 and "ssh_operation_uncertain" in stderr
                    and not stdout, stdout + stderr)
            require((self.count(), self.auth()) == (baseline[0] + 1, baseline[1]),
                    "uncertain send replayed or authenticated")
        finally:
            (self.root / "release").touch()
            self.execute(["sessions", "permission", live, request["requestId"],
                          "--cancel", *self.identity],
                         self.receiving, base=True)
            self.terminal(live)
        self.report("committed send loses receipt without replay")

    def run(self):
        available = self.host("--passive")["capabilities"]["generationBoundSessions"]
        require(available is True, "unsupported runtime or closed production gate")
        try:
            self.host("connect", "lab", "--persist", "forever")
            gen = self.generation()
            self.operations(gen)
            self.cancel_queued(gen)
            self.uncertain(self.reconnect_with_watch(gen))
        finally:
            for child in self.children:
                if child.poll() is None:
                    child.kill()
                child.communicate(timeout=5)
            try:
                self.host("disconnect", "lab", "--force")
            except (RuntimeError, subprocess.TimeoutExpired) as error:
                print(f"Cleanup: {error}", file=sys.stderr)


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "_receiver":
        root, node, cli, *argv = sys.argv[2:]
        return receiver(Path(root), node, cli, argv)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, required=True, help="installed admission CLI")
    parser.add_argument("--receiver-cli", type=Path, required=True, help="installed normal CLI")
    parser.add_argument("--node", type=Path, required=True)
    parser.add_argument("--peer", type=Path, default=Path("fixtures/resume-agent.ts"))
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--sshd-log", type=Path, required=True)
    args = parser.parse_args()
    require(1024 <= args.port <= 65535, "Use a dedicated nonprivileged loopback port")
    args.sshd_log = args.sshd_log.resolve(strict=True)
    require(args.sshd_log.parent.parent == Path("/tmp") and
            args.sshd_log.parent.name.startswith("tb-mux."),
            "Use the fresh /tmp/tb-mux.* sshd from the disposable lab guide")
    require(args.sshd_log.parent.stat().st_uid == os.getuid() and os.getuid() != 0,
            "Run as the non-root owner of the disposable lab")
    Lab(args).run()
    return 0


if __name__ == "__main__":
    sys.exit(main())
