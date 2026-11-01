# pi-bg-tasks

A [Pi](https://pi.dev) extension that turns the built-in `bash` tool into a non-blocking one for
long-running commands. A command that is still running after a configured number of seconds is
detached: the tool call returns the output captured so far plus a task id, the process keeps running,
and the model learns about progress and results at a moment you choose — every turn, when its
response would settle, or never, separately for tasks that are still running and tasks that have
finished.

Everything else about `bash` is Pi's own implementation: output truncation, temp files, `PI_*`
variables, renderers, error text. This extension wraps Pi's shell backend rather than reimplementing
it (see `src/exec.ts`).

## Why

Pi's `bash` tool blocks for the whole command. A `npm run build` that takes six minutes occupies the
model for six minutes, then arrives in one huge tool result, and a `watch`-style command can hang the
session until you interrupt it. Long commands are usually not blocking work: while a build runs the
model could read files, write tests, or start the next command. Backgrounding is what those minutes
become useful for.

## Install

```bash
pi install ./pi-bg-tasks     # personal (~/.pi/agent/settings.json)
pi install -l ./pi-bg-tasks  # project (.pi/settings.json, after project trust)
```

## What it changes

| Behaviour | Default |
|---|---|
| A foreground `bash` call is detached after | 20s |
| Running tasks are reported to the model | at settle (end of the model's response) |
| Finished tasks are reported to the model | at settle, waking a follow-up turn |
| Concurrent background tasks per session | 8 |
| Lifetime cap per background task | none |
| Task logs | `<tmpdir>/pi-bg-tasks/<session-id>/bg-N.log`, deleted after 7 days |
| Kill background commands when the session ends | yes |
| TUI widget and notifications | on |

Commands that finish before the threshold behave exactly as before, including the empty result text.
Pi's own `run_in_background` parameter keeps working; this extension adds a second, automatic path.

The model can also ask for either direction explicitly:

```jsonc
// never move this one to the background, however long it takes
{ "command": "git commit -m 'x'", "background": "never" }

// background immediately, no waiting
{ "command": "npm run dev", "background": "now" }
```

`background: "now"` is honoured even past the task limit; automatic backgrounding is not.

### New tools the model can use

| Tool | Purpose |
|---|---|
| `bg_status` | list tasks (or one task) with status, runtime, log path, and a short output tail |
| `bg_output` | read the head or tail of a task's log |
| `bg_kill` | stop a task and its process tree |

They are read-only except `bg_kill`, and each result names the log file so a huge output can be read
with `read`/`grep` instead of through the tool.

## Configuration

Layers, lowest precedence first. A malformed value is reported in the UI and ignored — it never
breaks startup.

1. built-in defaults
2. `~/.pi/agent/bg-tasks.json` (override the path with `$PI_BG_CONFIG_FILE`)
3. `.pi/bg-tasks.json` (key by key over the user file)
4. environment variables
5. command-line flags

```jsonc
// ~/.pi/agent/bg-tasks.json
{
  "backgroundAfterSec": 45,
  "reportRunning": "turn",
  "reportComplete": "settle",
  "batchWindowMs": 2000,
  "maxTasks": 6,
  "maxTaskSec": 1800,
  "statusTailBytes": 600,
  "neverBackground": ["^git (commit|push)", "^ssh "]
}
```

| Key | Type | Meaning |
|---|---|---|
| `enabled` | bool | master switch; false leaves Pi's built-in bash untouched |
| `backgroundAfterSec` | number | seconds before detaching; `0` disables automatic backgrounding |
| `reportRunning` | `turn` \| `settle` \| `off` | when the model is told about tasks that are still running |
| `reportComplete` | `turn` \| `settle` \| `off` | when the model is told about tasks that have finished |
| `batchWindowMs` | number | ms spent gathering finished tasks into one report; `0` reports each as it lands |
| `maxTasks` | number | concurrent *running* tasks; finished ones do not hold a slot, and `background: "now"` is still honoured past it |
| `maxTaskSec` | number | hard lifetime cap per background task, `0` = no cap |
| `keepOnShutdown` | bool | leave background processes alive when the session ends |
| `keepForegroundLogs` | bool | keep logs of commands that finished in the foreground |
| `statusMaxTasks` | number | running rows per status block; finished tasks are always all listed |
| `statusTailBytes` | number | bytes of log tail per task in a status block, `0` = none |
| `neverBackground` | string[] | regex sources matched against the command; the last layer that sets it wins |
| `ui` | bool | TUI widget and notifications |

### What reaches the model

Two independent switches, because "tell me what is still running" and "tell me what finished" are
different questions. They have the same three modes.

`reportRunning` — awareness of **running** tasks:

| Mode | What happens |
|---|---|
| `turn` | a status block lands inside the current run, before the next model request — the same place a steering message lands |
| `settle` | a status block lands when the model's response would end — the position of a follow-up message |
| `off` | nothing proactive; the model and you pull status with the tools |

`reportComplete` — awareness of **finished** tasks:

| Mode | What happens |
|---|---|
| `turn` | a completion report lands at the end of every turn, inside the current run, before the next model request |
| `settle` | a completion report lands when the run would settle: it goes into Pi's follow-up queue, so it reaches the model once its turn has ended and settled, or starts a turn of its own when the model is already idle. This is the wake-up path. |
| `off` | finished results stay quiet; they only appear when the model asks with `bg_status` or `bg_output` |

The default pair (`settle` + `settle`) changes what the model does next without interrupting it.
`reportRunning: "off"` plus `reportComplete: "settle"` is the minimal useful setting: the model hears
about nothing until a command actually finishes. In one-shot modes (`-p`, `--mode json`) there is no
later turn to wake: `turn` still injects into that run, while the settle path sends notices to stderr
so stdout stays machine-readable.

**Every path reports the whole set, not one task at a time.** A report always covers everything that
finished since the previous one: three results arrive as one message naming all three, and a status
block lists every finished task (only *running* rows are trimmed, by `statusMaxTasks`). For
`reportComplete: "settle"`, `batchWindowMs` is how long a finished task waits so near-simultaneous
finishes — a build fan-out, several test commands — share one message; the window opens at the first
finish and later arrivals join it, so the wait stays bounded. `0` restores a report per task as it
lands.

### Old config keys

The previous keys still work, with a warning, and map onto the clearer pair:

- `report` describes running-task reporting, so it becomes `reportRunning`. The old `complete` mode
  becomes `reportRunning: "settle"` plus `reportComplete: "settle"`.
- `wakeOnComplete: true` becomes `reportComplete: "settle"`; `false` becomes `reportComplete: "off"`.
- The old boolean `reportRunning` becomes the `reportRunning` mode (`false` → `"off"`).

### Environment and flags

```bash
PI_BG_AFTER_SEC=45 PI_BG_REPORT_RUNNING=turn PI_BG_REPORT_COMPLETE=settle PI_BG_BATCH_MS=0 pi
pi --bg-after 45 --bg-report-running turn --bg-report-complete settle --bg-batch-ms 0 --bg-off
```

`PI_BG_DISABLE`, `PI_BG_AFTER_SEC`, `PI_BG_REPORT_RUNNING`, `PI_BG_REPORT_COMPLETE`, `PI_BG_BATCH_MS`,
`PI_BG_MAX_TASKS`, `PI_BG_TASK_TIMEOUT_SEC`, `PI_BG_STATUS_TAIL_BYTES`, `PI_BG_KEEP_ON_SHUTDOWN`,
`PI_BG_UI`, `PI_BG_NEVER` (comma-separated regex sources), `PI_BG_CONFIG_FILE`.
Old aliases `PI_BG_REPORT` and `PI_BG_WAKE` are still accepted.

Flags: `--bg-off`, `--bg-after <seconds>`, `--bg-report-running <mode>`, `--bg-report-complete <mode>`,
`--bg-batch-ms <ms>`. Old aliases `--bg-report`, `--bg-wake`, `--bg-no-wake` still work.

### In-session control

`/bg` with no arguments lists tasks. Tab completes subcommands and their arguments — task ids, sensible
thresholds, report modes — each with a short description.

```
/bg list                 tasks of this session
/bg <id>                 one-line summary
/bg status <id>          status plus log tail
/bg kill <id>            stop a task
/bg clear                drop finished tasks from the list (logs are kept)
/bg on | off             automatic backgrounding for this session
/bg after <sec>          threshold for this session (0 disables)
/bg report-running <mode>  running-task awareness for this session
/bg report-complete <mode> finished-task awareness for this session
/bg config               settings panel: arrows move, enter or space changes a value, esc closes
```

The old `/bg report` and `/bg wake on | off` commands are still accepted as aliases.

`/bg config` is built from the same list component Pi's own `/settings` uses, so it behaves like a
settings screen rather than a printed block: each row shows the current value, booleans and enums cycle,
native presets are offered for numbers, and there is a read-only row pointing at the log directory.
Changes apply to the running session; write them to the config file to keep them. In print and JSON
modes the same rows are printed as text.

In the TUI a widget above the editor lists running tasks and the status line shows `bg: N running`.
Backgrounding and completion also raise notifications, so you can watch without asking.

## How it works

```
index.ts          wiring only: flags, tools, events, /bg, widget
  src/config.ts   layered config, validated with human-readable warnings (no Pi imports)
  src/policy.ts   pure per-call decision: never / now / auto, and why
  src/exec.ts     the detaching gate around Pi's BashOperations
  src/registry.ts tasks + one log file per task, per session
  src/format.ts   pure text builders for notices, status blocks, widget
  src/reporter.ts what to tell the model, when, and never twice
  src/config-ui.ts  the settings rows as plain data: order, choices, what a choice does
  src/settings-panel.ts  draws those rows with Pi's settings-list component
  src/completions.ts   /bg argument completion as plain data
  src/tools.ts    bg_status / bg_output / bg_kill
  src/bash-tool.ts the bash tool: Pi's definition, our operations and result rewrite
```

The gate is the interesting part. Before the threshold the call is passed straight to Pi's shell
backend. At the threshold `exec()` resolves early with the output buffered so far while the child
process keeps writing to the task log; the tool result is rewritten into the background notice.
After that the process is no longer owned by the tool call: nothing re-attaches it, and `bg_output`
reads the log.

Status delivery is deliberately boring: task records carry a `reportedAt` marker, so a result that was
already shown — in a turn block, a settle block, or a wake notice — is not shown again, and a run
cannot be looped by its own report.

## Known limits

- Task state is per session and in memory. Log files survive a restart, the task list does not.
- A detached command's exit code reaches the model only through our notice and tools, not as the
  original tool result.
- `bg_kill` sends SIGTERM to the process group; a command that traps and ignores it will not stop.
- One-shot modes (`-p`, `--mode json`) cannot be woken by a finished task (see
  [What reaches the model](#what-reaches-the-model)).
- Two commands started in the same turn are backgrounded independently; there is no cross-command
  dependency or job-graph.

## Development

```bash
npm run dev:link    # symlinks Pi's installed types for editor/tsc use (dev only)
npm test            # node --experimental-strip-types --test test/*.test.ts
npm run typecheck   # tsc --noEmit
```

The unit tests use fake timers and a fake shell backend, so timing behaviour is tested without
waiting: `test/exec.test.ts` covers the gate, `test/reporter.test.ts` covers who is told what and
when, `test/policy.test.ts` the decision table, `test/registry.test.ts` log and tail handling.

End-to-end smoke checks drive Pi's real UI in a pty (they need a working Pi install; only
`--with-task` needs a model):

```bash
pi -e . --print -p "run sleep 30 && echo hi, then read the task"   # headless path
python3 scripts/tui-smoke.py --settings    # settings panel, Tab completion
python3 scripts/tui-smoke.py --commands    # command and error paths, no model calls
python3 scripts/tui-smoke.py --with-task   # a real command moves to the background
```

The first two TUI scenarios are deterministic. `--with-task` is driven by a model, so it reads what
the model was actually told from the session transcript (the tool result carrying a task id and log
path, the `bg_*` tools used afterwards) and confirms `/bg kill` stopped the process, printing the
tool calls for diagnosis if anything is off.

## Prior art

The idea is established in the Pi ecosystem: UniPi's watchdog, `@agimon-ai/doompi-runner`, and
`pi-background-tasks`. This implementation takes the "wrap the built-in tool's operations" approach,
adds configurable status delivery, and keeps the decision, format, and reporting logic pure and unit
tested.

## Generative AI disclosure

This Pi extension was created by locally hosted Qwen3.8-Flash-Next.

## License

MIT
