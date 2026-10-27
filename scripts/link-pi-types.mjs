#!/usr/bin/env node
// Link Pi's own installed type packages into this checkout for `npm run typecheck` and for tests that
// import pi types. Pi provides these packages to extensions at runtime, so they are peer dependencies
// here and are never bundled.
import { mkdirSync, symlinkSync, existsSync, readdirSync, rmSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { execSync } from "node:child_process";

function piNodeModules() {
	const fromBin = execSync("readlink -f $(command -v pi)", { encoding: "utf8" }).trim();
	const candidate = join(fromBin, "..", "..", "..", "node_modules");
	if (existsSync(join(candidate, "@earendil-works", "pi-coding-agent"))) return candidate;
	const release = join(homedir(), ".pi", "agent", "install", "releases");
	const versions = readdirSync(release).sort().reverse();
	for (const version of versions) {
		const dir = join(release, version, "node_modules");
		if (existsSync(join(dir, "@earendil-works", "pi-coding-agent"))) return dir;
	}
	throw new Error("Could not find an installed Pi release with node_modules.");
}

const source = piNodeModules();
const target = join(process.cwd(), "node_modules");
const wanted = [
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-ai",
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-tui",
	"typebox",
	"@types/node",
];
mkdirSync(target, { recursive: true });
for (const name of wanted) {
	const from = join(source, name);
	const to = join(target, name);
	if (!existsSync(from)) {
		console.log(`skip ${name}: not present in ${source}`);
		continue;
	}
	mkdirSync(join(target, name.split("/").slice(0, -1).join("/")), { recursive: true });
	if (existsSync(to) || safeLstat(to)) {
		rmSync(to, { recursive: true, force: true });
	}
	symlinkSync(from, to, "dir");
	console.log(`linked ${name} -> ${from}`);
}

function safeLstat(path) {
	try {
		return lstatSync(path);
	} catch {
		return undefined;
	}
}
