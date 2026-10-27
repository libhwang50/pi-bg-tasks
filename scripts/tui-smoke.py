#!/usr/bin/env python3
"""Drive Pi's interactive UI in a pty and exercise the /bg command paths.

Usage: python3 scripts/tui-smoke.py [extra pi args...]
Exits 1 when the transcript shows an extension error or the widget never appeared.
"""
import os
import pty
import re
import select
import subprocess
import sys
import time

EXT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def run_pi(steps, extra):
    cmd = ["pi", "-e", os.path.join(EXT, "index.ts"), "--no-extensions"] + extra
    pid, fd = pty.fork()
    if pid == 0:
        os.environ["TERM"] = "xterm-256color"
        os.execvp(cmd[0], cmd)
    buf = bytearray()

    def pump(seconds):
        end = time.time() + seconds
        while time.time() < end:
            r, _, _ = select.select([fd], [], [], 0.2)
            if not r:
                continue
            try:
                buf.extend(os.read(fd, 65536))
            except OSError:
                return

    pump(6)
    for text, wait_for in steps:
        os.write(fd, text.encode() + b"\r")
        pump(wait_for)
    try:
        os.close(fd)
    except OSError:
        pass
    try:
        os.waitpid(pid, 0)
    except ChildProcessError:
        pass
    return buf.decode("utf-8", "replace")


def strip_ansi(text):
    text = re.sub(r"\x1b\[[0-9;?]*[ -/]*[@-~]", "", text)
    text = re.sub(r"\x1b\][^\x07\x1b]*(\x07|\x1b\\)", "", text)
    return text


def main():
    argv = sys.argv[1:]
    with_task = "--with-task" in argv
    extra = [item for item in argv if item != "--with-task"] or [
        "--model",
        "tokenharbor/deepseek-v4.1-flash:free",
        "--thinking",
        "off",
    ]
    steps = [
        ("/bg list", 1.5),
        ("/bg after 2", 1.0),
        ("/bg config", 1.0),
        ("/bg report settle", 1.0),
        ("/bg kill bg-9", 1.0),
        ("/bg nonsense", 1.0),
    ]
    if with_task:
        # Real long-running command: the call must return early, the widget must list it, and /bg kill
        # must stop it. This also renders the bash tool call and its backgrounded result in the TUI.
        steps = [
            ("Use the bash tool to run exactly: sleep 20 && echo TUI_TASK_DONE", 12.0),
            ("/bg list", 2.0),
            ("/bg status bg-1", 2.0),
            ("/bg kill bg-1", 3.0),
        ]
    steps.append(("/exit", 3.0))
    out = strip_ansi(run_pi(steps, extra))
    flat = " ".join(out.split())
    problems = [
        line
        for line in out.splitlines()
        if "Extension error" in line or "TypeError" in line or "is not a function" in line or "Uncaught" in line
    ]
    ok_widget = "background tasks" in flat.lower()
    ok_usage = "usage: /bg" in flat.lower() or "no task" in flat.lower()
    ok_moved = "moved to background" in flat.lower()
    ok_task_id = "bg-1" in flat
    print("extension errors:", problems[:5] or "none")
    print("widget/notify path seen:", ok_widget)
    print("command usage path seen:", ok_usage)
    if with_task:
        print("backgrounded notice rendered:", ok_moved)
        print("task id listed:", ok_task_id)
        if problems or not ok_moved or not ok_task_id:
            print("--- tail ---")
            print(flat[-2000:])
            sys.exit(1)
        return
    if problems or not ok_widget or not ok_usage:
        tail = flat[-1500:]
        print("--- tail ---")
        print(tail)
        sys.exit(1)


if __name__ == "__main__":
    main()
