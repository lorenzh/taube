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
        answered = False
        while chunk := os.read(child.stderr.fileno(), 4096):
            sys.stderr.buffer.write(chunk)
            sys.stderr.buffer.flush()
            seen.extend(chunk)
            if not answered and b"Install? [y/N] " in seen:
                os.write(master, (answer + "\n").encode())
                answered = True
        sys.exit(child.wait())
finally:
    os.close(master)
