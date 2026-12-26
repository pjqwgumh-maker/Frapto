# SPDX-License-Identifier: Apache-2.0
#
# Runs a command on a pseudo terminal for the end-to-end tests (Node has no pty in its standard library).
#
#   python3 -I pty-driver.py ROWS COLS CWD CMD [ARGS...]
#
# The driver's standard input goes to the terminal (keystrokes), what the program writes to the terminal is copied to
# the driver's standard output, and file descriptor 3 carries events, one per line:
#   pid <n>                      the program has started (n is its pid; signals are sent to it)
#   exit <code> <signal>         the program has ended; code is its exit code, or -1 when a signal killed it
#   raw                          the program has switched the terminal to raw mode (ICANON cleared); sent once. A program
#                                that has not done this yet may still be starting: keys sent before it are echoed by the
#                                line discipline and lost to the program, so tests wait for this line before typing.
#   tty icanon=<0|1> echo=<0|1>  the terminal's input modes at that moment (raw mode leaves both at 0)
# When the driver's standard input ends, the terminal is hung up (the program gets SIGHUP), as when a window closes.
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios

rows, cols, cwd = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
cmd = sys.argv[4:]
events = os.fdopen(3, "w", buffering=1)

pid, master = pty.fork()
if pid == 0:
    os.chdir(cwd)
    os.execvp(cmd[0], cmd)
    os._exit(127)

fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
events.write("pid %d\n" % pid)

stdin_open = True
exited = False
status = 0
raw_seen = False


def watch_raw():
    # Ink draws its first frame BEFORE it enables raw mode (a passive effect), so the first frame says nothing about
    # whether keys will reach the program: the terminal's own flags do.
    global raw_seen
    if raw_seen or exited:
        return
    try:
        lflag = termios.tcgetattr(master)[3]
    except Exception:  # noqa: BLE001
        return
    if not lflag & termios.ICANON:
        raw_seen = True
        events.write("raw\n")


def reap():
    global exited, status
    if exited:
        return
    done, st = os.waitpid(pid, os.WNOHANG)
    if done:
        exited = True
        status = st


while True:
    reap()
    watch_raw()
    fds = [master] + ([0] if stdin_open else [])
    try:
        ready, _, _ = select.select(fds, [], [], 0.01)
    except InterruptedError:
        continue
    if master in ready:
        try:
            data = os.read(master, 65536)
        except OSError:
            data = b""
        if data:
            os.write(1, data)
        elif exited:
            break
        else:
            # EOF on the master with the child still there: wait for it
            pass
    if stdin_open and 0 in ready:
        data = os.read(0, 65536)
        if data:
            try:
                os.write(master, data)
            except OSError:
                pass
        else:
            stdin_open = False
            # the window closed: hang the terminal up
            try:
                os.kill(pid, signal.SIGHUP)
            except OSError:
                pass
    if exited and master not in ready:
        break

# what is left in the pipe
while True:
    try:
        ready, _, _ = select.select([master], [], [], 0.05)
        if not ready:
            break
        data = os.read(master, 65536)
        if not data:
            break
        os.write(1, data)
    except OSError:
        break

try:
    attrs = termios.tcgetattr(master)
    lflag = attrs[3]
    events.write(
        "tty icanon=%d echo=%d\n"
        % (1 if lflag & termios.ICANON else 0, 1 if lflag & termios.ECHO else 0)
    )
except Exception as e:  # noqa: BLE001
    events.write("tty unknown %s\n" % type(e).__name__)
if os.WIFEXITED(status):
    events.write("exit %d 0\n" % os.WEXITSTATUS(status))
else:
    events.write("exit -1 %d\n" % os.WTERMSIG(status))
events.flush()
