/**
 * Decision logic and storage for the verification-evidence extension.
 *
 * No Pi imports here: everything is testable with plain `node --test`.
 * Event wiring and UI live in ./index.ts.
 *
 * Rules this module keeps:
 *  - Three separate facts: what the process did (exit code), what that says
 *    about a check (status), and whether a requirement is met (never claimed).
 *  - A program name alone never establishes verification: only a specific
 *    operation with understood options does.
 *  - Anything not understood (shell syntax, options, scripts) is partial or
 *    unknown, never passed.
 *  - Freshness is derived at read time, and only a fingerprint that says it is
 *    complete can show that evidence is current.
 */

import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const STATUSES = [
	"passed",
	"failed",
	"blocked",
	"skipped",
	"interrupted",
	"partial",
	"stale",
	"not_run",
	"unknown",
] as const;
export type VerificationStatus = (typeof STATUSES)[number];

export const STATUS_SET: ReadonlySet<string> = new Set(STATUSES);

/** Statuses the model may report: `passed` is observed only, `stale` is derived only. */
export const MANUAL_STATUSES: ReadonlySet<string> = new Set(
	STATUSES.filter((s) => s !== "passed" && s !== "stale"),
);

/** Quality-gate category names, aligned with quality_gates.py CATEGORIES. */
export const CATEGORIES = [
	"formatting",
	"compilation",
	"type_checking",
	"static_analysis",
	"linting",
	"unit_testing",
	"integration_testing",
	"end_to_end_testing",
	"regression_testing",
	"contract_testing",
	"race_detection",
	"concurrency_testing",
	"property_based_testing",
	"fuzz_testing",
	"dependency_validation",
	"dependency_vulnerability",
	"secret_scanning",
	"migration_verification",
	"api_schema_compatibility",
	"generated_code_consistency",
	"infrastructure_validation",
	"documentation_validation",
	"performance",
	"business_correctness",
	"project_specific_check",
	"build",
	"aggregate",
	"other",
] as const;
export type QualityCategory = (typeof CATEGORIES)[number];

export const CATEGORY_SET: ReadonlySet<string> = new Set(CATEGORIES);

/** Record schema version written by this module (see README "Record fields"). */
export const SCHEMA_V = 4;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Workspace fingerprint: associates a verification result with source state. */
export interface Fingerprint {
	/** True when the workspace was observed to be inside a Git work tree. */
	inGit: boolean;
	/**
	 * True only when every input was observed in full. Absent (older records)
	 * or false means the fingerprint cannot establish that evidence is current.
	 */
	complete?: boolean;
	/** Why the observation is not complete (fixed phrases, no paths). */
	incompleteReason?: string;
	/** Git toplevel (repository identity). */
	repo?: string;
	/** HEAD commit, or "unborn". */
	head?: string;
	branch?: string;
	/** Hash over manifest/lockfile/CI-config contents at the repository root. */
	manifestsHash?: string;
	/** Number of changed and untracked entries. */
	dirtyCount?: number;
	/** Hash over status, path and content of every changed or untracked file. */
	dirtyHash?: string;
}

export interface CommandShape {
	/** Exactly one foreground command, fully understood by the scanner. */
	simple: boolean;
	/** Several commands separated by && / || / ; / newline. */
	compound: boolean;
	pipeline: boolean;
	/** A trailing `true`, `:` or `exit 0` hides an earlier failure. */
	hidesFailures: boolean;
	/** A background `&` anywhere. */
	backgrounded: boolean;
	/** Redirects something other than `2>&1`. */
	redirects: boolean;
	/** Contains backticks or $(...), also inside double quotes. */
	subshells: boolean;
	/** Contains variable expansions: effective arguments are not visible. */
	expansions: boolean;
	/** Groups, control flow, negation, heredocs or unbalanced quotes. */
	unsupported: boolean;
}

/**
 * - test:   runs tests; exit 0 counts only with visible evidence of executed tests
 * - check:  exits non-zero when the check fails
 * - report: lists or rewrites without enforcing
 * - opaque: looks like verification, but exit 0 proves only process success
 * - none:   not verification (navigation, inspection, version queries, ...)
 */
export type OperationKind = "test" | "check" | "report" | "opaque" | "none";

export interface CommandAnalysis {
	shape: CommandShape;
	kind: OperationKind;
	category: QualityCategory;
	/** `program [subcommand]` from closed vocabularies; never arguments. */
	identity: string;
	/** Why the operation is opaque (fixed phrases). */
	reason?: string;
	/** Test selection was narrowed by a filter option. */
	selective: boolean;
	/** Exit code with which this runner reports "no tests collected". */
	noTestsExit?: number;
}

export interface ClassifyInput {
	command: string;
	/** Structured exit code from the bash tool; null/undefined when absent. */
	exitCode: number | null | undefined;
	/** Captured output (scanned for test counts, never stored). */
	output?: string;
	truncated: boolean;
	aborted: boolean;
	/** Workspace changed during the run; null when that could not be observed. */
	changedDuring: boolean | null;
	/** An argument points outside the fingerprinted repository. */
	outsideWorkspace?: boolean;
}

export interface ClassifyResult {
	status: VerificationStatus;
	uncertainty?: string;
}

export type Enforcement = "enforcing" | "informational" | "unknown";

export interface EvidenceRecord {
	/** Schema version. Versions below 4 lack `fingerprint.complete`, so they are never current. */
	v: number;
	id: string;
	ts: string;
	sessionId?: string;
	repo?: string;
	cwd: string;
	category: string;
	/** `program [subcommand]`, never arguments. */
	command?: string;
	/** Existing repository-relative paths named by the command; ["*"] = not narrowed.
	 *  Descriptive only: any workspace change makes the record stale. */
	scope: string[];
	startedAt?: number;
	endedAt?: number;
	durationMs?: number;
	exitCode?: number | null;
	processOutcome?: "zero" | "nonzero" | "missing" | "aborted";
	checkSemantics?: Enforcement;
	interrupted: boolean;
	truncated: boolean;
	/** null = not observable. */
	changedDuring: boolean | null;
	fingerprint: Fingerprint;
	status: VerificationStatus;
	/** tool_result / tool_execution_end are observed; "tool" is model-reported. */
	source: "tool_result" | "tool_execution_end" | "tool";
	uncertainty?: string;
}

// ---------------------------------------------------------------------------
// Shell scanning (deliberately not an interpreter)
// ---------------------------------------------------------------------------

interface ScannedCommand {
	words: string[];
	/** Operator before this command ("" for the first). */
	sep: string;
}

const RESERVED = new Set([
	"if", "then", "elif", "else", "fi", "for", "while", "until", "do", "done", "case", "esac", "select", "function",
	"{", "}", "!", "coproc",
]);

