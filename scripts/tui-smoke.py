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
import json
import os
import pty
import re
import select
import struct
import subprocess
import sys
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
    """What the model was told, read from the session transcript rather than from the terminal."""
    marker = "SMOKE_BG_TASK"
    subprocess.run(["pkill", "-f", marker], capture_output=True)

    def alive():
        out = subprocess.run(["pgrep", "-f", marker], capture_output=True, text=True)
        return [pid for pid in out.stdout.split() if pid != str(os.getpid())]

    pi.keys(
        'Call the bash tool with exactly these arguments and nothing else: '
        '{"command": "sleep 40 && echo SMOKE_BG_TASK"}. Do not set background or run_in_background.',
        3.0,
    )
    session, task_id, bash_args, notice = "", {}, {}, ""
    deadline = time.time() + 150
    while time.time() < deadline:
        session = newest_session(os.getcwd())
        calls, results, _ = transcript_facts(session)
        for name, args in calls:
            if name == "bash" and marker in str(args.get("command", "")):
                bash_args = args
        for text in results:
            found = re.search(r"task id (bg-\d+)", text)
            if found and "log file" in text:
                task_id, notice = found.group(1), text
                break
        if task_id:
            break
        time.sleep(1.0)
    observed = alive()
    target = task_id or "bg-1"
    pi.keys("/bg list", 2.0)
    pi.keys("/bg status " + target, 2.0)
    pi.keys("/bg kill " + target, 5.0)
    left = alive()
    pi.keys("/exit", 3.0)

    calls, results, custom = transcript_facts(session)
    used_bg_tools = [name for name, _ in calls if str(name).startswith("bg_")]
    raw = pi.screen()
    print("[task] session:", session)
    print("[task] task id from the tool result:", task_id)
    print("[task] bash arguments as the model sent them:", json.dumps(bash_args))
    print("[task] tool calls:", [name for name, _ in calls])
    print("[task] processes seen while running:", observed, "still alive after /bg kill:", left)
    print("[task] status blocks in the transcript:", custom)
    checks = [
        ("the model left background alone", "background" not in bash_args),
        ("the tool result carried a task id", task_id != ""),
        ("and named the log file", "log file" in notice and "pi-bg-tasks/" in notice),
        ("the model acted on it with a bg_* tool", bool(used_bg_tools)),
        ("/bg kill stopped the command", bool(observed) and not left),
    ]
    failed = report("task", checks, problems_in(raw))
    if failed:
        print("--- transcript tool calls ---")
        for name, args in calls:
            print(name, json.dumps(args)[:200])
        print("--- screen tail ---")
        print(" ".join(raw.split())[-800:])
    return failed


def newest_session(cwd):
    """The newest Pi session transcript for that working directory: what the model actually saw."""
    slug = "--" + cwd.strip("/").replace("/", "-") + "--"
    root = os.path.join(os.path.expanduser("~"), ".pi", "agent", "sessions", slug)
    if not os.path.isdir(root):
        return ""
    files = [os.path.join(root, name) for name in os.listdir(root) if name.endswith(".jsonl")]
    return max(files, key=os.path.getmtime) if files else ""


def transcript_facts(path):
    """Tool calls, tool results and status blocks recorded in one session transcript."""
    calls, results, custom = [], [], []
    if not path or not os.path.exists(path):
        return calls, results, custom
    for line in open(path, encoding="utf-8"):
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        message = entry.get("message") or {}
        if entry.get("type") == "custom_message" or entry.get("customType"):
            custom.append(str(entry.get("customType") or message.get("customType")))
        if message.get("role") == "assistant":
            for part in message.get("content") or []:
                if part.get("type") == "toolCall":
                    calls.append((part.get("name"), part.get("arguments") or {}))
        elif message.get("role") == "toolResult":
            content = message.get("content")
            results.append(
                " ".join(part.get("text", "") for part in content) if isinstance(content, list) else str(content)
            )
    return calls, results, custom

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
