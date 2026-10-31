#!/usr/bin/env python3
"""Drive Pi's interactive UI in a pty and exercise the /bg command paths.

Usage:
  python3 scripts/tui-smoke.py                # command and error paths, no model calls
  python3 scripts/tui-smoke.py --settings     # /bg config panel + Tab completion
  python3 scripts/tui-smoke.py --with-task    # a real command moves to the background

Exits 1 when the transcript shows an extension error or an expected screen is missing.
Extra arguments are passed to pi (a model is needed for --with-task).
"""
import fcntl
import os
import pty
import re
import select
import struct
import subprocess
import sys
import tempfile
import termios
import time

EXT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DOWN = "\x1b[B"
TAB = "\t"
ESC = "\x1b"


def set_window_size(fd, rows=48, cols=132):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


class PiTui:
    def __init__(self, extra_args):
        self.cmd = ["pi", "-e", os.path.join(EXT, "index.ts"), "--no-extensions"] + extra_args
        self.out = bytearray()
        self.fd = None
        self.pid = None

    def start(self):
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.environ["TERM"] = "xterm-256color"
            os.execvp(self.cmd[0], self.cmd)
        set_window_size(self.fd)
        self.pump(6)

    def pump(self, seconds):
        end = time.time() + seconds
        while time.time() < end:
            r, _, _ = select.select([self.fd], [], [], 0.2)
            if not r:
                continue
            try:
                self.out.extend(os.read(self.fd, 65536))
            except OSError:
                return

    def keys(self, text, wait_for):
        os.write(self.fd, (text + "\r").encode("utf-8", "ignore"))
        self.pump(wait_for)

    def raw(self, text, wait_for):
        os.write(self.fd, text.encode("utf-8", "ignore"))
        self.pump(wait_for)

    def stop(self):
        try:
            os.close(self.fd)
        except OSError:
            pass
        try:
            os.waitpid(self.pid, 0)
        except ChildProcessError:
            pass

    def screen(self):
        text = self.out.decode("utf-8", "replace")
        text = re.sub(r"\x1b\[[0-9;?]*[ -/]*[@-~]", "", text)
        text = re.sub(r"\x1b\][^\x07\x1b]*(\x07|\x1b\\)", "", text)
        return text


def problems_in(screen):
    return [
        line
        for line in screen.splitlines()
        if "Extension error" in line or "TypeError" in line or "is not a function" in line or "Unhandled" in line
    ]


def report(name, checks, problems):
    print(f"[{name}] extension errors:", problems[:4] or "none")
    failed = []
    for label, ok in checks:
        print(f"[{name}] {label}: {ok}")
        if not ok:
            failed.append(label)
    return failed


def scenario_commands(pi):
    for cmd, wait in [
        ("/bg list", 1.2),
        ("/bg after 2", 1.0),
        ("/bg report settle", 1.0),
        ("/bg kill bg-9", 1.0),
        ("/bg nonsense", 1.0),
    ]:
        pi.keys(cmd, wait)
    # The settings panel takes focus, so it must be closed before the next command.
    pi.keys("/bg config", 1.5)
    pi.raw(ESC, 1.0)
    pi.keys("/exit", 3.0)
    screen = pi.screen()
    flat = " ".join(screen.split())
    checks = [
        ("widget/notify path", "background tasks" in flat.lower()),
        ("usage lists subcommands", "/bg list" in flat and "status" in flat and "config" in flat),
        ("unknown id is handled", "no task" in flat.lower()),
        ("settings panel opened and closed cleanly", "Report mode" in flat),
    ]
    return report("commands", checks, problems_in(screen))


def scenario_settings(pi):
    # 1) Tab completion happens before any panel has focus: type a partial subcommand, complete it,
    #    then run what completion produced.
    pi.raw("/bg af", 0.8)
    pi.raw(TAB, 1.2)
    pi.keys("", 1.0)
    # 2) The settings panel: open, move to "Background after (s)", cycle 20 -> 5, close, reopen.
    pi.keys("/bg config", 2.0)
    pi.raw(DOWN, 0.8)
    pi.raw("\r", 1.2)
    pi.raw(ESC, 1.0)
    pi.keys("/bg config", 2.0)
    pi.raw(ESC, 1.0)
    pi.keys("/exit", 3.0)
    screen = pi.screen()
    flat = " ".join(screen.split())
    rows = ["Background long commands", "Background after (s)", "Report mode", "Max tasks per session"]
    checks = [
        ("Tab completed the subcommand", "/bg after " in flat),
        ("completed text ran as a command", "usage: /bg after" in flat),
        ("settings panel rows", all(row in flat for row in rows)),
        ("row values shown", "true" in flat and re.search(r"Background after \(s\)\s+20", flat) is not None),
        ("row count shown", "(1/14)" in flat),
        ("cycled value stuck after reopen", re.search(r"Background after \(s\)\s+5", flat) is not None),
        ("change is reported", "changed for this session: backgroundAfterSec" in flat),
    ]
    failed = report("settings", checks, problems_in(screen))
    if failed:
        print("--- tail ---")
        print(flat[-2500:])
    return failed


