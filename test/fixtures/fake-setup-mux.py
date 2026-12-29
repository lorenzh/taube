"""Run admitted shell operations in a disposable fake receiver home."""
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys

# The candidate's runtime capability probe.
if len(sys.argv) < 6:
    sys.exit(0)

assert sys.argv[5] == "relay"
request = json.loads(sys.argv[6])
root = Path(os.environ["FAKE_ROOT"])
assert request["destination"] == "ssh://pi5"
remote = root / "pi5"
assert request["generation"] == "observed"
frame = sys.stdin.readline()
args = shlex.split(request["command"])
operation = args[5]
with (root / "mux-calls").open("a") as log:
    log.write(json.dumps([operation, json.loads(frame)]) + "\n")

if operation == "taube-setup-v1" and os.environ.get("FAKE_SETUP_FRAME") == "probe":
    frame = '""\n'
with subprocess.Popen(
    args,
    cwd=remote,
    env={**os.environ, "HOME": str(remote), "LOSOFT_TAUBE_HOME": str(remote)},
    stdin=subprocess.PIPE,
    text=True,
) as child:
    os.write(3, b"started\n")
    child.stdin.write(frame)
    child.stdin.flush()
    sys.exit(child.wait())
