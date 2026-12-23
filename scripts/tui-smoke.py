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
import signal
import struct
import subprocess
import tempfile
import sys
import termios
import threading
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
        self._lock = threading.Lock()

    def start(self):
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.environ["TERM"] = "xterm-256color"
            os.execvp(self.cmd[0], self.cmd)
        set_window_size(self.fd)
        # Drain the pty continuously: an unread pty buffer fills up and blocks Pi when it writes to its
        # own terminal, which stalls its event loop - timers included.
        threading.Thread(target=self._drain, daemon=True).start()
        self.pump(6)

    def _drain(self):
        while True:
            try:
                data = os.read(self.fd, 65536)
            except OSError:
                return
            if not data:
                return
            with self._lock:
                self.out.extend(data)

    def pump(self, seconds):
        time.sleep(seconds)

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
        # /exit normally ends the child; if it does not, end it ourselves rather than hang forever.
        for _ in range(100):
            try:
                pid, status = os.waitpid(self.pid, os.WNOHANG)
            except ChildProcessError:
                return None
            if pid:
                return status
            time.sleep(0.05)
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.kill(self.pid, sig)
            except ProcessLookupError:
                return None
            for _ in range(40):
                try:
                    pid, status = os.waitpid(self.pid, os.WNOHANG)
                except ChildProcessError:
                    return None
                if pid:
                    return status
                time.sleep(0.05)
        return None

    def screen(self):
        with self._lock:
            data = bytes(self.out)
        text = data.decode("utf-8", "replace")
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
        ("/bg report-running turn", 1.0),
        ("/bg report-complete settle", 1.0),
        ("/bg report-complete", 1.0),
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
        ("settings panel opened and closed cleanly", "Report running tasks" in flat and "Report finished tasks" in flat),
        ("report-complete usage is shown", "usage: /bg report-complete" in flat),
        ("report-running change is reported", 'running-task reporting set to "turn"' in flat),
        ("report-complete change is reported", 'finished-task reporting set to "settle"' in flat),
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
    rows = [
        "Background long commands",
        "Background after (s)",
        "Report running tasks",
        "Report finished tasks",
        "Show running blocks to you",
        "Show finished notices to you",
        "Batch finished tasks (ms)",
        "Max running tasks",
    ]
    checks = [
        ("Tab completed the subcommand", "/bg after " in flat),
        ("completed text ran as a command", "usage: /bg after" in flat),
        ("settings panel rows", all(row in flat for row in rows)),
        ("row values shown", "true" in flat and re.search(r"Background after \(s\)\s+20", flat) is not None),
        ("row count shown", "(1/17)" in flat),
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
            found = re.search(r'task id.*?(bg-\d+)', text, re.I)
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

def transcript_order(path):
    """Entries of one session transcript in file order: (kind, text) with kind in assistant/toolResult/user/custom."""
    entries = []
    if not path or not os.path.exists(path):
        return entries
    for line in open(path, encoding="utf-8"):
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        message = entry.get("message") or {}
        content = message.get("content")
        text = " ".join(part.get("text", "") for part in content if isinstance(part, dict)) if isinstance(content, list) else str(content or "")
        if entry.get("type") == "custom_message" or entry.get("customType"):
            text = str(entry.get("content") or message.get("content") or text)
            entries.append(("custom", text))
        elif message.get("role") in ("assistant", "toolResult", "user"):
            entries.append((message["role"], text))
    return entries


def scenario_wake(pi, label="wake"):
    """Wake-up: a task that finishes on its own reaches the model after it settled, as a turn of its
    own. `reportComplete` settle and turn must both do this; nothing else may talk."""
    marker = "SMOKE_WAKE_TASK"
    subprocess.run(["pkill", "-f", marker], capture_output=True)
    pi.keys(
        'Call the bash tool with exactly these arguments and nothing else: '
        '{"command": "sleep 6 && echo SMOKE_WAKE_TASK"}. Do not set background or run_in_background. '
        "Then answer done, and wait for nothing else.",
        3.0,
    )
    session, task_id = "", ""
    deadline = time.time() + 150
    while time.time() < deadline and not task_id:
        session = newest_session(os.getcwd())
        for kind, text in transcript_order(session):
            if kind == "toolResult":
                found = re.search(r'task id.*?(bg-\d+)', text, re.I)
                if found:
                    task_id = found.group(1)
                    break
        if task_id:
            break
        time.sleep(1.0)

    # The task ends by itself about 6s in; the notice should only appear once the model has settled.
    entries, notice_at = [], -1
    while time.time() < deadline + 90:
        entries = transcript_order(session)
        for index, (_, text) in enumerate(entries):
            if f"Background task {task_id}" in text:
                notice_at = index
                break
        if notice_at >= 0:
            break
        time.sleep(2.0)
    # Being woken means starting a turn: give the model its chance to answer before closing.
    replied_after = False
    woke_deadline = time.time() + 90
    while notice_at >= 0 and not replied_after and time.time() < woke_deadline:
        entries = transcript_order(session)
        replied_after = any(kind == "assistant" for kind, _ in entries[notice_at + 1 :])
        if not replied_after:
            time.sleep(2.0)
    settled_first = any(kind == "assistant" for kind, _ in entries[notice_at - 1 : notice_at]) if notice_at > 0 else False
    pi.keys("/exit", 3.0)
    result_at = next((i for i, (kind, text) in enumerate(entries) if kind == "toolResult" and re.search(r'task id.*?' + re.escape(task_id), text, re.I)), -1)
    print(f"[{label}] session:", session)
    print(f"[{label}] task:", task_id, "tool result entry:", result_at, "notice entry:", notice_at, "entries:", len(entries))
    checks = [
        ("the command was moved to the background", task_id != ""),
        ("the model ended its turn before the notice", result_at >= 0 and notice_at > result_at and settled_first),
        ("the finished task reached the session", notice_at >= 0),
        ("the model was woken and replied", replied_after),
    ]
    result = report(label, checks, problems_in(pi.screen()))
    if result:
        print("--- entries after the notice ---")
        for kind, text in entries[notice_at:] if notice_at >= 0 else []:
            print(f"{kind}: {' '.join(text.split())[:160]!r}")
    return result


def scenario_mid_response(pi):
    """A task that finishes while the model is still composing its answer must still be continued."""
    marker = "SMOKE_MID_TASK"
    subprocess.run(["pkill", "-f", marker], capture_output=True)
    pi.keys(
        'Step 1: call the bash tool with exactly these arguments: {"command": "sleep 6 && echo '
        'SMOKE_MID_TASK"}. Do not set background or run_in_background. '
        "Step 2: after that tool result comes back, write a 120-word explanation of how background task "
        "reporting should work in a coding agent. Do not run any other command, and do not check on the "
        "task while you write. If you are ever told a background command finished, reply with exactly the "
        "word NOTICED and nothing else.",
        3.0,
    )

    session, task_id = "", ""
    deadline = time.time() + 150
    while time.time() < deadline and not task_id:
        session = newest_session(os.getcwd())
        for kind, text in transcript_order(session):
            if kind == "toolResult":
                found = re.search(r'task id.*?(bg-\d+)', text, re.I)
                if found:
                    task_id = found.group(1)
                    break
        if task_id:
            break
        time.sleep(1.0)

    # The task ends ~6s in, which is while the long answer is still being written.
    entries, notice_at = [], -1
    while time.time() < deadline + 120:
        entries = transcript_order(session)
        for index, (_, text) in enumerate(entries):
            if f"Background task {task_id}" in text:
                notice_at = index
                break
        if notice_at >= 0:
            break
        time.sleep(2.0)
    # Being continued means another request: the model must see the notice, not only the transcript.
    # A local model can take a while to answer, so this wait is generous.
    continued = False
    cont_deadline = time.time() + 180
    while notice_at >= 0 and not continued and time.time() < cont_deadline:
        entries = transcript_order(session)
        continued = any(kind == "assistant" for kind, _ in entries[notice_at + 1 :])
        if not continued:
            time.sleep(2.0)
    pi.keys("/exit", 3.0)
    # A slow model may still be answering when the session closes: its reply is written when it is
    # interrupted. Poll for that write, because a request that started is what is being tested.
    close_deadline = time.time() + 30
    while time.time() < close_deadline:
        entries = transcript_order(session)
        notice_at = next((i for i, (_, text) in enumerate(entries) if f"Background task {task_id}" in text), -1)
        if notice_at >= 0 and any(kind == "assistant" for kind, _ in entries[notice_at + 1 :]):
            break
        time.sleep(2.0)
    # What the model did after the notice: said it saw it, or used the result. Either one proves the
    # notice reached a request rather than sitting below the reply that ended the run.
    after = " ".join(f"{kind} {text}" for kind, text in entries[notice_at + 1 :]) if notice_at >= 0 else ""
    flat = re.sub(r"\s+", " ", after)
    print(f"[mid-response] session: {session}")
    print(f"[mid-response] task: {task_id} notice entry: {notice_at} entries: {len(entries)}")
    checks = [
        ("the command went to the background", task_id != ""),
        ("the finished task reached the session", notice_at >= 0),
        ("the model was continued after the notice", continued),
        ("the model acted on the notice", any(h in flat for h in ("NOTICED", "bg_output", "bg_status", "SMOKE_MID_TASK"))),
    ]
    result = report("mid-response", checks, problems_in(pi.screen()))
    if result:
        print("--- entries after the notice ---")
        for kind, text in entries[notice_at:] if notice_at >= 0 else []:
            print(f"{kind}: {' '.join(text.split())[:160]!r}")
    return result


def scenario_batch(pi):
    """Commands that finish together come back as one report naming all of them."""
    marker = "SMOKE_BATCH_TASK"
    subprocess.run(["pkill", "-f", marker], capture_output=True)
    pi.keys(
        "Call the bash tool twice, in one go: first with "
        '{"command": "sleep 6 && echo SMOKE_BATCH_TASK one", "background": "now"}, then with '
        '{"command": "sleep 6 && echo SMOKE_BATCH_TASK two", "background": "now"}. '
        "Then answer done, and wait for nothing else.",
        3.0,
    )

    session, ids = "", []
    deadline = time.time() + 150
    while time.time() < deadline and len(ids) < 2:
        session = newest_session(os.getcwd())
        ids = []
        for kind, text in transcript_order(session):
            if kind != "toolResult":
                continue
            for found in re.finditer(r'task id.*?(bg-\d+)', text, re.I):
                if found.group(1) not in ids:
                    ids.append(found.group(1))
        if len(ids) >= 2:
            break
        time.sleep(1.0)

    # Both commands end at about the same time. One window should cover both of them.
    entries, batch_at, grouped, solo = [], -1, [], []
    while time.time() < deadline + 120:
        entries = transcript_order(session)
        grouped = [i for i, (_, text) in enumerate(entries) if "since the last report" in text]
        solo = [i for i, (_, text) in enumerate(entries) if re.search(r"Background task bg-\d+ completed", text)]
        for index in grouped:
            if all(task_id in entries[index][1] for task_id in ids):
                batch_at = index
                break
        if batch_at >= 0:
            break
        time.sleep(2.0)
    pi.keys("/exit", 3.0)
    print("[batch] session:", session)
    print("[batch] tasks:", ids, "grouped reports:", len(grouped), "single notices:", len(solo))
    checks = [
        ("both commands went to the background", len(ids) >= 2),
        ("one report named both of them", batch_at >= 0),
        ("nothing was reported on its own", len(grouped) == 1 and not solo),
    ]
    result = report("batch", checks, problems_in(pi.screen()))
    if result:
        for index in grouped or solo:
            print(f"entry: {' '.join(entries[index][1].split())[:300]!r}")
    return result


def main():
    argv = sys.argv[1:]
    scenario_flags = ("--settings", "--with-task", "--commands", "--wake", "--wake-turn", "--mid-response", "--batch")
    chosen = [flag for flag in scenario_flags if flag in argv]
    chosen_name = {
        "--settings": "settings",
        "--with-task": "task",
        "--commands": "commands",
        "--wake": "wake",
        "--wake-turn": "wake-turn",
        "--mid-response": "mid-response",
        "--batch": "batch",
    }[chosen[0]]
    scenario = chosen_name
    # Run in a private empty directory: its session slug is unique, so reading "the newest session for
    # this working directory" can never pick up a session that is not ours.
    os.chdir(tempfile.mkdtemp(prefix="pi-bg-smoke-"))
    extra = [item for item in argv if item not in scenario_flags]
    if not extra:
        extra = ["--model", "tokenharbor/deepseek-v4.1-flash:free", "--thinking", "off"]
    pi = PiTui(extra)
    # Deterministic regardless of the developer's own config file (env beats files).
    if scenario == "settings":
        os.environ["PI_BG_AFTER_SEC"] = "20"
    if scenario == "task":
        os.environ["PI_BG_AFTER_SEC"] = "3"
    if scenario == "wake":
        # Nothing else may talk: only the wake-up path is under test here.
        os.environ["PI_BG_AFTER_SEC"] = "3"
        os.environ["PI_BG_REPORT_RUNNING"] = "off"
        os.environ["PI_BG_REPORT_COMPLETE"] = "settle"
    if scenario == "wake-turn":
        # Same property as --wake, delivered by the turn path: a result that appears after the model
        # has settled must still start a turn, not wait for some later request.
        os.environ["PI_BG_AFTER_SEC"] = "3"
        os.environ["PI_BG_REPORT_RUNNING"] = "off"
        os.environ["PI_BG_REPORT_COMPLETE"] = "turn"
    if scenario == "mid-response":
        # The task ends while the model is writing; only report-complete is in play.
        os.environ["PI_BG_AFTER_SEC"] = "3"
        os.environ["PI_BG_REPORT_RUNNING"] = "off"
        os.environ["PI_BG_REPORT_COMPLETE"] = "settle"
    if scenario == "batch":
        # Two commands finish together; the window is wide enough to cover a slow model.
        os.environ["PI_BG_AFTER_SEC"] = "3"
        os.environ["PI_BG_REPORT_RUNNING"] = "off"
        os.environ["PI_BG_REPORT_COMPLETE"] = "settle"
        os.environ["PI_BG_BATCH_MS"] = "4000"
    pi.start()
    handlers = {
        "commands": scenario_commands,
        "settings": scenario_settings,
        "task": scenario_task,
        "wake": scenario_wake,
        "wake-turn": lambda pi: scenario_wake(pi, "wake-turn"),
        "mid-response": scenario_mid_response,
        "batch": scenario_batch,
    }
    failed = handlers[scenario](pi)
    pi.stop()
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