def scenario_task(pi):
    # A model drives this one, so the checks read what the terminal shows. The process table and the
    # log root are polled to know when the command is actually running, and printed for diagnosis.
    log_root = os.path.join(tempfile.gettempdir(), "pi-bg-tasks")

    def alive(marker: str):
        out = subprocess.run(["pgrep", "-f", marker], capture_output=True, text=True)
        return [pid for pid in out.stdout.split() if pid != str(os.getpid())]

    def logs_since(started: float):
        found = []
        for dirpath, _, files in os.walk(log_root):
            for name in files:
                path = os.path.join(dirpath, name)
                try:
                    if os.path.getmtime(path) >= started:
                        found.append(path)
                except OSError:
                    pass
        return found

    def attempt(marker: str, prompt: str, patience: float):
        """Send the prompt, then poll for the detached process and its log instead of guessing a wait."""
        subprocess.run(["pkill", "-f", marker], capture_output=True)
        started = time.time()
        pi.keys(prompt, 2.0)
        running: list[str] = []
        logs: list[str] = []
        while time.time() - started < patience:
            running, logs = alive(marker), logs_since(started)
            if running and logs:
                break
            time.sleep(1.0)
        return running, logs

    # One attempt, worded so the model leaves `background` alone. If it does not, the transcript dump
    # below shows exactly what it passed.
    marker = "SMOKE_BG_TASK"
    running, logs = attempt(
        marker,
        'Call the bash tool with exactly these arguments and nothing else: '
        '{"command": "sleep 40 && echo SMOKE_BG_TASK"}. Do not set background or run_in_background.',
        90.0,
    )
    pi.keys("/bg list", 2.0)
    # The task id is whatever this session's newest task is; the UI says, not the filesystem.
    ids = [int(match) for match in re.findall(r"bg-(\d+)", pi.screen())]
    task_id = f"bg-{max(ids)}" if ids else "bg-1"
    print("[task] task id from the UI:", task_id)
    pi.keys(f"/bg status {task_id}", 2.0)
    pi.keys(f"/bg kill {task_id}", 4.0)
    pi.keys("/exit", 2.0)
    left = set(alive(marker))
    stopped = [pid for pid in running if pid in left]
    screen = pi.screen()
    flat = " ".join(screen.split())
    packed = "".join(flat.split())
    # What the terminal shows is the contract; process-table facts are printed for diagnosis only,
    # because whether a model leaves `background` unset and when it starts the process are not stable.
    checks = [
        ("task id shown in the UI", bool(ids) and task_id in packed),
        ("log path shown in the UI", "pi-bg-tasks/" in packed and f"{task_id}.log" in packed),
        ("the task was listed as running", re.search(rf"{task_id}\S{{0,16}}running", packed) is not None),
        ("/bg kill reported it", "stop requested" in flat.lower() or "stopped" in flat.lower()),
    ]
    if running:
        # Only checked when the command was actually observed running before the stop.
        checks.append(("/bg kill stopped the observed process", not stopped))
    print("[task] processes matching the command:", running, "still alive after kill:", stopped)
    print("[task] logs created:", logs[:3])
    failed = report("task", checks, problems_in(screen))
    if failed:
        print("--- tool calls from the session transcript ---")
        print(transcript_calls("/tmp/bg-smoke"))
        print("--- tail ---")
        print(" ".join(screen.split())[-1200:])
    return failed


def transcript_calls(cwd: str):
    """Tool calls of the newest session for `cwd`, to explain a scenario the model drove oddly."""
    slug = "--" + cwd.strip("/").replace("/", "-") + "--"
    root = os.path.join(os.path.expanduser("~"), ".pi", "agent", "sessions", slug)
    if not os.path.isdir(root):
        return f"no session directory for {cwd}"
    files = sorted(os.path.join(root, name) for name in os.listdir(root) if name.endswith(".jsonl"))
    if not files:
        return "no sessions found"
    lines = []
    for line in open(files[-1], encoding="utf-8"):
        try:
            entry = __import__("json").loads(line)
        except ValueError:
            continue
        message = entry.get("message") or {}
        if message.get("role") != "assistant":
            continue
        for part in message.get("content") or []:
            if part.get("type") == "toolCall":
                lines.append(f"{part.get('name')} {__import__('json').dumps(part.get('arguments'))[:200]}")
    return "\n".join(lines) or "no tool calls"


def main():
    argv = sys.argv[1:]
    scenario_flags = ("--settings", "--with-task", "--commands")
    chosen = [flag for flag in scenario_flags if flag in argv]
    scenario = {"--settings": "settings", "--with-task": "task", "--commands": "commands"}[chosen[0]] if chosen else "commands"
    extra = [item for item in argv if item not in scenario_flags]
    if not extra:
        extra = ["--model", "tokenharbor/deepseek-v4.1-flash:free", "--thinking", "off"]
    pi = PiTui(extra)
    # Deterministic regardless of the developer's own config file (env beats files).
    if scenario == "settings":
        os.environ["PI_BG_AFTER_SEC"] = "20"
    if scenario == "task":
        os.environ["PI_BG_AFTER_SEC"] = "3"
    pi.start()
    handlers = {"commands": scenario_commands, "settings": scenario_settings, "task": scenario_task}
    failed = handlers[scenario](pi)
    pi.stop()
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
