#!/usr/bin/env node
// Copies home/ into a home directory, filling in machine-specific placeholders.
//   node install.mjs [--target DIR] [--dry-run] [--force] [--deps] [--config-repo]
// Existing files that differ are kept unless --force, which backs them up first.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const SUPERPOWERS = "522986dabe61efd8bee711a6ffe30df679cf6195";
const args = process.argv.slice(2);
let target = os.homedir();
const flags = new Set();
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--target") {
		if (!args[i + 1] || args[i + 1].startsWith("--")) fail("--target needs a directory");
		target = path.resolve(args[++i]);
	} else if (["--dry-run", "--force", "--deps", "--config-repo"].includes(args[i])) flags.add(args[i]);
	else fail(`unknown option: ${args[i]}`);
}
function fail(message) {
	console.error(`install: ${message}`);
	process.exit(2);
}
function output(cmd, argv, fallback) {
	try {
		return execFileSync(cmd, argv, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || fallback;
	} catch {
		return fallback;
	}
}
function run(cmd, argv, cwd) {
	console.log(`$ ${cmd} ${argv.join(" ")}`);
	execFileSync(cmd, argv, { cwd, stdio: "inherit" });
}

const source = path.join(path.dirname(new URL(import.meta.url).pathname), "home");
const searx = path.join(target, ".pi/services/searxng/settings.yml");
const oldSecret = fs.existsSync(searx) && fs.readFileSync(searx, "utf8").match(/secret_key:\s*"([^"]+)"/)?.[1];
const values = {
	HOME: target,
	NODE: process.execPath,
	NPX: path.join(path.dirname(process.execPath), "npx"),
	NPM_ROOT: output("npm", ["root", "-g"], "/usr/local/lib/node_modules"),
	RELAY_URL: process.env.RELAY_URL || "http://127.0.0.1:17373",
	RELAY_BIND_IP: process.env.RELAY_BIND_IP || "127.0.0.1",
	SEARXNG_SECRET: oldSecret || crypto.randomBytes(32).toString("hex"),
};

function* walk(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name !== "__pycache__") yield* walk(file);
		} else yield file;
	}
}

const backup = path.join(target, ".pi-guardrails-backup", new Date().toISOString().replace(/[:.]/g, "-"));
const count = { written: 0, same: 0, kept: 0 };
for (const file of walk(source)) {
	const relative = path.relative(source, file);
	const destination = path.join(target, relative);
	const raw = fs.readFileSync(file, "utf8");
	const body = raw.replace(/@(HOME|NODE|NPX|NPM_ROOT|RELAY_URL|RELAY_BIND_IP|SEARXNG_SECRET)@/g, (_, key) => values[key]);
	const stat = fs.lstatSync(destination, { throwIfNoEntry: false });
	if (stat?.isFile() && fs.readFileSync(destination, "utf8") === body) {
		count.same++;
		continue;
	}
	if (stat && !flags.has("--force")) {
		console.log(`kept (differs): ${relative}`);
		count.kept++;
		continue;
	}
	count.written++;
	if (flags.has("--dry-run")) continue;
	if (stat) {
		fs.mkdirSync(path.dirname(path.join(backup, relative)), { recursive: true, mode: 0o700 });
		fs.renameSync(destination, path.join(backup, relative));
	}
	fs.mkdirSync(path.dirname(destination), { recursive: true });
	// git keeps only the executable bit, so private modes are set here.
	const secret = /(models|mcp|pi-essentials)\.json$/.test(relative);
	const mode = secret ? 0o600 : fs.statSync(file).mode & 0o111 ? 0o755 : 0o644;
	fs.writeFileSync(destination, body, { mode, flag: "wx" });
}
console.log(`${flags.has("--dry-run") ? "would write" : "written"} ${count.written}, unchanged ${count.same}, kept ${count.kept}`);
if (count.kept) console.log("Kept files are NOT the published versions. Re-run with --force to replace them (backups are made).");
if (flags.has("--dry-run")) process.exit(0);

const agent = path.join(target, ".pi/agent");
if (flags.has("--deps")) {
	run("npm", ["ci", "--legacy-peer-deps", "--omit=dev"], path.join(agent, "npm"));
	const repo = path.join(agent, "git/github.com/obra/superpowers");
	if (!fs.existsSync(repo)) run("git", ["clone", "https://github.com/obra/superpowers", repo]);
	run("git", ["-C", repo, "checkout", "--detach", SUPERPOWERS]);
	run(process.execPath, [path.join(agent, "patches/remote-pi-new-session.mjs"), path.join(agent, "npm/node_modules/remote-pi")]);
}
if (flags.has("--config-repo")) {
	const gitDir = path.join(target, ".pi/config.git");
	const git = (...argv) => run("git", ["-C", target, `--git-dir=${gitDir}`, `--work-tree=${target}`, ...argv]);
	if (fs.existsSync(gitDir)) console.log("config repository exists; left unchanged");
	else {
		git("init", "--quiet");
		fs.writeFileSync(path.join(gitDir, "info/exclude"), "*\n");
		// models.json stays out: it may hold API keys.
		const tracked = [...walk(source)].map((f) => path.relative(source, f)).filter((f) => !f.endsWith("models.json"));
		git("add", "-f", "--", ...tracked);
		console.log("files staged; review, then commit with: pi-config commit -m baseline");
	}
}
