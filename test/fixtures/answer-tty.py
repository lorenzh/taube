"""Give the CLI a terminal on stdin while preserving its JSON stdout."""
import os
import pty
import subprocess
import sys

answer, *argv = sys.argv[1:]
master, slave = pty.openpty()
try:
    with subprocess.Popen(argv, stdin=slave, stderr=subprocess.PIPE) as child:
        os.close(slave)
        seen = bytearray()
        answers = answer.split("\n")
        while chunk := os.read(child.stderr.fileno(), 4096):
            sys.stderr.buffer.write(chunk)
            sys.stderr.buffer.flush()
            seen.extend(chunk)
            if b"? [y/N] " in seen or b"Key number [Enter to skip] " in seen:
                reply = answers.pop(0) if answers else ""
                os.write(master, (reply + "\n").encode())
                seen.clear()
        sys.exit(child.wait())
finally:
    os.close(master)