/** Split a command string into simple commands, flagging everything not understood. */
export function scanShell(command: string): { shape: CommandShape; commands: ScannedCommand[] } {
	const commands: ScannedCommand[] = [];
	const heredocs: string[] = [];
	let words: string[] = [];
	let word = "";
	let inWord = false;
	let sep = "";
	let redirectTarget = false;
	let compound = false;
	let pipeline = false;
	let backgrounded = false;
	let redirects = false;
	let subshells = false;
	let expansions = false;
	let unsupported = false;

	const endWord = (): void => {
		if (!inWord) return;
		if (redirectTarget) redirectTarget = false;
		else words.push(word);
		word = "";
		inWord = false;
	};
	const endCommand = (operator: string): void => {
		endWord();
		redirectTarget = false;
		if (words.length === 0) return; // keep the previous operator
		commands.push({ words, sep });
		words = [];
		sep = operator;
	};
	const dollar = (next: string | undefined, quoted: boolean): void => {
		if (next === "(") subshells = true;
		else if (next !== undefined && /[A-Za-z0-9_{@*#?!$-]/.test(next)) expansions = true;
		else if (!quoted && (next === "'" || next === '"')) unsupported = true;
	};

	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		const next = command[i + 1];
		if (c === "\\") {
			if (next === undefined) unsupported = true;
			else if (next !== "\n") {
				word += next;
				inWord = true;
			}
			i++;
		} else if (c === "'") {
			const end = command.indexOf("'", i + 1);
			if (end < 0) {
				unsupported = true;
				break;
			}
			word += command.slice(i + 1, end);
			inWord = true;
			i = end;
		} else if (c === '"') {
			inWord = true;
			let closed = false;
			for (i++; i < command.length; i++) {
				const q = command[i];
				if (q === '"') {
					closed = true;
					break;
				}
				if (q === "\\" && command[i + 1] !== undefined && '$`"\\\n'.includes(command[i + 1])) {
					i++;
					if (command[i] !== "\n") word += command[i];
					continue;
				}
				if (q === "`") subshells = true;
				if (q === "$") dollar(command[i + 1], true);
				word += q;
			}
			if (!closed) unsupported = true;
		} else if (c === "`") {
			subshells = true;
			word += c;
			inWord = true;
		} else if (c === "$") {
			dollar(next, false);
			word += c;
			inWord = true;
		} else if (c === " " || c === "\t" || c === "\r") {
			endWord();
		} else if (c === "\n") {
			endCommand("\n");
			// Skip heredoc bodies: they are data, not commands.
			while (heredocs.length > 0) {
				const delimiter = heredocs.shift() as string;
				for (;;) {
					const eol = command.indexOf("\n", i + 1);
					const line = command.slice(i + 1, eol < 0 ? command.length : eol);
					i = eol < 0 ? command.length : eol;
					if (eol < 0 || line.trim() === delimiter) break;
				}
			}
		} else if (c === "#" && !inWord) {
			const eol = command.indexOf("\n", i);
			if (eol < 0) break;
			i = eol - 1;
		} else if (c === ";") {
			compound = true;
			endCommand(";");
		} else if (c === "&") {
			if (next === "&") {
				compound = true;
				endCommand("&&");
				i++;
			} else if (next === ">") {
				endWord();
				redirects = true;
				redirectTarget = true;
				i++;
				if (command[i + 1] === ">") i++;
			} else {
				backgrounded = true;
				endCommand("&");
			}
		} else if (c === "|") {
			if (next === "|") {
				compound = true;
				endCommand("||");
				i++;
			} else {
				pipeline = true;
				endCommand("|");
				if (next === "&") i++;
			}
		} else if (c === ">") {
			let fd = "1";
			if (inWord && /^\d+$/.test(word)) {
				fd = word;
				word = "";
				inWord = false;
			} else endWord();
			if (next === ">" || next === "|") i++;
			if (command[i + 1] === "&") {
				i++;
				const dup = /^(\d+|-)/.exec(command.slice(i + 1, i + 12));
				if (dup) {
					i += dup[0].length;
					if (!(fd === "2" && dup[0] === "1")) redirects = true;
				} else {
					redirects = true;
					redirectTarget = true;
				}
			} else {
				redirects = true;
				redirectTarget = true;
			}
		} else if (c === "<") {
			endWord();
			if (next === "<" && command[i + 2] === "<") {
				unsupported = true;
				redirectTarget = true;
				i += 2;
			} else if (next === "<") {
				unsupported = true;
				const m = /^-?[ \t]*([^\s;&|<>()]+)/.exec(command.slice(i + 2, i + 202));
				if (m) {
					heredocs.push(m[1].replace(/['"\\]/g, ""));
					i += 1 + m[0].length;
				} else i++;
			} else {
				redirects = true;
				redirectTarget = true;
			}
		} else if (c === "(" || c === ")") {
			unsupported = true;
			endCommand(c);
		} else {
			word += c;
			inWord = true;
		}
	}
	endCommand("");

	for (const cmd of commands) {
		while (cmd.words.length > 0 && RESERVED.has(cmd.words[0])) {
			unsupported = true;
			cmd.words.shift();
		}
	}
	if (commands.some((c, k) => k > 0 && c.sep === "\n")) compound = true;
	const hidesFailures = commands.some(
		(c, k) =>
			k > 0 &&
			(c.sep === "||" || c.sep === ";" || c.sep === "\n") &&
			(c.words[0] === "true" || c.words[0] === ":" || (c.words[0] === "exit" && c.words[1] === "0")),
	);
	return {
		shape: {
			simple: !compound && !pipeline && !subshells && !backgrounded && !unsupported,
			compound,
			pipeline,
			hidesFailures,
			backgrounded,
			redirects,
			subshells,
			expansions,
			unsupported,
		},
		commands: commands.filter((c) => c.words.length > 0),
	};
}

export function shapeCommand(command: string): CommandShape {
	return scanShell(command).shape;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

const set = (words: string): ReadonlySet<string> => new Set(words.split(/\s+/).filter(Boolean));

interface Operation {
	programs: ReadonlySet<string>;
	/** Words that must directly follow the program. */
	sub?: string[];
	/** Additional condition for this entry to apply. */
	match?: (args: string[]) => boolean;
	kind: "test" | "check";
	category: QualityCategory;
	/** Options that stop the operation from running or enforcing the check. */
	deny?: RegExp;
	/** Checks only: options known to keep exit-code enforcement. Any other option is unconfirmed. */
	allow?: ReadonlySet<string>;
	/** When present and false, the command reports or rewrites without enforcing. */
	enforces?: (args: string[]) => boolean;
	noTestsExit?: number;
}

const has = (...options: string[]) => (args: string[]): boolean => args.some((a) => options.includes(a));
const test = (programs: string, extra: Partial<Operation> = {}): Operation => ({
	programs: set(programs),
	kind: "test",
	category: "unit_testing",
	...extra,
});
const check = (programs: string, category: QualityCategory, allow: string, extra: Partial<Operation> = {}): Operation => ({
	programs: set(programs),
	kind: "check",
	category,
	allow: set(allow),
	...extra,
});

const GO_BUILD_FLAGS = "-v -x -tags -race -mod -trimpath -ldflags -gcflags";
const CARGO_FLAGS =
	"--release --workspace --all --all-targets --all-features --no-default-features --features --target -p --package --locked --offline --frozen -v --verbose -q --quiet";

/**
 * Supported operations. Test runners use a deny list, because a pass also needs
 * visible evidence of executed tests. Other checks use an allow list, because
 * exit 0 is their only evidence.
 */
const OPERATIONS: readonly Operation[] = [
	test("pytest py.test", {
		deny: /^(--collect-only|--co|--fixtures|--fixtures-per-test|--markers|--setup-plan|--setup-only|--cache-show|-V)$/,
		noTestsExit: 5,
	}),
	test("unittest", { noTestsExit: 5 }),
	test("jest", { deny: /^(--listTests|--showConfig|--init|--clearCache|--watch|--watchAll)$/ }),
	test("vitest", { deny: /^(--watch|-w|--dangerouslyIgnoreUnhandledErrors)$/ }),
	test("mocha", { deny: /^(--dry-run|--list-files|--watch|-w)$/ }),
	test("ava", { deny: /^(--watch|-w)$/ }),
	test("rspec", { deny: /^(--dry-run|--failure-exit-code|--bisect)$/ }),
	test("phpunit", { deny: /^--(list-.*|do-not-fail.*)$/ }),
	test("ctest", { deny: /^(-N|--show-only|--print-labels)$/ }),
	test("node", { match: has("--test"), deny: /^--watch$/ }),
	test("bun", { sub: ["test"], deny: /^--watch$/ }),
	test("go", { sub: ["test"], deny: /^--?(c|n|list|exec|bench|test\.list|test\.bench)$/ }),
	test("gotestsum", { deny: /^--?(c|n|list|exec|bench|watch|raw-command)$/ }),
	test("cargo", { sub: ["test"], deny: /^(--no-run|--list|--bench|--benches)$/ }),
	test("cargo", { sub: ["nextest", "run"], deny: /^(--no-run|--no-tests)$/ }),
	test("dotnet", { sub: ["test"], deny: /^(--list-tests|-t)$/ }),
	test("mix", { sub: ["test"] }),
	test("dart flutter", { sub: ["test"] }),

	check("tsc vue-tsc", "type_checking", "--noEmit -p --project --pretty --strict --skipLibCheck --incremental -b --build --force"),
	check("svelte-check", "type_checking", "--tsconfig --fail-on-warnings --output"),
	check(
		"mypy",
		"type_checking",
		"-p -m --package --module --strict --config-file --pretty --show-error-codes --python-version --namespace-packages --explicit-package-bases",
	),
	check("pyright basedpyright", "type_checking", "-p --project --outputjson --pythonversion --warnings"),
	check("ruff", "linting", "--select --extend-select --config --output-format --no-cache --no-fix -q --quiet", { sub: ["check"] }),
	check("ruff", "formatting", "--check --diff --config --line-length --no-cache -q --quiet", {
		sub: ["format"],
		enforces: has("--check", "--diff"),
	}),
	check("eslint", "linting", "--ext --max-warnings -c --config --cache -f --format --quiet --report-unused-disable-directives"),
	check("biome", "linting", "--error-on-warnings --config-path --max-diagnostics", { sub: ["check"] }),
	check("biome", "linting", "--error-on-warnings --config-path --max-diagnostics", { sub: ["lint"] }),
	check("biome", "linting", "--error-on-warnings --config-path --max-diagnostics", { sub: ["ci"] }),
	check("flake8", "linting", "--max-line-length --select --config --count --statistics --show-source"),
	check("pylint", "linting", "--rcfile -j --jobs --output-format -f --enable"),
	check("rubocop", "linting", "-c --config --parallel --format -f"),
	check("shellcheck", "linting", "-s --shell -x --external-sources -f --format -o --enable"),
	check("hadolint", "linting", "-c --config -f --format"),
	check("golangci-lint", "static_analysis", "-c --config --timeout -v --verbose -j --concurrency --build-tags", { sub: ["run"] }),
	check("semgrep", "static_analysis", "--error -c --config --metrics --quiet -q", { enforces: has("--error") }),
	check("go", "static_analysis", `${GO_BUILD_FLAGS}`, { sub: ["vet"] }),
	check("go", "build", `${GO_BUILD_FLAGS} -o`, { sub: ["build"] }),
	check("cargo", "build", CARGO_FLAGS, { sub: ["build"] }),
	check("cargo", "build", CARGO_FLAGS, { sub: ["check"] }),
	check("cargo", "linting", `${CARGO_FLAGS} -- -D -Dwarnings`, {
		sub: ["clippy"],
		enforces: (args) => args.some((a, i) => a === "-Dwarnings" || (a === "-D" && args[i + 1] === "warnings")),
	}),
	check("cargo", "formatting", "--check --all --", { sub: ["fmt"], enforces: has("--check") }),
	check("rustfmt", "formatting", "--check --edition --config-path", { enforces: has("--check") }),
	check("prettier", "formatting", "--check -c --config --ignore-path --cache", { enforces: has("--check", "-c") }),
	check("black", "formatting", "--check --diff -l --line-length -t --target-version --config -q --quiet -v", { enforces: has("--check") }),
	check("gofmt goimports gofumpt", "formatting", "", { enforces: () => false }),
	check("clang-format", "formatting", "", { enforces: () => false }),
	check("next vite", "build", "--mode", { sub: ["build"] }),
];

/** Options that make any tool print information instead of working. */
const INFO_OPTION = /^(--version|-version|--help|-help|-h)$/;
/** Options that narrow which tests run. */
const SELECTIVE_OPTION =
	/^(-k|-m|--?run|--?skip|-t|--testNamePattern|-g|--grep|--fgrep|--filter|-R|--lf|--last-failed|--deselect|--ignore|--changed|--onlyChanged|--test-name-pattern|-e|--example)$/;

/** Verification tools whose enforcement depends on configuration not inspected here. */
const OPAQUE_TOOLS = set(
	"tox nox pre-commit govulncheck gitleaks trufflehog staticcheck gosec bandit pip-audit osv-scanner trivy actionlint " +
		"yamllint markdownlint pact schemathesis dredd openapi-diff spectral k6 locust hyperfine webpack esbuild playwright " +
		"cypress tflint checkov kubeconform kube-linter conftest pyre sonar sonar-scanner codeql",
);
/** Programs that run a named task or subcommand: opaque when the name says verification. */
const RUNNERS = set(
	"npm yarn pnpm bun make just task gradle gradlew mvn mvnw hatch pdm composer dotnet go cargo mix dart flutter docker " +
		"terraform tofu helm buf sqlc atlas alembic flyway liquibase prisma dbt rake rails bundle turbo nx lerna bazel ninja " +
		"cmake swift ruff biome vite next uv poetry golangci-lint rubocop",
);
const SHELLS = set("bash sh zsh dash");
const INTERPRETERS = /^(python(\d(\.\d+)?)?|node|deno|ruby|perl|php|tsx|ts-node)$/;
/** Navigation, inspection and housekeeping: never verification. */
const PLAIN_PROGRAMS = set(
	"test [ [[ cd ls cat head tail grep rg egrep fgrep find fd echo printf pwd which type mkdir rmdir rm cp mv ln touch " +
		"chmod chown stat file wc sort uniq cut tr sed awk jq yq tree less more diff cmp du df ps kill pkill sleep date " +
		"export set unset source . eval exec git gh curl wget ssh scp rsync psql mysql sqlite3 redis-cli vim nano code tar " +
		"zip unzip gzip true false : exit read tee xargs systemctl journalctl pip pip3 apt brew man history alias ulimit " +
		"umask wait trap return local declare shift let id whoami hostname uname realpath readlink basename dirname " +
		"md5sum sha256sum xxd od strings",
);
const CHECK_WORD =
	/(^|[:_.-])(tests?|check|lint|verify|validate|type-?check|vet|audit|e2e|integration|unit|specs?|build|compile|ci|fmt|format|clippy|contract|coverage)($|[:_.-])/i;

const WRAPPERS = set("sudo env nohup time nice command xvfb-run timeout");
const PACKAGE_RUNNERS = set("npx bunx pnpx");
/** Environment assignments that do not change what a check runs or enforces. */
const SAFE_ENV = set("CI NO_COLOR FORCE_COLOR TZ LANG LC_ALL CGO_ENABLED GOMAXPROCS PYTHONDONTWRITEBYTECODE PYTHONUNBUFFERED");

/** Subcommands kept in the identity. */
const SUBCOMMANDS = set(
	"test tests run build check lint fmt format vet e2e integration migrate package compile coverage watch typecheck dev " +
		"start clippy nextest validate verify audit ci",
);

/** Paths of installed tools. Any other path, including a repository's own bin/, is a local script. */
const INSTALLED_TOOL = /^\/(usr\/(local\/)?)?bin\/[^/]+$|(^|\/)(\.bin|\.?venv\/bin|vendor\/bin)\/[^/]+$/;

const baseName = (word: string): string => word.slice(word.lastIndexOf("/") + 1);

interface ResolvedProgram {
	program: string;
	args: string[];
	/** False when a wrapper option, environment assignment or local path may change the meaning. */
	certain: boolean;
	viaPath: boolean;
}

/** Skip assignments, wrappers and package runners to the program that does the work. */
function resolveProgram(words: string[]): ResolvedProgram | undefined {
	let i = 0;
	let certain = true;
	const skipAssignments = (): void => {
		for (; i < words.length; i++) {
			const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(words[i]);
			if (!m) return;
			if (!SAFE_ENV.has(m[1])) certain = false;
		}
	};
	const skipOptions = (): void => {
		while (i < words.length && words[i].startsWith("-")) {
			certain = false;
			i++;
		}
	};
	skipAssignments();
	while (i < words.length) {
		const word = words[i];
		const base = baseName(word);
		const following = words[i + 1];
		if (WRAPPERS.has(base)) {
			i++;
			if (base === "command" && words[i]?.startsWith("-")) return undefined; // `command -v x` is a lookup
			skipOptions();
			if (base === "env") skipAssignments();
			while (i < words.length && /^\d+(\.\d+)?[smhd]?$/.test(words[i])) i++;
		} else if (PACKAGE_RUNNERS.has(base)) {
			i++;
			skipOptions();
		} else if ((base === "uv" || base === "poetry" || base === "pipenv") && following === "run") {
			i += 2;
			skipOptions();
		} else if ((base === "npm" || base === "pnpm" || base === "yarn") && following === "exec") {
			i += 2;
			if (words[i] === "--") i++;
			skipOptions();
		} else if (/^python(\d(\.\d+)?)?$/.test(base) && following === "-m") {
			i += 2;
		} else {
			const viaPath = word.includes("/");
			if (viaPath && !INSTALLED_TOOL.test(word)) certain = false;
			return { program: base, args: words.slice(i + 1), certain, viaPath };
		}
	}
	return undefined;
}

function identityOf(r: ResolvedProgram): string {
	const p = r.program;
	const known =
		PLAIN_PROGRAMS.has(p) ||
		OPAQUE_TOOLS.has(p) ||
		RUNNERS.has(p) ||
		SHELLS.has(p) ||
		INTERPRETERS.test(p) ||
		OPERATIONS.some((o) => o.programs.has(p));
	const script =
		r.viaPath && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(p) && /\.(sh|bash|py|js|mjs|cjs|ts|rb|pl)$/.test(p);
	if (!known && !script) return "(other)";
	const sub = r.args[0];
	return sub !== undefined && known && SUBCOMMANDS.has(sub) ? `${p} ${sub}` : p;
}

type SegmentAnalysis = Omit<CommandAnalysis, "shape">;

function analyzeSegment(words: string[], depth: number): SegmentAnalysis {
	const r = resolveProgram(words);
	if (!r) return { kind: "none", category: "other", identity: "(other)", selective: false };
	const text = [r.program, ...r.args].join(" ");
	const result = (kind: OperationKind, extra: Partial<SegmentAnalysis> = {}): SegmentAnalysis => ({
		kind,
		category: categoryOfText(text),
		identity: identityOf(r),
		selective: false,
		...extra,
	});
	const optionName = (a: string): string => a.split("=", 1)[0];
	if (r.args.some((a) => INFO_OPTION.test(a))) return result("none");

	for (const op of OPERATIONS) {
		if (!op.programs.has(r.program)) continue;
		if (op.sub && !op.sub.every((s, k) => r.args[k] === s)) continue;
		if (op.match && !op.match(r.args)) continue;
		const args = r.args.slice(op.sub?.length ?? 0);
		const category = op.category;
		if (op.enforces && !op.enforces(args)) return result("report", { category });
		const options = args.filter((a) => a.startsWith("-") && a !== "-").map(optionName);
		if (!r.certain) {
			return result("opaque", { category, reason: "environment, wrapper option or local path may change what ran" });
		}
		if (op.deny && options.some((o) => op.deny?.test(o))) {
			return result("opaque", { category, reason: "an option prevents the check from running or enforcing" });
		}
		if (op.allow && options.some((o) => !op.allow?.has(o))) {
			return result("opaque", { category, reason: "an option with unconfirmed effect on enforcement" });
		}
		return result(op.kind, {
			category,
			selective: op.kind === "test" && options.some((o) => SELECTIVE_OPTION.test(o)),
			noTestsExit: op.noTestsExit,
		});
	}

	const opaque = (reason: string, extra: Partial<SegmentAnalysis> = {}): SegmentAnalysis => result("opaque", { reason, ...extra });
	if (PLAIN_PROGRAMS.has(r.program)) return result("none");
	if (SHELLS.has(r.program)) {
		const c = r.args.findIndex((a) => /^-[a-z]*c$/.test(a));
		const inner = c >= 0 ? r.args[c + 1] : undefined;
		if (inner !== undefined && depth < 2) {
			const a = analyzeCommand(inner, depth + 1);
			return a.kind === "none" ? result("none") : opaque("nested shell command", { category: a.category });
		}
	}
	if (OPAQUE_TOOLS.has(r.program)) return opaque("enforcement depends on tool configuration");
	const plainArgs = r.args.filter((a) => !a.startsWith("-"));
	if (RUNNERS.has(r.program)) {
		// Package managers also run installed tools directly (`yarn jest`).
		const named = plainArgs
			.slice(0, 2)
			.some((a) => !/[/@]/.test(a) && (CHECK_WORD.test(a) || OPERATIONS.some((o) => o.programs.has(a))));
		return named ? opaque("opaque script, recipe or subcommand") : result("none");
	}
	const script = SHELLS.has(r.program) || INTERPRETERS.test(r.program) ? baseName(plainArgs[0] ?? "") : r.program;
	if (CHECK_WORD.test(script)) return opaque("opaque script");
	// `some-tool check`, `python manage.py test`
	if (r.args.slice(0, 2).some((a) => /^(test|check|lint|verify|validate|audit)$/i.test(a))) return opaque("unrecognised program");
	return result("none");
}

/** Analyse a command string. For several commands, the first verification operation is described. */
export function analyzeCommand(command: string, depth = 0): CommandAnalysis {
	const { shape, commands } = scanShell(command);
	let chosen: SegmentAnalysis | undefined;
	for (const c of commands) {
		const a = analyzeSegment(c.words, depth);
		if (a.kind !== "none") {
			chosen = a;
			break;
		}
		chosen ??= a;
	}
	const a = chosen ?? { kind: "none" as const, category: "other" as const, identity: "", selective: false };
	if (shape.expansions && (a.kind === "test" || a.kind === "check")) {
		return { ...a, shape, kind: "opaque", reason: "variable expansion: effective arguments are not visible" };
	}
	return { ...a, shape };
}

/** True when a command is worth recording; navigation and inspection are not. */
export function isVerificationCommand(command: string): boolean {
	return analyzeCommand(command).kind !== "none";
}

const CATEGORY_RULES: ReadonlyArray<[RegExp, QualityCategory]> = [
	[/^(go|npm|yarn|pnpm|bun|cargo|mix|gradlew?|mvnw?|make|just)\s+(run\s+)?(test:)?(e2e|integration|end-to-end)\b/i, "integration_testing"],
	[/^(playwright|cypress)\b/i, "end_to_end_testing"],
	[/^(pytest|py\.test|unittest|jest|vitest|mocha|ava|rspec|phpunit|dotnet test|ctest|tox|gotestsum)\b/i, "unit_testing"],
	[/^(go|npm|yarn|pnpm|bun)\s+(test|run\s+test)\b/i, "unit_testing"],
	[/^(cargo|mix|gradlew?|mvnw?|just|make)\s+test\b/i, "unit_testing"],
	[/^(tsc|vue-tsc|svelte-check|mypy|pyright|basedpyright|pyre)\b/i, "type_checking"],
	[/^(golangci-lint|semgrep|codeql|sonar|staticcheck|gosec|bandit|go\s+vet)\b/i, "static_analysis"],
	[/^(govulncheck|pip-audit|osv-scanner|trivy|(npm|pnpm|yarn)\s+audit)\b/i, "dependency_vulnerability"],
	[/^(gitleaks|trufflehog)\b/i, "secret_scanning"],
	[/^ruff\s+format\b/i, "formatting"],
	[/^(ruff|eslint|biome|pylint|flake8|rubocop|shellcheck|hadolint|yamllint)\b/i, "linting"],
	[/^(prettier|black|gofmt|goimports|rustfmt|clang-format|(go|cargo)\s+fmt)\b/i, "formatting"],
	[/^(npm|yarn|pnpm|bun)\s+run\s+(build|compile)\b/i, "build"],
	[/^(make|just)\s+(build|compile|default|dist|all)\b/i, "build"],
	[/^(cargo\s+build|go\s+build|gradlew?\s+(build|assemble)|mvnw?\s+(package|compile)|next\s+build|vite\s+build|webpack|esbuild)\b/i, "build"],
	[/^(alembic|flyway|liquibase|dbt|prisma|atlas)\b/i, "migration_verification"],
	[/^(docker|docker-compose|podman|terraform|tofu|kubectl|helm|ansible|tflint|checkov|kubeconform|kube-linter|conftest)\b/i, "infrastructure_validation"],
	[/\bmigrate\b/, "migration_verification"],
	[/^(pact|schemathesis|dredd|openapi-diff|spectral)\b/i, "contract_testing"],
	[/^(k6|locust|wrk|ab|hyperfine|criterion)\b/i, "performance"],
	[/^(pre-commit|nox)\b/i, "aggregate"],
];

function categoryOfText(text: string): QualityCategory {
	for (const [re, cat] of CATEGORY_RULES) {
		if (re.test(text)) return cat;
	}
	// Task names of make/just and package scripts: map the word when recognisable.
	const m = /^(?:(?:make|just|task)|(?:npm|yarn|pnpm|bun)\s+run)\s+([a-zA-Z0-9_.:-]+)/.exec(text);
	if (m) {
		const t = m[1].toLowerCase();
		if (/^(test|tests|unit)/.test(t)) return "unit_testing";
		if (/^(lint|check)/.test(t)) return "linting";
		if (/^type-?check/.test(t)) return "type_checking";
		if (/^(e2e|integration)/.test(t)) return "integration_testing";
	}
	return "other";
}

/** Category of a command (heuristic; quality_gates.py stays authoritative for discovery). */
export function categoryOf(command: string): QualityCategory {
	return analyzeCommand(command).category;
}

/**
 * `program [subcommand]` from closed vocabularies, or a script file name;
 * anything else becomes "(other)". Arguments, URLs, headers, assignments and
 * inline data are never part of it.
 */
export function commandIdentity(command: string): string {
	return analyzeCommand(command).identity;
}

/** Whether exit 0 of this command enforces the check. */
export function enforcementOf(command: string): Enforcement {
	const a = analyzeCommand(command);
	if (a.kind === "report") return "informational";
	return a.shape.simple && (a.kind === "test" || a.kind === "check") ? "enforcing" : "unknown";
}

// ---------------------------------------------------------------------------
// Result classification
// ---------------------------------------------------------------------------

/** Output that shows at least one test ran. */
const TESTS_EXECUTED: readonly RegExp[] = [
	/^ok[ \t]+\S+[ \t]+(?:\(cached\)|[\d.]+s)(?![^\n]*\[no tests to run\])/m, // go test
	/"Action":"pass"[^\n]*"Test":/, // go test -json
	/(?:^|[^\w.%])[1-9]\d* (?:tests? )?(?:passed|passing)\b/m, // pytest, jest, vitest, mocha, ava, cargo
	/^[ \t]*[1-9]\d* pass$/m, // bun
	/^(?:#|ℹ)[ \t]+pass[ \t]+[1-9]/m, // node --test
	/\bPassed:[ \t]*[1-9]/, // dotnet
	/\bRan [1-9]\d* tests?\b/, // unittest
	/\bDONE [1-9]\d* tests?\b/, // gotestsum
	/\btests? failed out of [1-9]/, // ctest
	/(?:^|\s)[1-9]\d* (?:tests?|examples?|doctests?)\b[^\n]{0,80}, 0 failures/m, // rspec, mix
	/\bOK \([1-9]\d* tests?,/, // phpunit
	/\bAll tests passed!/, // dart, flutter
];
/** Output that says nothing ran (only meaningful without the above). */
const NO_TESTS =
	/no tests ran|no test files|no tests? (?:were |was )?found|\b0 tests? collected|collected 0 items|nothing was tested|no tests to run|no matching tests|no runnable tests|no tests executed|\b0 (?:tests? )?(?:passed|passing)\b|\bran 0 tests|^(?:#|ℹ)[ \t]+tests[ \t]+0\b|\b0 examples\b|\b[1-9]\d* skipped\b/im;

/** Output of a check that exited 0 without looking at anything. */
const NO_FILES = /\bno (?:[\w.]+ )?files? (?:were )?(?:found|matched|matching|to check)\b/i;

/**
 * What captured output shows about test execution. Scans all captured output
 * (the bash tool caps it at 1 MiB), because most runners summarise at the end.
 */
export function testEvidence(output: string | undefined): "executed" | "none" | "unseen" {
	if (!output) return "unseen";
	const text = output.replace(/\x1b\[[0-9;]*m/g, "").replace(/\r\n/g, "\n");
	if (TESTS_EXECUTED.some((re) => re.test(text))) return "executed";
	return NO_TESTS.test(text) ? "none" : "unseen";
}

/**
 * Classify one bash execution. `passed` requires all of: exit 0, one simple
 * command, a supported operation with understood options, visible test
 * execution for test runners, and a workspace observed unchanged.
 */
export function classifyBashResult(input: ClassifyInput): ClassifyResult {
	const a = analyzeCommand(input.command);
	const { shape } = a;
	if (input.aborted) return { status: "interrupted", uncertainty: "run aborted before completion" };
	const exit = input.exitCode;
	if (exit === undefined || exit === null) {
		return { status: "unknown", uncertainty: "no exit code reported (error result, timeout or terminated shell)" };
	}

	if (exit !== 0) {
		if (a.kind === "none") return { status: "unknown", uncertainty: "not a recognised verification operation" };
		if (!shape.simple) {
			return { status: "unknown", uncertainty: "non-zero exit, but which part of the command failed is not visible" };
		}
		// The shell reports these when the check did not run to completion; that is not a failed check.
		if (exit === 126 || exit === 127) return { status: "blocked", uncertainty: "command not found or not executable" };
		if (exit === 124) return { status: "interrupted", uncertainty: "stopped by a time limit" };
		if (exit === 130 || exit === 137 || exit === 143) {
			return { status: "interrupted", uncertainty: "terminated by a signal (137 can be the memory limit)" };
		}
		if (a.noTestsExit === exit) return { status: "skipped", uncertainty: "the runner collected no tests" };
		return a.kind === "opaque" ? { status: "failed", uncertainty: `cause unconfirmed: ${a.reason}` } : { status: "failed" };
	}

	if (shape.backgrounded) {
		return { status: "unknown", uncertainty: "backgrounded: exit code belongs to the launcher, not the work" };
	}
	if (shape.hidesFailures) return { status: "unknown", uncertainty: "trailing `true`/`exit 0` hides earlier failures" };
	if (shape.subshells) return { status: "unknown", uncertainty: "command substitution: inner exit codes not visible" };
	if (shape.unsupported) return { status: "unknown", uncertainty: "shell syntax not analysed" };
	if (shape.compound || shape.pipeline) {
		const why =
			shape.compound && shape.pipeline ? "compound command with pipeline" : shape.compound ? "compound command" : "pipeline";
		return { status: "partial", uncertainty: `exit code may not cover every part (${why})` };
	}
	if (a.kind === "none") return { status: "unknown", uncertainty: "not a recognised verification operation" };

	const evidence = testEvidence(input.output);
	const runsTests = a.kind === "test" || (a.kind === "opaque" && a.category === "unit_testing");
	if (runsTests && evidence === "none") {
		return { status: "skipped", uncertainty: "command succeeded but no test was executed" };
	}
	if (a.kind === "report") {
		return { status: "partial", uncertainty: "command reports findings without enforcing; exit 0 expected regardless of results" };
	}
	if (a.kind === "opaque") {
		return { status: "partial", uncertainty: `process succeeded; check semantics unconfirmed (${a.reason})` };
	}
	if (input.outsideWorkspace) {
		return { status: "partial", uncertainty: "an argument points outside the observed repository" };
	}
	if (a.kind === "check" && NO_FILES.test(input.output ?? "")) {
		return { status: "skipped", uncertainty: "command succeeded but found no files to check" };
	}
	if (a.kind === "test" && evidence === "unseen") {
		return { status: "partial", uncertainty: "process succeeded, but the output shows no executed tests" };
	}
	if (input.changedDuring === null) {
		return { status: "partial", uncertainty: "workspace state around the run could not be fully observed" };
	}
	if (input.changedDuring) {
		return { status: "partial", uncertainty: "workspace changed during or immediately after the command" };
	}
	const notes: string[] = [];
	if (a.selective) notes.push("test selection was narrowed by a filter");
	if (input.truncated) notes.push("output truncated; exit code still valid");
	return { status: "passed", uncertainty: notes.length > 0 ? notes.join("; ") : undefined };
}

// ---------------------------------------------------------------------------
// Freshness
// ---------------------------------------------------------------------------

/**
 * Compare two observations. "changed" needs positive evidence of a difference,
 * "same" needs two complete observations; everything else is "unknown".
 */
export function compareFingerprints(a: Fingerprint | undefined, b: Fingerprint | undefined): "same" | "changed" | "unknown" {
	if (!a || !b) return "unknown";
	if (a.repo !== undefined && b.repo !== undefined && a.repo !== b.repo) return "changed";
	if (a.head !== undefined && b.head !== undefined && a.head !== b.head) return "changed";
	if (a.complete !== true || b.complete !== true) return "unknown";
	if (!a.repo || !b.repo || !a.head || !b.head || !a.dirtyHash || !b.dirtyHash) return "unknown";
	return a.dirtyHash === b.dirtyHash && a.manifestsHash === b.manifestsHash ? "same" : "changed";
}

export type Freshness = "current" | "stale" | "unverifiable";

/**
 * Derived, never stored, and independent of the recorded status: a stale
 * record is not a failed one. There is no narrow-scope exception: without a
 * dependency graph nothing shows that a change elsewhere is irrelevant.
 */
export function freshnessOf(record: EvidenceRecord, live: Fingerprint | undefined): Freshness {
	const c = compareFingerprints(record.fingerprint, live);
	return c === "same" ? "current" : c === "changed" ? "stale" : "unverifiable";
}

/** True unless the evidence is shown to be current. */
export function isStale(record: EvidenceRecord, live: Fingerprint | undefined): boolean {
	return freshnessOf(record, live) !== "current";
}

// ---------------------------------------------------------------------------
// Fingerprinting
// ---------------------------------------------------------------------------

/**
 * Budgets per fingerprint. Engineering estimates, not measurements: reading
 * and hashing 32 MiB should take well under a second on a local SSD, and two
 * fingerprints surround each verification command.
 */
export const FP_LIMITS = { bytes: 32 * 1024 * 1024, ms: 5_000, files: 256 } as const;
export type FingerprintLimits = { bytes: number; ms: number; files: number };
/** Manifest files hashed at most. */
const MANIFEST_CAP = 64;
const READ_CHUNK = 256 * 1024;

const MANIFEST_NAMES = set(
	"package.json package-lock.json pnpm-lock.yaml yarn.lock bun.lock bun.lockb go.mod go.sum go.work pyproject.toml uv.lock " +
		"poetry.lock Cargo.toml Cargo.lock pom.xml build.gradle build.gradle.kts Gemfile Gemfile.lock composer.json " +
		"composer.lock Dockerfile docker-compose.yml docker-compose.yaml Makefile justfile .pre-commit-config.yaml",
);
const MANIFEST_PATTERNS: readonly RegExp[] = [
	/^requirements.*\.txt$/,
	/^tsconfig(\.[a-zA-Z0-9_-]+)?\.json$/,
	/^.*\.config\.(ts|js|mjs|cjs|json)$/,
];

export interface ReadBudget {
	bytesLeft: number;
	/** performance.now() value after which no more reading starts. */
	deadline: number;
}

export function newBudget(limits: FingerprintLimits = FP_LIMITS): ReadBudget {
	return { bytesLeft: limits.bytes, deadline: performance.now() + limits.ms };
}

export interface PathHash {
	hash: string;
	incomplete: boolean;
	reason?: string;
}

const digest = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);
const errno = (err: unknown): string => String((err as { code?: unknown } | undefined)?.code ?? "");
const isInside = (root: string, p: string): boolean => {
	const rel = path.relative(root, p);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
const notRead = (reason: string): PathHash => ({ hash: `not-read:${reason}`, incomplete: true, reason });

/** O_NONBLOCK: opening a FIFO cannot hang if a path is swapped after the check. O_NOFOLLOW: nor can a symlink be followed. */
const SAFE_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);

/** Hash a regular file inside `root`. Anything else is not read and reported as incomplete. */
async function hashRegularFile(root: string, abs: string, budget: ReadBudget): Promise<PathHash> {
	let handle: fs.promises.FileHandle | undefined;
	try {
		if (performance.now() >= budget.deadline) return notRead("time budget exhausted");
		const real = await fs.promises.realpath(abs);
		if (!isInside(await fs.promises.realpath(root), real)) return notRead("path outside the repository");
		if (!(await fs.promises.lstat(real)).isFile()) return notRead("not a regular file");
		handle = await fs.promises.open(real, SAFE_READ_FLAGS);
		const before = await handle.stat();
		if (!before.isFile()) return notRead("not a regular file");
		if (before.size > budget.bytesLeft) {
			budget.bytesLeft = 0; // stop here: later files cannot make the fingerprint complete
			return notRead("byte budget exhausted");
		}
		const h = createHash("sha256");
		const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK, before.size + 1));
		let total = 0;
		// One byte past the expected size reveals growth without reading further.
		while (total <= before.size) {
			if (performance.now() >= budget.deadline) return notRead("time budget exhausted");
			const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, before.size + 1 - total), total);
			if (bytesRead === 0) break;
			h.update(buf.subarray(0, bytesRead));
			total += bytesRead;
			budget.bytesLeft -= bytesRead;
		}
		const after = await handle.stat();
		if (total !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
			return notRead("file changed while being read");
		}
		return { hash: h.digest("hex").slice(0, 16), incomplete: false };
	} catch {
		return notRead("unreadable file");
	} finally {
		await handle?.close().catch(() => {});
	}
}

/**
 * Content hash of one changed path reported by Git. Symlinks hash their target
 * text and are never followed. A missing file is an observation ("absent").
 */
export async function contentHashOfPath(repo: string, relPath: string, budget: ReadBudget = newBudget()): Promise<PathHash> {
	const abs = path.join(repo, relPath);
	try {
		const st = await fs.promises.lstat(abs);
		if (st.isSymbolicLink()) return { hash: digest(`link:${await fs.promises.readlink(abs)}`), incomplete: false };
		if (!st.isFile()) return notRead(st.isDirectory() ? "nested repository or directory" : "not a regular file");
	} catch (err) {
		const code = errno(err);
		return code === "ENOENT" || code === "ENOTDIR" ? { hash: "absent", incomplete: false } : notRead("unreadable file");
	}
	return hashRegularFile(repo, abs, budget);
}

/** Hash root manifests, lockfiles, tool configs and GitHub workflows (also when Git ignores them). */
export async function hashManifests(
	top: string,
	budget: ReadBudget = newBudget(),
): Promise<{ hash?: string; incomplete: boolean; reason?: string }> {
	const found: string[] = [];
	try {
		for (const name of await fs.promises.readdir(top)) {
			if (MANIFEST_NAMES.has(name) || MANIFEST_PATTERNS.some((p) => p.test(name))) found.push(name);
		}
	} catch {
		return { incomplete: true, reason: "repository root not readable" };
	}
	try {
		for (const name of await fs.promises.readdir(path.join(top, ".github", "workflows"))) {
			if (/\.ya?ml$/i.test(name)) found.push(path.join(".github", "workflows", name));
		}
	} catch (err) {
		if (errno(err) !== "ENOENT" && errno(err) !== "ENOTDIR") return { incomplete: true, reason: "workflow directory not readable" };
	}
	if (found.length > MANIFEST_CAP) return { incomplete: true, reason: "too many manifest files" };
	const parts: string[] = [];
	for (const rel of found.sort()) {
		const r = await hashRegularFile(top, path.join(top, rel), budget);
		if (r.incomplete) return { incomplete: true, reason: r.reason };
		parts.push(`${rel}\0${r.hash}`);
	}
	return { hash: parts.length > 0 ? digest(parts.join("\0")) : undefined, incomplete: false };
}

export type ExecFn = (
	cmd: string,
	args: string[],
	cwd: string,
	timeoutMs: number,
) => Promise<{ code: number; stdout: string }>;

/**
 * One read-only status call yields HEAD, branch, every changed path and
 * submodule state. --no-optional-locks: do not write the index or compete for
 * its lock. core.fsmonitor=false: do not start a repository-configured hook.
 * --no-renames: a rename is reported as its deletion and its addition.
 */
export const GIT_STATUS_ARGS: readonly string[] = [
	"--no-optional-locks",
	"-c",
	"core.fsmonitor=false",
	"status",
	"--porcelain=v2",
	"--branch",
	"-z",
	"--untracked-files=all",
	"--ignore-submodules=none",
	"--no-renames",
];

export interface PorcelainStatus {
	head?: string;
	branch?: string;
	entries: Array<{ meta: string; path: string; submodule: boolean }>;
	/** Output was cut off or contained something not understood. */
	malformed: boolean;
}

/** Parse NUL-delimited porcelain v2 output; paths are taken verbatim. */
export function parsePorcelainV2(stdout: string): PorcelainStatus {
	const out: PorcelainStatus = { entries: [], malformed: !stdout.endsWith("\0") };
	for (const field of stdout.split("\0")) {
		if (field === "") continue;
		if (field.startsWith("# ")) {
			const m = /^# branch\.(oid|head) ([\s\S]+)$/.exec(field);
			if (m?.[1] === "oid") out.head = m[2] === "(initial)" ? "unborn" : m[2];
			else if (m && m[2] !== "(detached)") out.branch = m[2];
			continue;
		}
		const changed = /^(1 \S{2} (\S{4}) \S+ \S+ \S+ \S+ \S+) ([\s\S]+)$/.exec(field);
		const unmerged = /^(u \S{2} (\S{4}) \S+ \S+ \S+ \S+ \S+ \S+ \S+) ([\s\S]+)$/.exec(field);
		const tracked = changed ?? unmerged;
		if (tracked) out.entries.push({ meta: tracked[1], path: tracked[3], submodule: tracked[2][0] === "S" });
		else if (field.startsWith("? ") && field.length > 2) out.entries.push({ meta: "?", path: field.slice(2), submodule: false });
		else out.malformed = true;
	}
	if (out.head === undefined) out.malformed = true;
	return out;
}

async function observeWorkspace(cwd: string, exec: ExecFn, budget: ReadBudget, maxFiles: number): Promise<Fingerprint> {
	const remaining = (): number => Math.max(1, Math.floor(budget.deadline - performance.now()));
	const top = await exec("git", ["rev-parse", "--show-toplevel"], cwd, remaining());
	const repo = top.stdout.replace(/\r?\n$/, "");
	if (top.code !== 0 || repo === "") {
		// Without Git there is no bounded way to see ordinary source changes.
		return {
			inGit: false,
			complete: false,
			incompleteReason: top.code === 128 ? "not a readable Git workspace" : "git rev-parse failed or timed out",
		};
	}
	const fp: Fingerprint = { inGit: true, repo, complete: false };
	const status = await exec("git", [...GIT_STATUS_ARGS], repo, remaining());
	if (status.code !== 0) return { ...fp, incompleteReason: "git status failed or timed out" };
	const parsed = parsePorcelainV2(status.stdout);
	fp.head = parsed.head;
	fp.branch = parsed.branch;
	fp.dirtyCount = parsed.entries.length;
	if (parsed.malformed) return { ...fp, incompleteReason: "git status output not understood" };
	if (parsed.entries.length > maxFiles) return { ...fp, incompleteReason: "too many changed files" };
	if (parsed.entries.some((e) => e.submodule)) return { ...fp, incompleteReason: "changed submodule" };
	// Undecodable file names arrive as U+FFFD and cannot be opened reliably.
	if (parsed.entries.some((e) => e.path.includes("\uFFFD"))) return { ...fp, incompleteReason: "undecodable file name" };

	const manifests = await hashManifests(repo, budget);
	if (manifests.incomplete) return { ...fp, incompleteReason: manifests.reason };
	fp.manifestsHash = manifests.hash;
	const parts: string[] = [];
	for (const e of parsed.entries) {
		const r = await contentHashOfPath(repo, e.path, budget);
		if (r.incomplete) return { ...fp, incompleteReason: r.reason };
		parts.push(`${e.meta}\0${e.path}\0${r.hash}`);
	}
	fp.dirtyHash = digest(parts.sort().join("\0"));
	fp.complete = true;
	return fp;
}

/**
 * Observe the workspace within the budgets. Never throws and never outlasts
 * the time budget, even if a filesystem call hangs: the result is then an
 * explicitly incomplete fingerprint.
 */
export async function computeFingerprint(
	cwd: string,
	exec: ExecFn,
	limits: FingerprintLimits = FP_LIMITS,
): Promise<Fingerprint> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<Fingerprint>((resolve) => {
		timer = setTimeout(() => resolve({ inGit: false, complete: false, incompleteReason: "time budget exhausted" }), limits.ms);
	});
	try {
		return await Promise.race([observeWorkspace(cwd, exec, newBudget(limits), limits.files), expired]);
	} catch {
		return { inGit: false, complete: false, incompleteReason: "workspace observation failed" };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Serialises workspace observations and remembers whether the last one can
 * still describe the workspace.
 *
 * Observations run one at a time, so an older one cannot overwrite a newer
 * one. A request joins an observation that is still waiting to start, never
 * one already running, which may have read files before the request.
 */
export class WorkspaceObserver {
	private readonly compute: (cwd: string) => Promise<Fingerprint>;
	private epoch = 0;
	private mutations = 0;
	private last: { cwd: string; mutations: number; fp: Fingerprint } | undefined;
	private tail: Promise<unknown> = Promise.resolve();
	private waiting: { cwd: string; promise: Promise<Fingerprint> } | undefined;

	constructor(compute: (cwd: string) => Promise<Fingerprint>) {
		this.compute = compute;
	}

	/** Something may have changed the workspace: the last observation no longer counts as live. */
	markMutation(): void {
		this.mutations++;
	}

	observe(cwd: string): Promise<Fingerprint> {
		if (this.waiting?.cwd === cwd) return this.waiting.promise;
		const requestedIn = this.epoch;
		const promise: Promise<Fingerprint> = this.tail.then(async () => {
			if (this.waiting?.promise === promise) this.waiting = undefined;
			const seen = this.mutations;
			const fp = await this.compute(cwd);
			if (this.epoch === requestedIn) this.last = { cwd, mutations: seen, fp };
			return fp;
		});
		this.waiting = { cwd, promise };
		this.tail = promise.catch(() => {});
		return promise;
	}

	/** The last observation, or undefined when something may have changed since. */
	live(cwd: string): Fingerprint | undefined {
		return this.last && this.last.cwd === cwd && this.last.mutations === this.mutations ? this.last.fp : undefined;
	}

	/** Forget everything; results of observations already requested are not kept. */
	reset(): void {
		this.epoch++;
		this.last = undefined;
		this.waiting = undefined;
	}
}

// ---------------------------------------------------------------------------
// Metadata minimisation
// ---------------------------------------------------------------------------

const SCOPE_CAP = 16;
export const NOTE_CAP = 200;

/** Resolve a path against the repository; only existing paths inside it get a relative form. */
function repoPath(p: string, cwd: string, repo: string): { rel?: string; outside: boolean } {
	const abs = path.resolve(cwd, p);
	try {
		const root = fs.realpathSync(repo);
		const real = fs.realpathSync(abs);
		return isInside(root, real) ? { rel: path.relative(root, real) || ".", outside: false } : { outside: true };
	} catch {
		// Does not exist: never stored. Still report an explicit path that leads elsewhere.
		const explicit = path.isAbsolute(p) || p.split("/").includes("..");
		return { outside: explicit && !isInside(repo, abs) };
	}
}

/**
 * Paths named by a command. Only arguments that are existing paths inside the
 * repository are returned (repository-relative), so URLs, headers, tokens and
 * other arguments cannot end up in stored metadata.
 */
export function scopeOfCommand(command: string, cwd: string, repo: string | undefined): { scope: string[]; outside: boolean } {
	const found = new Set<string>();
	let outside = false;
	if (repo) {
		for (const c of scanShell(command).commands) {
			for (const arg of resolveProgram(c.words)?.args ?? []) {
				const value = arg.startsWith("-") ? arg.slice(arg.indexOf("=") + 1 || arg.length) : arg;
				if (value.startsWith("~/")) outside = true;
				if (!/[/.]/.test(value) || value.includes("://") || value.includes("\0") || value.startsWith("~")) continue;
				if (value === "/dev/null") continue;
				const r = repoPath(value.replace(/\/\.\.\.$/, "") || ".", cwd, repo);
				if (r.outside) outside = true;
				else if (r.rel !== undefined) found.add(r.rel);
			}
		}
	}
	const narrowed = found.size > 0 && found.size <= SCOPE_CAP && !found.has(".");
	return { scope: narrowed ? [...found] : ["*"], outside };
}

/** Validate model-supplied scope paths the same way. */
export function validateScope(
	paths: readonly string[] | undefined,
	cwd: string,
	repo: string | undefined,
): { scope: string[]; rejected: number } {
	const found = new Set<string>();
	let rejected = 0;
	for (const p of paths ?? []) {
		const rel = repo && !p.includes("\0") && !p.includes("://") ? repoPath(p, cwd, repo).rel : undefined;
		if (rel === undefined || found.size >= SCOPE_CAP) rejected++;
		else found.add(rel);
	}
	return { scope: found.size > 0 && !found.has(".") ? [...found] : ["*"], rejected };
}

/** One line without control characters, for display. */
export function displayText(text: string, max: number): string {
	const s = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();
	return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * Reduce a model-written note before it is stored. Pattern-based redaction
 * cannot recognise every secret; the tool description also asks for none.
 */
export function sanitizeNote(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const s = displayText(text, 2000)
		.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url]")
		.replace(/\b(bearer|basic)\s+[^\s,;]+/gi, "$1 [redacted]")
		.replace(
			/([\w-]*(?:authorization|token|secret|passw(?:or)?d|api[_-]?key|credential|cookie|private[_-]?key)[\w-]*)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi,
			"$1=[redacted]",
		)
		.replace(/\b(?:(?:sk|pk|rk|ghp|gho|ghs|github_pat|glpat|xox[abprs])[-_][A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{12,})/g, "[redacted]")
		.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
		.replace(/[A-Za-z0-9_+=-]{24,}/g, (m) => (/\d/.test(m) ? "[redacted]" : m));
	return displayText(s, NOTE_CAP) || undefined;
}

/** Error code only: messages can contain paths. */
export function errorCode(err: unknown): string {
	const code = errno(err);
	return /^[A-Z][A-Z0-9_]{1,30}$/.test(code) ? code : "error";
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/*
 * Each workspace has a directory of small append-only segment files. A segment
 * belongs to the one extension instance that created it (exclusive create), so
 * concurrent sessions and subagents never write the same file. There is no
 * shared file to rotate, hence no lock to steal and no append to lose.
 *
 *   <time>-<pid>-<random>.open.jsonl   owner may still append
 *   <time>-<pid>-<random>.jsonl        closed by its owner
 *
 * Retention deletes whole segments, oldest first, when a segment is created.
 * It never touches an open segment whose process is alive.
 */
export const MAX_RECORDS = 500;
export const MAX_STORE_BYTES = 512 * 1024;
export const MAX_SEGMENTS = 100;
export const SEGMENT_RECORDS = 100;
export const SEGMENT_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 8 * 1024;
const SEGMENT_NAME = /^[0-9a-z]{8,12}-(\d{1,10})-[0-9a-f]{8}(\.open)?\.jsonl$/;

/** Workspace directory name: readable basename + short hash of the full cwd. */
export function workspaceKey(cwd: string): string {
	const base = path.basename(cwd) || "root";
	const safe = base.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40);
	return `${safe}-${createHash("sha256").update(cwd).digest("hex").slice(0, 8)}`;
}

/** False only when the process certainly does not exist. */
function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return errno(err) !== "ESRCH";
	}
}

/** Read a small regular file; undefined when it is missing, special, too large or unreadable. */
function readSegment(file: string): string | undefined {
	let fd: number | undefined;
	try {
		if (!fs.lstatSync(file).isFile()) return undefined;
		fd = fs.openSync(file, SAFE_READ_FLAGS);
		const st = fs.fstatSync(fd);
		if (!st.isFile() || st.size > 2 * SEGMENT_BYTES) return undefined;
		return fs.readFileSync(fd, "utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

/** Segment names, oldest first. Throws when the directory exists but cannot be read. */
function listSegments(dir: string): string[] {
	try {
		return fs.readdirSync(dir).filter((n) => SEGMENT_NAME.test(n)).sort();
	} catch (err) {
		if (errno(err) === "ENOENT") return [];
		throw err;
	}
}

const countLines = (text: string): number => text.split("\n").filter((l) => l.length > 0).length;

/** Delete the oldest deletable segments until a new full segment fits within the limits. */
function pruneSegments(dir: string): void {
	const segments = listSegments(dir).map((name) => {
		const m = SEGMENT_NAME.exec(name) as RegExpExecArray;
		const file = path.join(dir, name);
		let bytes = 0;
		try {
			bytes = fs.lstatSync(file).size;
		} catch {
			// Removed or renamed meanwhile.
		}
		return { file, bytes, records: countLines(readSegment(file) ?? ""), deletable: !m[2] || !processAlive(Number(m[1])) };
	});
	let records = segments.reduce((n, s) => n + s.records, 0);
	let bytes = segments.reduce((n, s) => n + s.bytes, 0);
	let count = segments.length;
	for (const s of segments) {
		if (records <= MAX_RECORDS - SEGMENT_RECORDS && bytes <= MAX_STORE_BYTES - SEGMENT_BYTES && count < MAX_SEGMENTS) return;
		if (!s.deletable) continue;
		try {
			fs.unlinkSync(s.file);
		} catch (err) {
			if (errno(err) !== "ENOENT") continue;
		}
		records -= s.records;
		bytes -= s.bytes;
		count--;
	}
}

/** Append side of the store: one instance owns at most one open segment. */
export class EvidenceStore {
	readonly dir: string;
	private current: { file: string; bytes: number; records: number } | undefined;

	constructor(dir: string) {
		this.dir = dir;
	}

	/** Append one record. Throws when it was not stored. */
	append(rec: EvidenceRecord): void {
		const line = Buffer.from(`${JSON.stringify(rec)}\n`, "utf8");
		if (line.length > MAX_RECORD_BYTES) throw Object.assign(new Error("record too large"), { code: "RECORD_TOO_LARGE" });
		if (this.current && (this.current.bytes + line.length > SEGMENT_BYTES || this.current.records >= SEGMENT_RECORDS)) this.close();
		const segment = (this.current ??= this.createSegment());
		try {
			fs.appendFileSync(segment.file, line, { mode: 0o600 });
		} catch (err) {
			// A partial line may have been written: never append after it.
			this.close();
			throw err;
		}
		segment.bytes += line.length;
		segment.records++;
	}

	/** Mark the owned segment closed so that retention may remove it later. */
	close(): void {
		const segment = this.current;
		this.current = undefined;
		if (!segment) return;
		try {
			fs.renameSync(segment.file, segment.file.replace(/\.open\.jsonl$/, ".jsonl"));
		} catch {
			// Stays open until this process ends; it is readable either way.
		}
	}

	private createSegment(): { file: string; bytes: number; records: number } {
		fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		pruneSegments(this.dir);
		const name = `${Date.now().toString(36)}-${process.pid}-${randomBytes(4).toString("hex")}.open.jsonl`;
		const file = path.join(this.dir, name);
		fs.closeSync(fs.openSync(file, "wx", 0o600));
		return { file, bytes: 0, records: 0 };
	}
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): string | undefined => (typeof v === "string" ? displayText(v, max) : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function parseFingerprint(v: unknown): Fingerprint {
	if (!isObject(v)) return { inGit: false, complete: false };
	return {
		inGit: v.inGit === true,
		complete: v.complete === true,
		incompleteReason: str(v.incompleteReason, 80),
		repo: typeof v.repo === "string" ? v.repo : undefined,
		head: str(v.head, 80),
		branch: str(v.branch, 200),
		manifestsHash: str(v.manifestsHash, 80),
		dirtyCount: num(v.dirtyCount),
		dirtyHash: str(v.dirtyHash, 80),
	};
}

/** Validate one stored line; undefined when it is not a usable record. */
export function parseRecord(line: string): EvidenceRecord | undefined {
	let r: unknown;
	try {
		r = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (!isObject(r)) return undefined;
	const { id, ts, cwd, status, source } = r;
	if (typeof id !== "string" || typeof ts !== "string" || Number.isNaN(Date.parse(ts)) || typeof cwd !== "string") return undefined;
	if (typeof status !== "string" || !STATUS_SET.has(status)) return undefined;
	if (source !== "tool_result" && source !== "tool_execution_end" && source !== "tool") return undefined;
	const semantics = r.checkSemantics;
	const outcome = r.processOutcome;
	return {
		v: num(r.v) ?? 0,
		id: displayText(id, 64),
		ts: new Date(ts).toISOString(),
		sessionId: str(r.sessionId, 128),
		repo: typeof r.repo === "string" ? r.repo : undefined,
		cwd,
		category: typeof r.category === "string" && CATEGORY_SET.has(r.category) ? r.category : "other",
		// Version 1 stored the raw first line: reduce it on the way in.
		command: typeof r.command === "string" ? ((num(r.v) ?? 0) < 2 ? commandIdentity(r.command) : displayText(r.command, 80)) : undefined,
		scope: Array.isArray(r.scope) ? r.scope.filter((s): s is string => typeof s === "string").slice(0, SCOPE_CAP) : ["*"],
		startedAt: num(r.startedAt),
		endedAt: num(r.endedAt),
		durationMs: num(r.durationMs),
		exitCode: num(r.exitCode) ?? null,
		processOutcome: outcome === "zero" || outcome === "nonzero" || outcome === "missing" || outcome === "aborted" ? outcome : undefined,
		checkSemantics: semantics === "enforcing" || semantics === "informational" || semantics === "unknown" ? semantics : undefined,
		interrupted: r.interrupted === true,
		truncated: r.truncated === true,
		changedDuring: typeof r.changedDuring === "boolean" ? r.changedDuring : null,
		fingerprint: parseFingerprint(r.fingerprint),
		status: status as VerificationStatus,
		source,
		uncertainty: str(r.uncertainty, NOTE_CAP),
	};
}

export interface StoredRecords {
	/** Newest first. */
	records: EvidenceRecord[];
	/** Lines skipped because they are damaged or not records. */
	malformed: number;
	/** Segments (or the directory itself) that could not be read. */
	unreadable: number;
}

/** Read the newest `limit` records of all segments. Never throws. */
export function readRecent(dir: string, limit: number): StoredRecords {
	const out: StoredRecords = { records: [], malformed: 0, unreadable: 0 };
	let names: string[];
	try {
		names = listSegments(dir);
	} catch {
		return { ...out, unreadable: 1 };
	}
	for (const name of names) {
		const file = path.join(dir, name);
		// The owner may have closed (renamed) the segment since it was listed.
		const text = readSegment(file) ?? readSegment(file.replace(/\.open\.jsonl$/, ".jsonl"));
		if (text === undefined) {
			out.unreadable++;
			continue;
		}
		for (const line of text.split("\n")) {
			if (line.length === 0) continue;
			const rec = parseRecord(line);
			if (rec) out.records.push(rec);
			else out.malformed++;
		}
	}
	// Later lines first for equal timestamps: reverse, then a stable sort.
	out.records.reverse().sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
	out.records.length = Math.min(out.records.length, limit);
	return out;
}

/** Short stable id for a record. */
export function newId(): string {
	return `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}
