"""A synthetic qualification driver boundary with no live socket listener."""
import json
import os
from pathlib import Path
import stat
import sys

if len(sys.argv) < 7:
    sys.exit(0)  # The qualification runtime probe.
action, args = sys.argv[5], json.loads(sys.argv[6])
root = Path(os.environ["FAKE_ROOT"])
if action == "config":
    assert args["executable"]["inode"] == os.environ["FAKE_MANAGED_INODE"]
    argv = args["argv"]
    assert argv[0] == str(root / "pinned" / "ssh")
    assert argv[argv.index("-F") + 1] == "/dev/null"
    assert argv[-1] == "ssh://fixture@127.0.0.1:40261"
    with (root / "config-queries").open("a") as calls:
        calls.write(json.dumps(argv) + "\n")
    print("addkeystoagent false")
    sys.exit(0)

path, marker = Path(args["path"]), Path(args["marker"])
live = root / ("master-" + args["destination"].replace("/", "_"))
if action == "stop":
    existed = marker.exists()
    path.unlink(missing_ok=True)
    marker.unlink(missing_ok=True)
    live.unlink(missing_ok=True)
    os.write(3, b"disconnected\n" if existed else b"not_connected\n")
    sys.exit(0)

assert action == "launch"
argv = args["argv"]
assert argv[0] == str(root / "pinned" / "ssh") and "-MN" in argv and "-f" not in argv
assert "ControlPersist=no" in argv and "ForkAfterAuthentication=no" in argv
assert "ClearAllForwardings=yes" in argv and "PermitLocalCommand=no" in argv
root = Path(os.environ["FAKE_ROOT"])
with (root / "qualified-launches").open("a") as calls:
    calls.write(json.dumps({"argv": argv, "idle": args["idle"]}) + "\n")

pid = int(os.environ["FAKE_MASTER_PID"])
mode = os.environ.get("FAKE_AGENT_AUTH")
if "-E" in argv:
    log = Path(argv[argv.index("-E") + 1])
    fingerprint = "SHA256:" + "A" * 43
    evidence_pid = os.getpid() if mode == "supervisor" else pid
    log.write_bytes((
        f"debug1: sshconnect2.c:input_userauth_pk_ok():716 (pid={evidence_pid}): "
        f"Server accepts key: fixture ED25519 {fingerprint} explicit\r\n"
        f"debug1: sshconnect.c:maybe_add_key_to_agent():1623 (pid={evidence_pid}): "
        "identity added to agent: fixture\r\n"
        f"sshconnect2.c:ssh_userauth2():469 (pid={evidence_pid}): "
        'Authenticated to fixture ([127.0.0.1]:22) using "publickey".\r\n'
    ).encode())
    if "AddKeysToAgent=yes" in argv:
        (root / "agent-state").write_text("match")

os.mknod(path, stat.S_IFSOCK | 0o600)
live.touch()
info = path.stat()
boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
start = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19]
marker.write_text(json.dumps({
    "schemaVersion": 1, "launch": "detached-mux-v2", "generation": "fixture-generation",
    "destination": args["destination"], "configIdentity": args["configIdentity"],
    "executable": args["executable"]["inode"],
    "peer": f"{boot}:{pid}:{start}", "socket": f"{info.st_dev}:{info.st_ino}:{info.st_ctime_ns}",
}))
marker.chmod(0o600)
print(f"ready {pid}")
