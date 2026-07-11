#!/usr/bin/env python3
"""PTY bridge for the opencode sidebar webview.

Spawns the given command inside a real pseudo-terminal and shuttles bytes
between that PTY and the extension host over stdin/stdout.

Protocol (newline-delimited JSON, one message per line):
  ext -> bridge (on our stdin):
    {"t":"i","d":"<base64>"}      write bytes to the PTY
    {"t":"r","c":<cols>,"r":<rows>}  resize the PTY
    {"t":"x"}                     terminate the child
  bridge -> ext (on our stdout):
    {"t":"o","d":"<base64>"}      bytes read from the PTY
    {"t":"e","c":<exitcode>}      child exited (final message)
    {"t":"err","m":"<message>"}   spawn failed / fatal error

The child's own output is written to the PTY slave, never to our stdout, so
our stdout stays clean JSON.
"""

import base64
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios

_out = sys.stdout.buffer


def emit(obj):
    _out.write((json.dumps(obj) + "\n").encode("utf-8"))
    _out.flush()


def set_winsize(fd, rows, cols):
    rows = max(1, int(rows))
    cols = max(1, int(cols))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def main():
    argv = sys.argv[1:]
    if not argv:
        argv = [os.environ.get("SHELL", "/bin/bash")]

    master_fd, slave_fd = pty.openpty()
    set_winsize(master_fd, 24, 80)

    try:
        proc = subprocess.Popen(
            argv,
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            preexec_fn=os.setsid,
            close_fds=True,
        )
    except FileNotFoundError:
        os.close(master_fd)
        os.close(slave_fd)
        emit({"t": "err", "m": "spawn failed: %s not found" % argv[0]})
        emit({"t": "e", "c": 127})
        return
    except Exception as exc:  # pragma: no cover - defensive
        os.close(master_fd)
        os.close(slave_fd)
        emit({"t": "err", "m": "spawn failed: %s" % exc})
        emit({"t": "e", "c": 1})
        return

    # Only the child keeps the slave end open.
    os.close(slave_fd)

    stdin_fd = sys.stdin.fileno()
    inbuf = b""

    def kill_child():
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        except Exception:
            pass

    try:
        while True:
            try:
                readable, _, _ = select.select([master_fd, stdin_fd], [], [])
            except (InterruptedError, OSError):
                continue

            if master_fd in readable:
                try:
                    data = os.read(master_fd, 65536)
                except OSError:
                    data = b""
                if data:
                    emit({"t": "o", "d": base64.b64encode(data).decode("ascii")})
                else:
                    # EOF on the master: the child closed the PTY / exited.
                    break

            if stdin_fd in readable:
                try:
                    chunk = os.read(stdin_fd, 65536)
                except OSError:
                    chunk = b""
                if not chunk:
                    # The extension host went away; take the child with us.
                    kill_child()
                    break
                inbuf += chunk
                while b"\n" in inbuf:
                    line, inbuf = inbuf.split(b"\n", 1)
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        msg = json.loads(line)
                    except ValueError:
                        continue
                    kind = msg.get("t")
                    if kind == "i":
                        try:
                            os.write(master_fd, base64.b64decode(msg["d"]))
                        except OSError:
                            pass
                    elif kind == "r":
                        try:
                            set_winsize(master_fd, msg.get("r", 24), msg.get("c", 80))
                        except OSError:
                            pass
                    elif kind == "x":
                        kill_child()
                        break
    finally:
        # Drain whatever the child emitted on its way out.
        try:
            while True:
                data = os.read(master_fd, 65536)
                if not data:
                    break
                emit({"t": "o", "d": base64.b64encode(data).decode("ascii")})
        except OSError:
            pass
        try:
            os.close(master_fd)
        except OSError:
            pass
        if proc.poll() is None:
            kill_child()
        try:
            code = proc.wait(timeout=5)
        except Exception:
            code = -1
        emit({"t": "e", "c": code if code is not None else -1})


if __name__ == "__main__":
    main()
