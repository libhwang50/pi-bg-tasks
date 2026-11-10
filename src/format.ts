/**
 * Text building for model-facing status blocks, tool results, and the terminal widget.
 * Pure: takes plain data in, returns strings.
 */

import { isTerminal, stripAnsi, type BgTask, type TaskRegistry, type TaskStatus } from "./registry.ts";
import type { BgConfig, ReportMode } from "./config.ts";

export function formatDuration(seconds: number): string {
	const total = Math.max(0, Math.round(seconds));
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	const rest = total % 60;
	if (minutes < 60) return `${minutes}m${String(rest).padStart(2, "0")}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
}

export function elapsedSeconds(task: BgTask, now: number): number {
	const end = task.finishedAt ?? now;
	return (end - task.startedAt) / 1000;
}

export function oneLine(text: string, maxChars = 200): string {
	const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : 200;
	const lines = stripAnsi(text)
		.split("\n")
		.map((line) => line.trimEnd())
		.filter((line) => line.trim().length > 0);
	const line = (lines[lines.length - 1] ?? "").trim();
	if (line.length <= limit) return line;
	return `${line.slice(0, limit - 1)}…`;
}

export function commandLabel(command: string, maxChars = 90): string {
	const flat = stripAnsi(command)
		.replace(/\s+/g, " ")
		.trim();
	const single = flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
	return single.length > 0 ? single : "(empty command)";
}

const STATUS_WORDS: Record<TaskStatus, string> = {
	running: "running",
	completed: "completed",
	failed: "failed",
	timeout: "timed out",
	killed: "stopped",
	aborted: "aborted",
	error: "error",
};

export function statusWord(status: TaskStatus): string {
	return STATUS_WORDS[status];
}

/** Compact single-task summary, used in tool results and the widget. */
export function taskLine(task: BgTask, now: number): string {
	const duration = formatDuration(elapsedSeconds(task, now));
	const exit = task.exitCode === null ? "" : ` exit=${task.exitCode}`;
	const head = `${task.id} ${statusWord(task.status)}${exit} ${duration} :: ${commandLabel(task.command)}`;
	return task.note ? `${head} (${task.note})` : head;
}

export interface StatusBlockOptions {
	/** Detached tasks only, newest first. */
	tasks: readonly BgTask[];
	config: BgConfig;
	registry: TaskRegistry;
	now: number;
}

/** Model-facing status block. Finished tasks are all listed; running rows are the ones kept short. */
export function statusBlock(options: StatusBlockOptions): string {
	const { config, registry, now } = options;
	const lines: string[] = [];
	const running = options.tasks.filter((task) => !isTerminal(task.status));
	const finished = options.tasks.filter((task) => isTerminal(task.status));
	const summary: string[] = [];
	if (running.length > 0) summary.push(`${running.length} running`);
	if (finished.length > 0) summary.push(`${finished.length} finished`);
	lines.push(
		`[pi-bg-tasks] Background shell tasks${summary.length > 0 ? `: ${summary.join(", ")}` : ""}. ` +
			`This is a system note about commands still owned by this session.`,
	);
	// Finished ones are the batch the model has to act on, so none of them are omitted.
	for (const task of finished) {
		lines.push(taskLine(task, now));
		lines.push(`  log: ${task.outputPath}`);
	}
	const maxRows = Math.max(1, config.statusMaxTasks);
	for (const task of running.slice(0, maxRows)) {
		lines.push(taskLine(task, now));
		if (config.statusTailBytes > 0) {
			const tail = oneLine(registry.readTail(task, config.statusTailBytes).text, 200);
			if (tail.length > 0) lines.push(`  last output: ${tail}`);
		}
		lines.push(`  log: ${task.outputPath}`);
	}
	if (running.length > maxRows) {
		lines.push(`(${running.length - maxRows} running tasks omitted; use bg_status to list them.)`);
	}
	lines.push("Use bg_output to read a log and bg_kill to stop a task. " + finishGuidance(config.reportComplete));
	return lines.join("\n");
}

/**
 * What to tell the model about results it will or will not hear on its own. Kept in one place because
 * the tool result, the status block, and the tool description must say the same thing: a model that
 * believes it has to poll will spin on a task that was going to announce itself.
 */
export function finishGuidance(reportComplete: ReportMode): string {
	if (reportComplete === "off") {
		return "Nothing announces a backgrounded command when it ends: check it with bg_status or bg_output.";
	}
	if (reportComplete === "turn") {
		return (
			"You are told when a backgrounded command finishes, at the end of the current turn or as soon as it " +
			"ends if you have already stopped. Do not poll it, wait for it, or run it again."
		);
	}
	return (
		"You are told when a backgrounded command finishes, even if you end this turn first. " +
		"Do not poll it, wait for it, or run it again."
	);
}

/** Notice appended to a tool result when the command was moved to the background. */
export function backgroundNotice(task: BgTask, now: number, reportComplete: ReportMode = "settle"): string {
	const waited = ((task.detachedAt ?? now) - task.startedAt) / 1000;
	// Only the explicit-request path skipped waiting, so it must not claim the command ran a while.
	const head =
		task.source === "model"
			? `[command started in background as asked, task id ${task.id}]`
			: `[command still running after ${formatDuration(waited)} — moved to background, task id ${task.id}]`;
	return [
		head,
		`command: ${commandLabel(task.command)}`,
		`log file: ${task.outputPath}`,
		"The command keeps running without blocking, and this call is not tied to it.",
		finishGuidance(reportComplete) + ` Task id for all three tools: "${task.id}".`,
	].join("\n");
}

/** Notice for one task that reached a terminal state. */
export function completionNotice(task: BgTask, now: number): string {
	const lines = [
		`[pi-bg-tasks] Background task ${task.id} ${statusWord(task.status)}${task.exitCode === null ? "" : ` (exit ${task.exitCode})`} after ${formatDuration(elapsedSeconds(task, now))}.`,
		`command: ${commandLabel(task.command)}`,
	];
	if (task.note) lines.push(`note: ${task.note}`);
	lines.push(`log file: ${task.outputPath} — read it with bg_output {"task_id": "${task.id}"}, then continue.`);
	lines.push("Do not re-run the command unless its result was wrong.");
	return lines.join("\n");
}

/**
 * One report for every task that reached a terminal state since the previous report. A single result
 * keeps its own notice; several results are gathered into one block, because the model acts on the
 * set, not on one command at a time.
 */
export function completionReport(tasks: readonly BgTask[], now: number): string {
	if (tasks.length === 0) return "";
	const [only] = tasks;
	if (tasks.length === 1 && only) return completionNotice(only, now);
	const lines = [
		`[pi-bg-tasks] ${tasks.length} background tasks finished since the last report. This note covers all of them:`,
	];
	for (const task of tasks) {
		lines.push(taskLine(task, now));
		lines.push(`  log: ${task.outputPath}`);
	}
	lines.push(
		'Read one with bg_output {"task_id": "..."}, passing any id above, then continue. ' +
			"Do not re-run a command unless its result was wrong.",
	);
	return lines.join("\n");
}

export function toolTaskSummary(task: BgTask, now: number): string {
	const parts = [
		`id: ${task.id}`,
		`status: ${task.status}`,
		`exit_code: ${task.exitCode === null ? "n/a" : task.exitCode}`,
		`runtime: ${formatDuration(elapsedSeconds(task, now))}`,
		`cwd: ${task.cwd}`,
		`log: ${task.outputPath}`,
		`command: ${commandLabel(task.command)}`,
	];
	if (task.note) parts.push(`note: ${task.note}`);
	return parts.join("\n");
}

/** Terminal widget lines, or an empty array to hide the widget. */
export function widgetLines(tasks: readonly BgTask[], now: number, maxTasks = 3): string[] {
	const running = tasks.filter((task) => !isTerminal(task.status));
	const finished = tasks.filter((task) => isTerminal(task.status));
	if (running.length === 0 && finished.length === 0) return [];
	const lines: string[] = [`background tasks: ${running.length} running, ${finished.length} finished`];
	for (const task of running.slice(0, maxTasks)) {
		lines.push(`  ${task.id} ${formatDuration(elapsedSeconds(task, now))} ${commandLabel(task.command, 60)}`);
	}
	for (const task of finished.slice(0, Math.max(0, maxTasks - running.length))) {
		lines.push(`  ${task.id} ${statusWord(task.status)} ${commandLabel(task.command, 60)} — log: ${task.outputPath}`);
	}
	return lines;
}
