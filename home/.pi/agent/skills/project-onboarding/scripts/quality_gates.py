#!/usr/bin/env python3
"""Static, read-only discovery of a repository's verification procedures (quality gates).

Usage:
  python3 -I quality_gates.py --repo PATH [--json] [--details]
                              [--changed-files PATH... | --changed-files-from0 FILE|-]
                              [--risk TIER] [--no-limit]

Nothing in the repository is executed: CI files, build files and manifests are
parsed as data (YAML with yaml.safe_load, TOML/JSON/XML with the standard library,
Makefiles and justfiles by line). Commands are reported, never run. Static
detection is evidence of what is configured, not proof that it works or passes.
"""
from __future__ import annotations

import argparse
import configparser
import fnmatch
import json
import os
import re
import stat
import sys
import time
import tomllib
import xml.etree.ElementTree as ET

try:
    import yaml  # system PyYAML; only safe loading is used
    _YAML_LOADER = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
except ImportError:  # YAML sources are then reported as unparsed
    yaml = None

SCHEMA_VERSION = "1.1"
MAX_FILE_BYTES = 1_000_000
MAX_SOURCE_SCAN_BYTES = 40_000_000
MAX_FILES = 60_000
MAX_DEPTH = 12
TIME_BUDGET = 25.0
LIST_CAP = 60
SNIPPET = 240

SKIP_DIRS = {
    ".git", ".hg", ".svn", "node_modules", "vendor", "third_party", "third-party", ".venv", "venv", "env",
    "__pycache__", ".tox", ".nox", ".mypy_cache", ".pytest_cache", ".ruff_cache", "dist", "build", "out",
    "target", "bin", "obj", ".gradle", ".idea", ".vscode", "coverage", ".next", ".nuxt", ".svelte-kit",
    ".turbo", ".cache", ".dart_tool", ".pub-cache", "Pods", ".terraform", ".serena", ".pi", "bench-results",
}
# Fixture-like directories hold test data, not project gates (override with --include-fixtures).
FIXTURE_DIRS = {"testdata", "fixtures", "__fixtures__", "test-fixtures", "test_fixtures", "__snapshots__", "golden"}
SECRET_FILES = [".env", ".env.*", "*.env", "*.pem", "*.key", "*.p12", "*.pfx", "*.keystore", "*.jks", "id_rsa*",
                "id_ed25519*", "credentials*", "secrets.*", "*.secret", "*.secrets", ".npmrc", ".pypirc", ".netrc",
                "*.tfvars", "*.tfstate*"]
SECRET_EXEMPT_PREFIXES = (".github/workflows/",)  # workflows reference secrets by name; they hold no values

CATEGORIES = [
    "formatting", "compilation", "type_checking", "static_analysis", "linting", "unit_testing",
    "integration_testing", "end_to_end_testing", "regression_testing", "contract_testing", "race_detection",
    "concurrency_testing", "property_based_testing", "fuzz_testing", "dependency_validation",
    "dependency_vulnerability", "secret_scanning", "migration_verification", "api_schema_compatibility",
    "generated_code_consistency", "infrastructure_validation", "documentation_validation", "performance",
    "business_correctness", "project_specific_check", "build", "aggregate",
]


# --------------------------------------------------------------------------- utilities

class Budget(Exception):
    pass


_SECRET_TEXT = [
    (re.compile(r"(//)[^/@\s:]+:[^/@\s]+@"), r"\1***:***@"),
    (re.compile(r"(?i)\b(token|password|passwd|secret|api[_-]?key|auth)(\s*[=:]\s*)(?!\$)[^\s'\"]+"), r"\1\2***"),
    (re.compile(r"(?i)(bearer\s+)(?!\$)[A-Za-z0-9._\-]+"), r"\1***"),
]


def redact(s: str) -> str:
    for rx, rep in _SECRET_TEXT:
        s = rx.sub(rep, s)
    return s


def clip(s: str, n: int = SNIPPET) -> str:
    s = redact(" ".join(str(s).split()))
    return s if len(s) <= n else s[: n - 1] + "…"


class Repo:
    def __init__(self, root: str, excludes=(), include_fixtures=False):
        self.excludes = [e.strip("/") for e in excludes]
        self.include_fixtures = include_fixtures
        self.excluded_dirs: list[str] = []
        self.root = os.path.realpath(root)
        if not os.path.isdir(self.root):
            raise SystemExit(f"not a directory: {root}")
        self.t0 = time.monotonic()
        self.files: list[str] = []
        self.truncated = False
        self.skipped_secret = 0
        self.symlinks_skipped = 0
        self.special_skipped = 0  # FIFOs, sockets, devices: never opened
        self.depth_skipped = 0  # directories below MAX_DEPTH
        self.unread: dict[str, str] = {}  # files that exist but could not be read, with the reason
        self.scan_bytes = 0
        self._walk()
        self.fileset = set(self.files)

    def check_time(self):
        if time.monotonic() - self.t0 > TIME_BUDGET:
            raise Budget("time budget exceeded")

    def _walk(self):
        for dirpath, dirnames, filenames in os.walk(self.root, followlinks=False):
            rel_dir = os.path.relpath(dirpath, self.root)
            depth = 0 if rel_dir == "." else rel_dir.count(os.sep) + 1
            keep = []
            for dn in sorted(dirnames):
                rel_dn = dn if rel_dir == "." else f"{rel_dir}/{dn}".replace(os.sep, "/")
                if dn in SKIP_DIRS or (dn.startswith(".") and dn not in (
                        ".github", ".gitlab", ".circleci", ".buildkite", ".husky", ".config", ".ci")):
                    continue
                if depth >= MAX_DEPTH:
                    self.depth_skipped += 1
                    continue
                if (not self.include_fixtures and dn in FIXTURE_DIRS) or any(
                        fnmatch.fnmatch(rel_dn, e) or rel_dn == e for e in self.excludes):
                    if len(self.excluded_dirs) < 200:
                        self.excluded_dirs.append(rel_dn)
                    continue
                keep.append(dn)
            dirnames[:] = keep
            for f in sorted(filenames):
                p = os.path.join(dirpath, f)
                try:
                    mode = os.lstat(p).st_mode
                except OSError:
                    continue  # removed during the walk
                if stat.S_ISLNK(mode):
                    self.symlinks_skipped += 1
                    continue
                if not stat.S_ISREG(mode):
                    self.special_skipped += 1
                    continue
                rel = os.path.normpath(os.path.join(rel_dir, f)) if rel_dir != "." else f
                self.files.append(rel.replace(os.sep, "/"))
                if len(self.files) >= MAX_FILES:
                    self.truncated = True
                    return
            if time.monotonic() - self.t0 > TIME_BUDGET / 2:
                self.truncated = True
                return

    def is_secret(self, rel: str) -> bool:
        if rel.startswith(SECRET_EXEMPT_PREFIXES):
            return False
        base = rel.rsplit("/", 1)[-1].lower()
        return any(fnmatch.fnmatch(base, pat) for pat in SECRET_FILES)

    def read(self, rel: str, limit: int = MAX_FILE_BYTES) -> str | None:
        """Read a regular repository file as text: contained, no symlinks, no secret files, size-capped.

        The type is checked on the open descriptor. O_NONBLOCK keeps the open itself from
        hanging if the path was replaced by a FIFO after the walk.
        """
        if self.is_secret(rel):
            self.skipped_secret += 1
            return None
        full = os.path.join(self.root, rel)
        p = os.path.realpath(full)
        if not (p == self.root or p.startswith(self.root + os.sep)) or os.path.islink(full):
            return None
        flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
        fd = None
        try:
            if not stat.S_ISREG(os.lstat(p).st_mode):
                self.unread[rel] = "not a regular file"
                return None
            fd = os.open(p, flags)
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                self.unread[rel] = "not a regular file"
                return None
            with os.fdopen(fd, "rb") as fh:
                fd = None  # closed by the file object
                data = fh.read(limit + 1)
        except (FileNotFoundError, NotADirectoryError):
            return None
        except OSError as e:
            self.unread[rel] = f"read error ({type(e).__name__})"
            return None
        finally:
            if fd is not None:
                os.close(fd)
        if len(data) > limit:
            self.unread[rel] = f"larger than {limit} bytes"
            return None
        self.scan_bytes += len(data)
        return data.decode("utf-8", "replace")

    def glob(self, *patterns: str) -> list[str]:
        out = []
        for f in self.files:
            base = f.rsplit("/", 1)[-1]
            if any(fnmatch.fnmatch(base, p) or fnmatch.fnmatch(f, p) for p in patterns):
                out.append(f)
        return out


def d(rel: str) -> str:
    """Directory of a repo-relative path ('.' for the root)."""
    return rel.rsplit("/", 1)[0] if "/" in rel else "."


def joinp(a: str, b: str) -> str:
    if not b or b == ".":
        return a
    p = os.path.normpath(os.path.join(a, b)).replace(os.sep, "/")
    return "." if p in ("", ".") else p


def line_of(text: str, needle: str) -> int | None:
    if not needle:
        return None
    i = text.find(needle)
    return text.count("\n", 0, i) + 1 if i >= 0 else None


# --------------------------------------------------------------------------- command classification

_RULES = [  # (regex on a command, categories, ecosystem)
    (r"\bgofmt\b|\bgoimports\b|\bgofumpt\b", ["formatting"], "go"),
    (r"\bgo\s+vet\b", ["static_analysis"], "go"),
    (r"\bgo\s+build\b", ["compilation"], "go"),
    (r"\bgo\s+test\b.*-race\b|\b-race\b.*\bgo\s+test\b", ["race_detection"], "go"),
    (r"\bgo\s+test\b.*-fuzz\b", ["fuzz_testing"], "go"),
    (r"\bgo\s+test\b.*-bench\b", ["performance"], "go"),
    (r"\bgo\s+test\b", ["unit_testing"], "go"),
    (r"\bgo\s+generate\b", ["generated_code_consistency"], "go"),
    (r"\bgo\s+mod\s+(verify|tidy)\b", ["dependency_validation"], "go"),
    (r"\bgolangci-lint\b|\brevive\b", ["linting", "static_analysis"], "go"),
    (r"\bstaticcheck\b", ["static_analysis"], "go"),
    (r"\bgovulncheck\b", ["dependency_vulnerability"], "go"),
    (r"\bgosec\b", ["static_analysis"], "go"),
    (r"\bprettier\b.*(--check|-c\b)|\bdprint\s+check\b", ["formatting"], "javascript"),
    (r"\beslint\b|\bbiome\s+(check|lint)\b|\boxlint\b|\bstylelint\b|\bnext\s+lint\b", ["linting"], "javascript"),
    (r"\btsc\b(?!.*--watch)", ["type_checking"], "typescript"),
    (r"\bvue-tsc\b|\bsvelte-check\b", ["type_checking"], "typescript"),
    (r"\b(jest|vitest|mocha|ava|tap)\b(?!.*--watch)", ["unit_testing"], "javascript"),
    (r"\bplaywright\s+test\b|\bcypress\s+run\b|\bwdio\b", ["end_to_end_testing"], "javascript"),
    (r"\b(npm|pnpm|yarn)\s+audit\b|\bosv-scanner\b|\bsnyk\s+test\b|\btrivy\b|\bgrype\b", ["dependency_vulnerability"], None),
    (r"\b(npm\s+ci|pnpm\s+install\s+--frozen-lockfile|yarn\s+install\s+--(frozen-lockfile|immutable))\b", ["dependency_validation"], "javascript"),
    (r"\b(pytest|py\.test)\b|\bpython\d?\s+-m\s+(pytest|unittest)\b", ["unit_testing"], "python"),
    (r"\bmypy\b|\bpyright\b|\bpytype\b|\bbasedpyright\b", ["type_checking"], "python"),
    (r"\bruff\s+format\b.*--check|\bblack\b.*--check|\bisort\b.*--check", ["formatting"], "python"),
    (r"\bruff(\s+check)?\b(?!\s+format)|\bflake8\b|\bpylint\b", ["linting"], "python"),
    (r"\bbandit\b", ["static_analysis"], "python"),
    (r"\bpip-audit\b|\bsafety\s+(check|scan)\b", ["dependency_vulnerability"], "python"),
    (r"\bpip\s+check\b|\buv\s+lock\s+--check\b|\bpoetry\s+check\b", ["dependency_validation"], "python"),
    (r"\bcargo\s+fmt\b", ["formatting"], "rust"),
    (r"\bcargo\s+clippy\b", ["linting", "static_analysis"], "rust"),
    (r"\bcargo\s+(build|check)\b", ["compilation"], "rust"),
    (r"\bcargo\s+(test|nextest)\b", ["unit_testing"], "rust"),
    (r"\bcargo\s+(audit|deny)\b", ["dependency_vulnerability", "dependency_validation"], "rust"),
    (r"\bcargo\s+fuzz\b", ["fuzz_testing"], "rust"),
    (r"\bcargo\s+bench\b", ["performance"], "rust"),
    (r"\bcargo\s+miri\b", ["concurrency_testing"], "rust"),
    (r"\b(mvn|mvnw)\b.*\b(verify|install)\b", ["aggregate", "unit_testing", "integration_testing"], "java"),
    (r"\b(mvn|mvnw)\b.*\btest\b", ["unit_testing"], "java"),
    (r"\b(mvn|mvnw)\b.*\b(compile|package)\b", ["compilation"], "java"),
    (r"\b(gradle|gradlew)\b.*\bcheck\b", ["aggregate"], "java"),
    (r"\b(gradle|gradlew)\b.*\btest\b", ["unit_testing"], "java"),
    (r"\b(gradle|gradlew)\b.*\b(build|assemble)\b", ["compilation"], "java"),
    (r"\bdotnet\s+format\b", ["formatting"], "dotnet"),
    (r"\bdotnet\s+build\b", ["compilation"], "dotnet"),
    (r"\bdotnet\s+test\b", ["unit_testing"], "dotnet"),
    (r"\bdotnet\s+list\b.*--vulnerable", ["dependency_vulnerability"], "dotnet"),
    (r"\b(dart|flutter)\s+format\b", ["formatting"], "dart"),
    (r"\b(dart|flutter)\s+analyze\b", ["static_analysis", "linting"], "dart"),
    (r"\bflutter\s+test\s+integration_test\b", ["end_to_end_testing"], "dart"),
    (r"\b(dart|flutter)\s+test\b", ["unit_testing"], "dart"),
    (r"\bbuild_runner\b", ["generated_code_consistency"], "dart"),
    (r"\bphpunit\b|\bpest\b", ["unit_testing"], "php"),
    (r"\bphpstan\b|\bpsalm\b", ["static_analysis", "type_checking"], "php"),
    (r"\bphp-cs-fixer\b|\bphpcs\b", ["formatting", "linting"], "php"),
    (r"\bcomposer\s+(validate|audit)\b", ["dependency_validation"], "php"),
    (r"\bgitleaks\b|\btrufflehog\b|\bdetect-secrets\b|\bggshield\b", ["secret_scanning"], None),
    (r"\bterraform\s+(validate|fmt)\b|\btofu\s+(validate|fmt)\b|\btflint\b|\bcheckov\b|\btfsec\b", ["infrastructure_validation"], "terraform"),
    (r"\bhelm\s+(lint|template)\b|\bkubeconform\b|\bkubeval\b|\bkube-linter\b|\bconftest\b", ["infrastructure_validation"], "kubernetes"),
    (r"\bhadolint\b", ["infrastructure_validation", "linting"], "docker"),
    (r"\bactionlint\b", ["infrastructure_validation"], None),
    (r"\bbuf\s+breaking\b|\boasdiff\b|\bopenapi-diff\b|\bgraphql-inspector\b", ["api_schema_compatibility"], None),
    (r"\bbuf\s+(lint|format)\b|\bspectral\s+lint\b|\bredocly\s+lint\b", ["linting", "api_schema_compatibility"], None),
    (r"\bbuf\s+generate\b|\bsqlc\s+(generate|diff|vet)\b|\bopenapi-generator\b|\bprotoc\b|\boapi-codegen\b", ["generated_code_consistency"], None),
    (r"\bgit\s+diff\b.*--exit-code|\bgit\s+status\b.*--porcelain", ["generated_code_consistency"], None),
    (r"\b(migrate|goose|atlas|flyway|liquibase|alembic|sqlx\s+migrate|prisma\s+migrate|dbmate)\b", ["migration_verification"], None),
    (r"\bpact\b|\bschemathesis\b|\bdredd\b", ["contract_testing"], None),
    (r"\bmarkdownlint\b|\bvale\b|\blychee\b|\bmarkdown-link-check\b|\bmkdocs\s+build\b.*--strict|\bcodespell\b", ["documentation_validation"], None),
    (r"\bk6\s+run\b|\blocust\b|\bhyperfine\b|--benchmark\b|\bpytest-benchmark\b", ["performance"], None),
    (r"\bpre-commit\s+run\b", ["aggregate"], None),
    (r"\bshellcheck\b", ["linting"], "shell"),
    (r"\byamllint\b", ["linting"], None),
    (r"\bsemgrep\b|\bcodeql\b|\bsonar-scanner\b", ["static_analysis"], None),
]
_RULES = [(re.compile(rx), cats, eco) for rx, cats, eco in _RULES]

# Name-based hints for project-defined targets/scripts (used only for project-defined names).
_NAME_HINTS = [
    (r"^(fmt|format|fmt-check|format-check|check-format|prettier)", ["formatting"]),
    (r"type-?check|^types?$|^tsc$|^mypy$", ["type_checking"]),
    (r"^lint|:lint$|-lint$|^clippy$", ["linting"]),
    (r"^vet$", ["static_analysis"]),
    (r"race", ["race_detection"]),
    (r"fuzz", ["fuzz_testing"]),
    (r"e2e|end-to-end|playwright|cypress", ["end_to_end_testing"]),
    (r"integration|^it$|:it$", ["integration_testing"]),
    (r"contract|pact", ["contract_testing"]),
    (r"bench|perf", ["performance"]),
    (r"audit|vuln|security", ["dependency_vulnerability"]),
    (r"secret", ["secret_scanning"]),
    (r"migrat", ["migration_verification"]),
    (r"generate|codegen|gen-check|check-gen", ["generated_code_consistency"]),
    (r"^(test|tests|unit|test:unit|unit-test|unit_tests?|test-unit|test-all|test:all)$", ["unit_testing"]),
    (r"^(check|ci|verify|validate|gate|all|precommit|pre-commit)$", ["aggregate"]),
    (r"^(build|compile)$", ["compilation"]),
    (r"docs?-?(check|lint)|linkcheck", ["documentation_validation"]),
    (r"licen[cs]e|sbom", ["dependency_validation"]),
]
_NAME_HINTS = [(re.compile(rx, re.I), cats) for rx, cats in _NAME_HINTS]

# A repository-specific verification step: a check/verify/validate/gate/guard verb or a --check style flag.
_PROJECT_CHECK = re.compile(r"\b(check|verify|validate|gate|guard|lint|audit)\b|--(check|verify|dry-run)\b|"
                            r"\b\w*(check|guard|verify|lint)\w*\b", re.I)

_SIDE_EFFECTS = [
    (r"\bdocker\s+(run|build|compose|push|pull)|\bdocker-compose\b|\bpodman\b|\bkind\s+create\b", "starts or builds containers"),
    (r"\b(push|publish|release|deploy|upload)\b", "may publish or deploy"),
    (r"\bkubectl\s+(apply|delete|create|rollout)|\bhelm\s+(install|upgrade|uninstall)|\bterraform\s+(apply|destroy)|\btofu\s+(apply|destroy)", "changes infrastructure state"),
    (r"\bmigrate\b.*\b(up|down|reset|apply)\b|\balembic\s+(upgrade|downgrade)|\bflyway\s+(migrate|clean)|\bprisma\s+migrate\s+(deploy|reset|dev)", "changes database state"),
    (r"\b(npm\s+(i|install|ci)|pnpm\s+install|yarn(\s+install)?\s*$|pip\s+install|uv\s+(sync|pip\s+install)|poetry\s+install|cargo\s+install|go\s+install|go\s+get|composer\s+install|bundle\s+install)\b", "installs dependencies (network; may run lifecycle scripts)"),
    (r"\b(curl|wget|http)\b", "network access"),
    (r"\brm\s+-[rf]+|\bgit\s+(clean|reset|checkout|push)\b", "deletes or rewrites files or history"),
    (r"\bgo\s+generate\b|\bbuf\s+generate\b|\bsqlc\s+generate\b|--fix\b|--write\b|\bgofmt\s+-w\b|\bfmt\b(?!.*(check|-l\b|--check))", "may rewrite source files"),
    (r"\bsudo\b", "requires elevated privileges"),
]
_SIDE_EFFECTS = [(re.compile(rx, re.I), txt) for rx, txt in _SIDE_EFFECTS]
_ENV_REF = re.compile(r"\$\{?([A-Z][A-Z0-9_]{2,})\}?")
_GHA_EXPR = re.compile(r"\$\{\{(.*?)\}\}", re.S)
# A quoted string (skipped), or a named entry of the secrets, vars or env context: secrets.NAME, secrets['NAME'].
_GHA_REF = re.compile(r"'(?:[^']|'')*'|(?<![\w.\-])(secrets|vars|env)(?:\.([A-Za-z0-9_]+)|\[\s*'([A-Za-z0-9_]+)'\s*\])")
_SERVICE_ENV = re.compile(r"(DATABASE|POSTGRES|PG|MYSQL|MONGO|REDIS|KAFKA|RABBIT|AMQP|ELASTIC|S3|AWS|GCP|AZURE|NATS|DOCKER)")


def classify(cmd: str, name: str | None = None) -> tuple[list[str], set[str]]:
    cats, ecos = [], set()
    for rx, cs, eco in _RULES:
        if rx.search(cmd):
            for c in cs:
                if c not in cats:
                    cats.append(c)
            if eco:
                ecos.add(eco)
    if name:
        for rx, cs in _NAME_HINTS:
            if rx.search(name):
                for c in cs:
                    if c not in cats:
                        cats.append(c)
    if "unit_testing" in cats and re.search(r"integration|\bit\b|-tags[= ]+\S*integration", cmd + " " + (name or ""), re.I):
        cats = list(dict.fromkeys("integration_testing" if c == "unit_testing" else c for c in cats))
    if not cats and _PROJECT_CHECK.search(cmd):
        cats = ["project_specific_check"]
    return cats, ecos


def side_effects(cmd: str) -> list[str]:
    return [txt for rx, txt in _SIDE_EFFECTS if rx.search(cmd)]


def ci_refs(text: str) -> set[str]:
    """Names such as secrets.TOKEN referenced in ${{ }} expressions. Nothing else of the expression is returned."""
    return {f"{m.group(1)}.{m.group(2) or m.group(3)}"
            for expr in _GHA_EXPR.findall(text) for m in _GHA_REF.finditer(expr) if m.group(1)}


def env_names(cmd: str) -> list[str]:
    return sorted(set(_ENV_REF.findall(cmd)) | ci_refs(cmd))


def declared_env(env) -> list[str]:
    """Names a workflow env mapping declares, plus the names its values reference. Never the values."""
    if not isinstance(env, dict):
        return []
    names = {str(k) for k in env}
    for value in env.values():
        if isinstance(value, str):
            names |= ci_refs(value)
    return sorted(names)


def dynamic_parts(cmd: str) -> list[str]:
    parts = []
    if _GHA_EXPR.search(cmd):
        parts.append("CI expression ${{ }} not evaluated")
    if re.search(r"\$\([^)]*\)|`[^`]+`", cmd):
        parts.append("command substitution or Make variable not evaluated")
    if re.search(r"\$\{?[A-Za-z_]", cmd.replace("${{", "")):
        parts.append("environment or build variable not resolved")
    return parts


# --------------------------------------------------------------------------- inventory

class Inventory:
    def __init__(self, repo: Repo):
        self.repo = repo
        self.gates: dict[str, dict] = {}
        self.deps: list[dict] = []
        self.workspaces: list[dict] = []
        self.ecosystems: set[str] = set()
        self.unresolved: list[dict] = []
        self.limitations: list[str] = []
        self.parsed_sources: set[str] = set()
        self.invocations: list[tuple[str, str, str, str]] = []  # (gate_id, kind, target, cwd)
        self.ci_toolchains: dict[str, list[str]] = {}

    def add(self, gid: str, *, name: str, classification: str, source: str, cwd: str = ".",
            command: str | None = None, categories=None, ecosystem=None, key=None, line=None,
            in_ci=False, conditions=None, env=None, services=None, prerequisites=None,
            effects=None, confidence="high", evidence=None, local="yes") -> str | None:
        cats = list(categories or [])
        if not cats and command:
            cats, ecos = classify(command, name)
            ecosystem = ecosystem or (sorted(ecos)[0] if ecos else None)
        if not cats:
            return None
        base, n = gid, 2
        while gid in self.gates:
            gid = f"{base}#{n}"
            n += 1
        cmd = clip(command, 400) if command else None
        dyn = dynamic_parts(command or "")
        eff = list(dict.fromkeys((effects or []) + side_effects(command or "")))
        envs = sorted(set((env or []) + env_names(command or "")))
        if local == "yes" and any(e.startswith(("GITHUB_", "RUNNER_", "CI_", "secrets.", "vars.")) for e in env_names(command or "")):
            local = "unknown (uses CI runner variables or secrets)"
        svc = sorted(set(services or []))
        if any(_SERVICE_ENV.search(e) for e in envs) and not svc:
            svc = ["possibly external services (inferred from environment variable names)"]
        self.gates[gid] = {
            "id": gid, "name": name, "classification": classification, "categories": cats,
            "ecosystem": ecosystem, "working_directory": cwd, "command": cmd,
            "source": {"file": source, "line": line, "key": key},
            "in_ci": in_ci, "ci_sources": [], "local_execution": local,
            "prerequisites": sorted(set(prerequisites or [])), "env_var_names": envs,
            "external_services": svc, "side_effects": eff,
            "isolation_required": bool(svc or any(k in " ".join(eff) for k in ("container", "database", "infrastructure", "deploy", "publish"))),
            "conditions": list(conditions or []) + dyn, "confidence": confidence,
            "evidence": [clip(x) for x in (evidence or [])][:12],
        }
        if cmd:
            for kind, rx in _INVOKE:
                for m in rx.finditer(command):
                    self.invocations.append((gid, kind, m.group("t"), joinp(cwd, m.groupdict().get("dir") or "")))
        return gid

    def dep(self, before: str, after: str, kind: str, source: str):
        self.deps.append({"before": before, "after": after, "kind": kind, "source": source})

    def unres(self, file: str, what: str):
        self.unresolved.append({"file": file, "issue": what})


_INVOKE = [
    ("make", re.compile(r"(?:\bmake|\$\(MAKE\)|\$\{MAKE\})(?:\s+-C\s+(?P<dir>\S+))?(?:\s+-\S+)*\s+(?P<t>[A-Za-z0-9_][\w.\-/]*)")),
    ("npm", re.compile(r"\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?P<t>test|lint|build|typecheck|format|check|e2e|[\w:.\-]+)(?=\s|$|;|&)")),
    ("task", re.compile(r"\btask\s+(?P<t>[\w:.\-]+)")),
    ("just", re.compile(r"\bjust\s+(?P<t>[\w\-]+)")),
    ("tox", re.compile(r"\btox\s+(?:-e|--env)\s+(?P<t>[\w,.\-]+)")),
    ("composer", re.compile(r"\bcomposer\s+(?:run-script|run)\s+(?P<t>[\w:.\-]+)")),
    ("hatch", re.compile(r"\bhatch\s+run\s+(?P<t>[\w:.\-]+)")),
    ("nox", re.compile(r"\bnox\s+-s\s+(?P<t>[\w\-]+)")),
]


def run_lines(script) -> list[str]:
    if isinstance(script, list):
        script = "\n".join(str(x) for x in script)
    if not isinstance(script, str):
        return []
    out, buf = [], ""
    for raw in script.splitlines():
        ln = raw.rstrip()
        if ln.endswith("\\"):
            buf += ln[:-1] + " "
            continue
        ln = (buf + ln).strip()
        buf = ""
        if ln and not ln.startswith("#"):
            out.append(ln)
    if buf.strip():
        out.append(buf.strip())
    return out


# --------------------------------------------------------------------------- CI collectors

_GHA_ACTIONS = [
    (r"golangci/golangci-lint-action", ["linting", "static_analysis"], "go"),
    (r"github/codeql-action/analyze", ["static_analysis"], None),
    (r"actions/dependency-review-action", ["dependency_vulnerability"], None),
    (r"gitleaks/gitleaks-action|trufflesecurity/trufflehog", ["secret_scanning"], None),
    (r"aquasecurity/trivy-action|anchore/scan-action|snyk/actions", ["dependency_vulnerability"], None),
    (r"hadolint/hadolint-action", ["infrastructure_validation", "linting"], "docker"),
    (r"pre-commit/action", ["aggregate"], None),
    (r"super-linter|reviewdog", ["linting"], None),
    (r"bufbuild/buf-(breaking|lint)-action|bufbuild/buf-action", ["api_schema_compatibility", "linting"], None),
    (r"ossf/scorecard-action", ["dependency_validation"], None),
    (r"returntocorp/semgrep-action|semgrep/semgrep-action", ["static_analysis"], None),
    (r"rhysd/actionlint|raven-actions/actionlint", ["infrastructure_validation"], None),
    (r"cypress-io/github-action", ["end_to_end_testing"], "javascript"),
]
_GHA_ACTIONS = [(re.compile(rx), c, e) for rx, c, e in _GHA_ACTIONS]


def yaml_load(inv: Inventory, rel: str):
    if yaml is None:
        inv.unres(rel, "PyYAML not available; YAML file not parsed")
        return None
    text = inv.repo.read(rel)
    if text is None:
        inv.unres(rel, "not read (size limit, secret-like name, or outside the repository)")
        return None
    try:
        data = yaml.load(text, Loader=_YAML_LOADER)
    except yaml.YAMLError as e:
        inv.unres(rel, f"YAML parse error: {str(e).splitlines()[0][:120]}")
        return None
    inv.parsed_sources.add(rel)
    return data, text


def collect_github(inv: Inventory):
    for rel in inv.repo.glob(".github/workflows/*.yml", ".github/workflows/*.yaml"):
        loaded = yaml_load(inv, rel)
        if not loaded:
            continue
        wf, text = loaded
        if not isinstance(wf, dict) or not isinstance(wf.get("jobs"), dict):
            inv.unres(rel, "no jobs mapping")
            continue
        wname = rel.rsplit("/", 1)[-1].rsplit(".", 1)[0]
        trig = wf.get("on", wf.get(True))
        triggers = sorted(trig) if isinstance(trig, dict) else ([trig] if isinstance(trig, str) else (trig or []))
        triggers = [str(t) for t in triggers]
        wf_env = declared_env(wf.get("env"))
        job_gates: dict[str, list[str]] = {}
        for jid, job in wf["jobs"].items():
            if not isinstance(job, dict):
                continue
            if job.get("uses"):
                inv.unres(rel, f"job {jid} calls reusable workflow {clip(job['uses'], 80)}; not followed")
                continue
            conds = []
            if job.get("if"):
                conds.append(f"job if: {clip(job['if'], 120)}")
            if isinstance(job.get("strategy"), dict) and job["strategy"].get("matrix"):
                conds.append("matrix job (values not expanded)")
            if job.get("environment"):
                conds.append(f"deployment environment: {clip(job['environment'], 60)}")
            services = []
            if isinstance(job.get("services"), dict):
                for sname, s in job["services"].items():
                    img = s.get("image") if isinstance(s, dict) else s
                    services.append(f"{sname} ({clip(img, 60)})")
            if job.get("container"):
                conds.append("runs inside a job container")
            jenv = wf_env + declared_env(job.get("env"))
            defaults = ((job.get("defaults") or {}).get("run") or {}) if isinstance(job.get("defaults"), dict) else {}
            jcwd = defaults.get("working-directory") or "."
            prereq = []
            ids, prev = [], None
            for i, step in enumerate(job.get("steps") or []):
                if not isinstance(step, dict):
                    continue
                uses = str(step.get("uses") or "")
                m = re.match(r"actions/setup-(\w+)@", uses)
                if m:
                    w = step.get("with") or {}
                    ver = next((str(v) for k, v in w.items() if k.endswith("-version")), "") if isinstance(w, dict) else ""
                    prereq.append(f"{m.group(1)} {ver}".strip())
                    continue
                sname = str(step.get("name") or uses or f"step {i + 1}")
                sconds = conds + ([f"step if: {clip(step['if'], 120)}"] if step.get("if") else [])
                senv = jenv + declared_env(step.get("env"))
                cwd = joinp(".", step.get("working-directory") or jcwd)
                gid = None
                if step.get("run"):
                    lines = run_lines(step["run"])
                    relevant = [ln for ln in lines if classify(ln)[0]]
                    if relevant:
                        cmd = " && ".join(relevant)
                        gid = inv.add(f"ci:{wname}:{jid}:{i + 1}", name=f"{wname} / {jid} / {sname}",
                                      classification="confirmed_ci", source=rel, cwd=cwd, command=cmd,
                                      line=line_of(text, relevant[0][:60]), key=f"jobs.{jid}.steps[{i}].run",
                                      in_ci=True, conditions=sconds, env=senv, services=services,
                                      prerequisites=prereq, evidence=lines, local="yes" if not _GHA_EXPR.search(cmd) else "unknown")
                        if gid:
                            inv.gates[gid]["ci_triggers"] = triggers
                elif uses:
                    for rx, cats, eco in _GHA_ACTIONS:
                        if rx.search(uses):
                            gid = inv.add(f"ci:{wname}:{jid}:{i + 1}", name=f"{wname} / {jid} / {sname}",
                                          classification="confirmed_ci", source=rel, cwd=cwd, command=None,
                                          categories=cats, ecosystem=eco, line=line_of(text, uses),
                                          key=f"jobs.{jid}.steps[{i}].uses", in_ci=True, conditions=sconds,
                                          env=senv, services=services, prerequisites=prereq,
                                          evidence=[f"uses: {uses}"], local="no (GitHub Action; no local command)")
                            break
                    if re.search(r"deploy|publish|release|push", uses, re.I):
                        inv.unres(rel, f"job {jid} step '{clip(sname, 60)}' uses {clip(uses, 60)} (deployment/publishing action)")
                if gid:
                    if prev:
                        inv.dep(prev, gid, "step order within CI job", rel)
                    prev = gid
                    ids.append(gid)
            job_gates[jid] = ids
        for jid, job in wf["jobs"].items():
            if not isinstance(job, dict):
                continue
            needs = job.get("needs") or []
            needs = [needs] if isinstance(needs, str) else needs
            for n in needs:
                if n not in wf["jobs"]:
                    inv.unres(rel, f"job {jid} needs unknown job {n}")
                    continue
                if job_gates.get(n) and job_gates.get(jid):
                    inv.dep(job_gates[n][-1], job_gates[jid][0], "CI job needs", rel)
        inv.limitations.append("Whether a CI check blocks merging depends on branch protection, which is not in the repository.") \
            if "branch protection" not in " ".join(inv.limitations) else None


_GL_RESERVED = {"stages", "variables", "default", "include", "workflow", "image", "services", "before_script",
                "after_script", "cache", "pages"}


def collect_gitlab(inv: Inventory):
    rel = ".gitlab-ci.yml"
    if rel not in inv.repo.fileset:
        return
    loaded = yaml_load(inv, rel)
    if not loaded:
        return
    cfg, text = loaded
    if not isinstance(cfg, dict):
        return
    if cfg.get("include"):
        inv.unres(rel, "include: entries are not followed (templates and remote files)")
    stages = cfg.get("stages") or ["build", "test", "deploy"]
    by_stage: dict[str, list[str]] = {}
    gvars = list(cfg["variables"].keys()) if isinstance(cfg.get("variables"), dict) else []
    for jname, job in cfg.items():
        if jname in _GL_RESERVED or not isinstance(job, dict) or str(jname).startswith("."):
            continue
        conds = []
        for k in ("rules", "only", "except", "when"):
            if job.get(k):
                conds.append(f"{k}: {clip(job[k], 120)}")
        if job.get("extends"):
            conds.append(f"extends {job['extends']} (template not merged)")
        if job.get("environment"):
            conds.append(f"deployment environment: {clip(job['environment'], 60)}")
        svcs = [clip(s if isinstance(s, str) else s.get("name", "?"), 60) for s in (job.get("services") or [])]
        lines = run_lines(job.get("script"))
        relevant = [ln for ln in lines if classify(ln)[0]]
        if not relevant:
            continue
        env = gvars + (list(job["variables"].keys()) if isinstance(job.get("variables"), dict) else [])
        gid = inv.add(f"ci:gitlab:{jname}", name=f"gitlab / {jname}", classification="confirmed_ci", source=rel,
                      command=" && ".join(relevant), line=line_of(text, f"{jname}:"), key=f"{jname}.script",
                      in_ci=True, conditions=conds, env=env, services=svcs, evidence=lines)
        if gid:
            by_stage.setdefault(str(job.get("stage", "test")), []).append(gid)
            for n in job.get("needs") or []:
                n = n.get("job") if isinstance(n, dict) else n
                inv.invocations.append((gid, "gitlab-needs", str(n), "."))
    prev = []
    for st in stages:
        cur = by_stage.get(str(st), [])
        for a in prev:
            for b in cur:
                inv.dep(a, b, "GitLab stage order", rel)
        prev = cur or prev


def note_other_ci(inv: Inventory):
    for pat, what in [("Jenkinsfile", "Jenkins"), (".circleci/config.yml", "CircleCI"), ("azure-pipelines.yml", "Azure Pipelines"),
                      ("bitbucket-pipelines.yml", "Bitbucket Pipelines"), (".travis.yml", "Travis CI"), (".drone.yml", "Drone"),
                      (".buildkite/pipeline.yml", "Buildkite"), ("cloudbuild.yaml", "Cloud Build")]:
        if pat in inv.repo.fileset:
            inv.unres(pat, f"{what} configuration present but not parsed")


# --------------------------------------------------------------------------- task runners

_MAKE_TARGET = re.compile(r"^([A-Za-z0-9_.\-/][^:=#\s]*(?:[ \t]+[^:=#\s]+)*)[ \t]*:(?![=:])[ \t]*([^#;]*)")


def collect_make(inv: Inventory):
    makefiles = [f for f in inv.repo.files if f.rsplit("/", 1)[-1] in ("Makefile", "makefile", "GNUmakefile")]
    for mk in makefiles:
        base = d(mk)
        seen, queue, targets, phony = set(), [mk], {}, set()
        while queue:
            rel = queue.pop(0)
            if rel in seen or len(seen) > 20:
                continue
            seen.add(rel)
            text = inv.repo.read(rel)
            if text is None:
                inv.unres(rel, "makefile not read")
                continue
            inv.parsed_sources.add(rel)
            cur = None
            for no, raw in enumerate(text.splitlines(), 1):
                if raw.startswith("\t"):
                    if cur:
                        cmd = raw.strip().lstrip("@-+").strip()
                        if cmd:
                            targets[cur]["recipe"].append(cmd)
                    continue
                line = raw.split("#", 1)[0].rstrip()
                m = re.match(r"^\s*-?s?include\s+(.+)$", line)
                if m:
                    for inc in m.group(1).split():
                        if "$" in inc or "*" in inc:
                            inv.unres(rel, f"include {clip(inc, 60)} uses variables or globs; not followed")
                        else:
                            queue.append(joinp(d(rel), inc))
                    cur = None
                    continue
                m = re.match(r"^\.PHONY\s*:\s*(.*)$", line)
                if m:
                    phony.update(m.group(1).split())
                    cur = None
                    continue
                m = _MAKE_TARGET.match(line)
                if m and not re.match(r"^\s*(export\s+)?[A-Za-z_][\w.]*\s*[:+?!]?=", line):
                    names = [n for n in m.group(1).split() if "%" not in n and not n.startswith(".")]
                    for n in names:
                        targets.setdefault(n, {"line": no, "file": rel, "prereq": [], "recipe": []})
                        targets[n]["prereq"] += [p for p in m.group(2).split() if "$" not in p]
                    cur = names[0] if names else None
                elif line.strip() and not raw.startswith(" "):
                    cur = None
        ids = {}
        for t, info in targets.items():
            recipe = " ; ".join(info["recipe"])
            cats, ecos = classify(recipe, t)
            if not cats:
                continue
            gid = inv.add(f"make:{base}:{t}" if base != "." else f"make:{t}", name=f"make {t}",
                          classification="confirmed_project", source=info["file"], cwd=base,
                          command=f"make {t}", categories=cats, ecosystem=sorted(ecos)[0] if ecos else None,
                          line=info["line"], key=f"target {t}", evidence=info["recipe"],
                          confidence="high" if "$" not in recipe else "medium",
                          conditions=(["recipe uses Make variables (not resolved)"] if "$" in recipe else []),
                          effects=side_effects(recipe))
            if gid:
                ids[t] = gid
                for other_kind, rx in _INVOKE:
                    for mm in rx.finditer(recipe):
                        inv.invocations.append((gid, other_kind, mm.group("t"), joinp(base, mm.groupdict().get("dir") or "")))
        for t, info in targets.items():
            for p in info["prereq"]:
                if t in ids and p in ids:
                    inv.dep(ids[p], ids[t], "Makefile prerequisite", info["file"])
                elif t in ids and p in phony and p not in targets:
                    inv.unres(info["file"], f"target {t} depends on undefined phony target {p}")
        if targets:
            inv.limitations.append("Makefiles are read as text: variables, conditionals, functions and generated rules are not evaluated.") \
                if not any(l.startswith("Makefiles") for l in inv.limitations) else None


def collect_taskfile(inv: Inventory):
    for rel in inv.repo.glob("Taskfile.yml", "Taskfile.yaml", "taskfile.yml", "taskfile.yaml"):
        loaded = yaml_load(inv, rel)
        if not loaded:
            continue
        cfg, text = loaded
        if not isinstance(cfg, dict) or not isinstance(cfg.get("tasks"), dict):
            continue
        if cfg.get("includes"):
            inv.unres(rel, "includes: not followed")
        ids = {}
        for name, task in cfg["tasks"].items():
            cmds, deps, tdir = [], [], d(rel)
            if isinstance(task, (list, str)):
                cmds = task if isinstance(task, list) else [task]
            elif isinstance(task, dict):
                for c in task.get("cmds") or []:
                    if isinstance(c, str):
                        cmds.append(c)
                    elif isinstance(c, dict) and c.get("cmd"):
                        cmds.append(str(c["cmd"]))
                    elif isinstance(c, dict) and c.get("task"):
                        deps.append(str(c["task"]))
                deps += [x if isinstance(x, str) else str(x.get("task", "")) for x in task.get("deps") or []]
                if task.get("dir"):
                    tdir = joinp(d(rel), str(task["dir"]))
            recipe = " ; ".join(str(c) for c in cmds)
            cats, ecos = classify(recipe, str(name))
            gid = inv.add(f"task:{name}", name=f"task {name}", classification="confirmed_project", source=rel,
                          cwd=d(rel), command=f"task {name}", categories=cats, line=line_of(text, f"{name}:"),
                          key=f"tasks.{name}", evidence=cmds, effects=side_effects(recipe),
                          ecosystem=sorted(ecos)[0] if ecos else None)
            if gid:
                ids[str(name)] = (gid, deps)
        for name, (gid, deps) in ids.items():
            for dname in deps:
                if dname in ids:
                    inv.dep(ids[dname][0], gid, "Taskfile dependency", rel)


def collect_just(inv: Inventory):
    for rel in inv.repo.glob("justfile", "Justfile", ".justfile"):
        text = inv.repo.read(rel)
        if text is None:
            continue
        inv.parsed_sources.add(rel)
        recipes, cur = {}, None
        for no, raw in enumerate(text.splitlines(), 1):
            if raw[:1] in (" ", "\t"):
                if cur and raw.strip() and not raw.strip().startswith("#"):
                    recipes[cur]["body"].append(raw.strip().lstrip("@-"))
                continue
            m = re.match(r"^@?([A-Za-z_][\w\-]*)((?:\s+[^:=]+?)?)\s*:(?!=)\s*(.*)$", raw)
            if m and not raw.startswith(("set ", "export ", "alias ", "import ", "mod ")):
                cur = m.group(1)
                recipes[cur] = {"line": no, "params": m.group(2).strip(), "deps": re.findall(r"[A-Za-z_][\w\-]*", m.group(3)), "body": []}
            else:
                cur = None
        ids = {}
        for name, r in recipes.items():
            body = " ; ".join(r["body"])
            cats, ecos = classify(body, name)
            gid = inv.add(f"just:{name}", name=f"just {name}", classification="confirmed_project", source=rel,
                          cwd=d(rel), command=f"just {name}", categories=cats, line=r["line"], key=f"recipe {name}",
                          evidence=r["body"], conditions=([f"recipe parameters: {r['params']}"] if r["params"] else []),
                          effects=side_effects(body), ecosystem=sorted(ecos)[0] if ecos else None)
            if gid:
                ids[name] = (gid, r["deps"])
        for name, (gid, deps) in ids.items():
            for dn in deps:
                if dn in ids:
                    inv.dep(ids[dn][0], gid, "justfile dependency", rel)


# --------------------------------------------------------------------------- ecosystems

def add_ws(inv: Inventory, path: str, eco: str, name: str | None, manifest: str, **extra):
    inv.ecosystems.add(eco)
    inv.workspaces.append({"path": path, "ecosystem": eco, "name": name, "manifest": manifest, **extra})


def load_json(inv: Inventory, rel: str):
    text = inv.repo.read(rel)
    if text is None:
        return None
    try:
        inv.parsed_sources.add(rel)
        return json.loads(text)
    except ValueError:
        inv.unres(rel, "JSON parse error")
        return None


def load_toml(inv: Inventory, rel: str):
    text = inv.repo.read(rel)
    if text is None:
        return None
    try:
        inv.parsed_sources.add(rel)
        return tomllib.loads(text)
    except tomllib.TOMLDecodeError as e:
        inv.unres(rel, f"TOML parse error: {str(e)[:100]}")
        return None


def has_files(inv: Inventory, base: str, *patterns: str, limit: int = 1) -> list[str]:
    pre = "" if base == "." else base + "/"
    out = []
    for f in inv.repo.files:
        if f.startswith(pre) and any(fnmatch.fnmatch(f.rsplit("/", 1)[-1], p) for p in patterns):
            out.append(f)
            if len(out) >= limit:
                break
    return out


def collect_node(inv: Inventory):
    pkgs = [f for f in inv.repo.files if f.rsplit("/", 1)[-1] == "package.json"]
    names = {}
    for rel in pkgs:
        pj = load_json(inv, rel)
        if not isinstance(pj, dict):
            continue
        base = d(rel)
        pm = "npm"
        for lock, mgr in (("pnpm-lock.yaml", "pnpm"), ("yarn.lock", "yarn"), ("bun.lockb", "bun"), ("bun.lock", "bun")):
            if joinp(base, lock) in inv.repo.fileset or lock in inv.repo.fileset:
                pm = mgr
        if isinstance(pj.get("packageManager"), str):
            pm = pj["packageManager"].split("@")[0] or pm
        ws = pj.get("workspaces")
        ws = ws.get("packages") if isinstance(ws, dict) else ws
        add_ws(inv, base, "javascript", pj.get("name"), rel, package_manager=pm,
               workspace_globs=ws if isinstance(ws, list) else None)
        if pj.get("name"):
            names[pj["name"]] = (base, pj)
        scripts = pj.get("scripts") if isinstance(pj.get("scripts"), dict) else {}
        text = inv.repo.read(rel) or ""
        for sname, body in scripts.items():
            body = str(body)
            if (sname.startswith("pre") and sname[3:] in scripts) or (sname.startswith("post") and sname[4:] in scripts):
                continue  # lifecycle hook of another script; reported with that script
            run = f"{pm} test" if sname == "test" and pm in ("npm", "yarn", "pnpm", "bun") else f"{pm} run {sname}"
            effects = []
            for hook in (f"pre{sname}", f"post{sname}"):
                if hook in scripts:
                    effects.append(f"{pm} also runs lifecycle script '{hook}': {clip(scripts[hook], 80)}")
            cats, ecos = classify(body, sname)
            inv.add(f"npm:{base}:{sname}" if base != "." else f"npm:{sname}", name=f"{pm} script {sname}" + (f" ({base})" if base != "." else ""),
                    classification="confirmed_project", source=rel, cwd=base, command=run, categories=cats,
                    ecosystem="typescript" if "typescript" in ecos else "javascript", line=line_of(text, f'"{sname}"'),
                    key=f"scripts.{sname}", evidence=[body], effects=effects + side_effects(body),
                    prerequisites=[f"{pm} dependencies installed"])
        for life in ("preinstall", "install", "postinstall", "prepare"):
            if life in scripts:
                inv.unres(rel, f"lifecycle script '{life}' runs on dependency install: {clip(scripts[life], 80)}")
    for f in inv.repo.glob("pnpm-workspace.yaml"):
        loaded = yaml_load(inv, f)
        if loaded and isinstance(loaded[0], dict):
            for w in inv.workspaces:
                if w["path"] == d(f) and w["ecosystem"] == "javascript":
                    w["workspace_globs"] = loaded[0].get("packages")
    # internal dependency edges
    for name, (base, pj) in names.items():
        for sect in ("dependencies", "devDependencies", "peerDependencies"):
            for dep in (pj.get(sect) or {}):
                if dep in names and names[dep][0] != base:
                    inv.workspaces.append({"edge": True, "from": base, "to": names[dep][0], "kind": "npm workspace dependency"})


def collect_go(inv: Inventory):
    mods = {}
    for rel in inv.repo.glob("go.mod"):
        text = inv.repo.read(rel) or ""
        inv.parsed_sources.add(rel)
        m = re.search(r"^module\s+(\S+)", text, re.M)
        gv = re.search(r"^go\s+(\S+)", text, re.M)
        tc = re.search(r"^toolchain\s+(\S+)", text, re.M)
        base = d(rel)
        mods[base] = (m.group(1) if m else None, text)
        add_ws(inv, base, "go", m.group(1) if m else None, rel, go_version=gv.group(1) if gv else None,
               toolchain=tc.group(1) if tc else None)
    for rel in inv.repo.glob("go.work"):
        text = inv.repo.read(rel) or ""
        inv.parsed_sources.add(rel)
        uses = re.findall(r"^\s*use\s+(\S+)", text, re.M)
        blk = re.search(r"^use\s*\((.*?)\)", text, re.M | re.S)
        if blk:
            uses += [u.split("//")[0].strip() for u in blk.group(1).splitlines() if u.split("//")[0].strip()]
        inv.workspaces.append({"path": d(rel), "ecosystem": "go", "name": "go.work", "manifest": rel,
                               "members": [joinp(d(rel), u) for u in uses]})
    paths = {v[0]: k for k, v in mods.items() if v[0]}
    for base, (mpath, text) in mods.items():
        for req in re.findall(r"^\s*(?:require\s+)?(\S+)\s+v\S+", text, re.M):
            if req in paths and paths[req] != base:
                inv.workspaces.append({"edge": True, "from": base, "to": paths[req], "kind": "go module requirement"})
        for rp in re.findall(r"=>\s*(\.\.?/\S+)", text):
            inv.workspaces.append({"edge": True, "from": base, "to": joinp(base, rp), "kind": "go replace (local path)"})
        tests = has_files(inv, base, "*_test.go", limit=200)
        common = dict(classification="inferred_candidate", source=joinp(base, "go.mod"), cwd=base, ecosystem="go",
                      confidence="low", prerequisites=["go toolchain"])
        inv.add(f"infer:go:{base}:build", name="go build", command="go build ./...", categories=["compilation"], **common)
        inv.add(f"infer:go:{base}:vet", name="go vet", command="go vet ./...", categories=["static_analysis"], **common)
        inv.add(f"infer:go:{base}:gofmt", name="gofmt check", command="gofmt -l .", categories=["formatting"], **common)
        if tests:
            inv.add(f"infer:go:{base}:test", name="go test", command="go test ./...", categories=["unit_testing"], **common)
            inv.add(f"infer:go:{base}:race", name="go test -race", command="go test -race ./...", categories=["race_detection"],
                    **{**common, "prerequisites": ["go toolchain", "cgo (C compiler)"]})
        fuzz, prop = [], False
        for f in tests[:200]:
            if inv.repo.scan_bytes > MAX_SOURCE_SCAN_BYTES:
                inv.limitations.append("Source scanning stopped at the byte budget; fuzz/property detection may be incomplete.")
                break
            t = inv.repo.read(f) or ""
            fuzz += [(f, n) for n in re.findall(r"^func\s+(Fuzz\w+)\s*\(", t, re.M)]
            prop = prop or bool(re.search(r'"(pgregory\.net/rapid|testing/quick|github\.com/leanovate/gopter)"', t))
        for f, n in fuzz[:10]:
            inv.add(f"infer:go:{f}:{n}", name=f"fuzz {n}", command=f"go test -run='^$' -fuzz='^{n}$' -fuzztime=30s ./{d(f) if d(f) != '.' else ''}".rstrip("/"),
                    categories=["fuzz_testing"], **{**common, "source": f})
        if prop:
            inv.add(f"infer:go:{base}:property", name="property-based tests present", command=None,
                    categories=["property_based_testing"], **{**common, "evidence": ["imports a property-testing package; run with go test"]})


def collect_cargo(inv: Inventory):
    for rel in inv.repo.glob("Cargo.toml"):
        c = load_toml(inv, rel)
        if not isinstance(c, dict):
            continue
        base = d(rel)
        pkg = (c.get("package") or {}).get("name")
        members = (c.get("workspace") or {}).get("members")
        add_ws(inv, base, "rust", pkg or ("workspace" if members else None), rel, members=members)
        for sect in ("dependencies", "dev-dependencies"):
            for dn, spec in (c.get(sect) or {}).items():
                if isinstance(spec, dict) and spec.get("path"):
                    inv.workspaces.append({"edge": True, "from": base, "to": joinp(base, spec["path"]), "kind": "cargo path dependency"})
        dev = c.get("dev-dependencies") or {}
        if pkg or members:
            common = dict(classification="inferred_candidate", source=rel, cwd=base, ecosystem="rust", confidence="low",
                          prerequisites=["cargo"])
            inv.add(f"infer:cargo:{base}:check", name="cargo check", command="cargo check", categories=["compilation"], **common)
            inv.add(f"infer:cargo:{base}:test", name="cargo test", command="cargo test", categories=["unit_testing"], **common)
            inv.add(f"infer:cargo:{base}:fmt", name="cargo fmt --check", command="cargo fmt --check", categories=["formatting"], **common)
            inv.add(f"infer:cargo:{base}:clippy", name="cargo clippy", command="cargo clippy", categories=["linting"], **common)
            if any(k in dev for k in ("proptest", "quickcheck", "bolero")):
                inv.add(f"infer:cargo:{base}:prop", name="property-based tests present", command=None,
                        categories=["property_based_testing"], **common)
            if any(k in dev for k in ("loom", "shuttle")):
                inv.add(f"infer:cargo:{base}:loom", name="concurrency model tests present", command=None,
                        categories=["concurrency_testing"], **common)
        if joinp(base, "deny.toml") in inv.repo.fileset:
            inv.add(f"infer:cargo:{base}:deny", name="cargo deny", command="cargo deny check", categories=["dependency_validation", "dependency_vulnerability"],
                    classification="inferred_candidate", source=joinp(base, "deny.toml"), cwd=base, ecosystem="rust", confidence="medium")
        if joinp(base, "fuzz/Cargo.toml") in inv.repo.fileset:
            inv.add(f"infer:cargo:{base}:fuzz", name="cargo fuzz targets", command="cargo fuzz list", categories=["fuzz_testing"],
                    classification="inferred_candidate", source=joinp(base, "fuzz/Cargo.toml"), cwd=base, ecosystem="rust", confidence="medium")


def collect_python(inv: Inventory):
    roots = set()
    for rel in inv.repo.glob("pyproject.toml"):
        p = load_toml(inv, rel)
        if not isinstance(p, dict):
            continue
        base = d(rel)
        roots.add(base)
        proj = p.get("project") or {}
        tool = p.get("tool") or {}
        add_ws(inv, base, "python", proj.get("name") or (tool.get("poetry") or {}).get("name"), rel,
               requires_python=proj.get("requires-python"))
        text = inv.repo.read(rel) or ""
        for env, cfg in ((tool.get("hatch") or {}).get("envs") or {}).items():
            for sname, body in ((cfg or {}).get("scripts") or {}).items():
                body_s = " ; ".join(body) if isinstance(body, list) else str(body)
                inv.add(f"hatch:{base}:{env}:{sname}", name=f"hatch {env}:{sname}", classification="confirmed_project",
                        source=rel, cwd=base, command=f"hatch run {'' if env == 'default' else env + ':'}{sname}",
                        categories=classify(body_s, sname)[0], ecosystem="python", key=f"tool.hatch.envs.{env}.scripts.{sname}",
                        line=line_of(text, sname), evidence=[body_s])
        for sname, body in ((tool.get("pdm") or {}).get("scripts") or {}).items():
            body_s = body if isinstance(body, str) else json.dumps(body)
            inv.add(f"pdm:{base}:{sname}", name=f"pdm {sname}", classification="confirmed_project", source=rel, cwd=base,
                    command=f"pdm run {sname}", categories=classify(body_s, sname)[0], ecosystem="python",
                    key=f"tool.pdm.scripts.{sname}", evidence=[body_s])
        for sname, body in ((tool.get("poe") or {}).get("tasks") or {}).items():
            body_s = body if isinstance(body, str) else json.dumps(body)
            inv.add(f"poe:{base}:{sname}", name=f"poe {sname}", classification="confirmed_project", source=rel, cwd=base,
                    command=f"poe {sname}", categories=classify(body_s, sname)[0], ecosystem="python",
                    key=f"tool.poe.tasks.{sname}", evidence=[body_s])
        if isinstance((tool.get("tox") or {}).get("legacy_tox_ini"), str):
            parse_tox(inv, rel, tool["tox"]["legacy_tox_ini"], base)
        configured = {k for k in ("ruff", "black", "isort", "mypy", "pyright", "pytest", "coverage", "bandit", "pylint") if k in tool}
        common = dict(classification="inferred_candidate", source=rel, cwd=base, ecosystem="python", confidence="low")
        if "pytest" in tool or has_files(inv, base, "test_*.py", "*_test.py", "conftest.py"):
            markers = ((tool.get("pytest") or {}).get("ini_options") or {}).get("markers") or []
            inv.add(f"infer:py:{base}:pytest", name="pytest", command="pytest", categories=["unit_testing"],
                    evidence=[f"markers: {', '.join(str(m).split(':')[0] for m in markers)}"] if markers else None, **common)
        if "ruff" in configured:
            inv.add(f"infer:py:{base}:ruff", name="ruff check", command="ruff check .", categories=["linting"], **common)
            inv.add(f"infer:py:{base}:ruff-fmt", name="ruff format --check", command="ruff format --check .", categories=["formatting"], **common)
        if "black" in configured:
            inv.add(f"infer:py:{base}:black", name="black --check", command="black --check .", categories=["formatting"], **common)
        if "mypy" in configured:
            inv.add(f"infer:py:{base}:mypy", name="mypy", command="mypy", categories=["type_checking"], **common)
        if "pyright" in configured:
            inv.add(f"infer:py:{base}:pyright", name="pyright", command="pyright", categories=["type_checking"], **common)
        deps = " ".join(str(x) for x in (proj.get("dependencies") or []) + [y for v in (proj.get("optional-dependencies") or {}).values() for y in v]
                        + [y for v in (p.get("dependency-groups") or {}).values() for y in v if isinstance(y, str)])
        if re.search(r"\bhypothesis\b", deps):
            inv.add(f"infer:py:{base}:hypothesis", name="property-based tests (hypothesis)", command=None,
                    categories=["property_based_testing"], **common)
        if re.search(r"\batheris\b", deps):
            inv.add(f"infer:py:{base}:atheris", name="fuzz tests (atheris)", command=None, categories=["fuzz_testing"], **common)
    for rel in inv.repo.glob("tox.ini"):
        text = inv.repo.read(rel)
        if text:
            parse_tox(inv, rel, text, d(rel))
    for rel in inv.repo.glob("setup.cfg", "pytest.ini", ".flake8", "mypy.ini", "ruff.toml", ".ruff.toml"):
        base = d(rel)
        if base not in roots:
            add_ws(inv, base, "python", None, rel)
            roots.add(base)
        name = rel.rsplit("/", 1)[-1]
        mapping = {"pytest.ini": ("pytest", "pytest", ["unit_testing"]), ".flake8": ("flake8", "flake8", ["linting"]),
                   "mypy.ini": ("mypy", "mypy", ["type_checking"]), "ruff.toml": ("ruff", "ruff check .", ["linting"]),
                   ".ruff.toml": ("ruff", "ruff check .", ["linting"])}
        if name in mapping:
            n, c, cats = mapping[name]
            inv.add(f"infer:py:{base}:{n}", name=n, command=c, categories=cats, classification="inferred_candidate",
                    source=rel, cwd=base, ecosystem="python", confidence="low")
    for rel in inv.repo.glob("noxfile.py"):
        text = inv.repo.read(rel) or ""
        for n in re.findall(r"@nox\.session[^\n]*\n(?:@[^\n]*\n)*def\s+(\w+)", text):
            inv.add(f"nox:{d(rel)}:{n}", name=f"nox -s {n}", command=f"nox -s {n}", categories=classify("", n)[0] or ["aggregate"],
                    classification="inferred_candidate", source=rel, cwd=d(rel), ecosystem="python", confidence="medium",
                    conditions=["noxfile.py is Python code; sessions found by pattern, not evaluated"])


def parse_tox(inv: Inventory, rel: str, text: str, base: str):
    cp = configparser.RawConfigParser(strict=False)
    try:
        cp.read_string(text)
    except configparser.Error as e:
        inv.unres(rel, f"tox configuration not parsed: {str(e)[:80]}")
        return
    inv.parsed_sources.add(rel)
    for sec in cp.sections():
        if not sec.startswith("testenv"):
            continue
        env = sec.split(":", 1)[1] if ":" in sec else "py (default testenv)"
        cmds = run_lines(cp.get(sec, "commands", fallback=""))
        if not cmds:
            continue
        cats, _ = classify(" ; ".join(cmds), env)
        inv.add(f"tox:{base}:{env}", name=f"tox -e {env}", command=f"tox -e {env}" if ":" in sec else "tox",
                categories=cats or ["aggregate"], classification="confirmed_project", source=rel, cwd=base,
                ecosystem="python", key=f"[{sec}] commands", evidence=cmds,
                conditions=(["uses {posargs} or substitutions"] if "{" in " ".join(cmds) else []))


def collect_jvm(inv: Inventory):
    for rel in inv.repo.glob("pom.xml"):
        raw = inv.repo.read(rel)
        if raw is None:
            continue
        if "<!DOCTYPE" in raw or "<!ENTITY" in raw:
            inv.unres(rel, "pom.xml contains a DTD; not parsed")
            continue
        try:
            root = ET.fromstring(raw)
        except ET.ParseError:
            inv.unres(rel, "pom.xml parse error")
            continue
        inv.parsed_sources.add(rel)
        ns = {"m": root.tag.split("}")[0].strip("{")} if root.tag.startswith("{") else {}
        q = (lambda t: f"m:{t}") if ns else (lambda t: t)
        base = d(rel)
        aid = root.findtext(q("artifactId"), namespaces=ns)
        mods = [m.text for m in root.findall(f"{q('modules')}/{q('module')}", ns) if m.text]
        add_ws(inv, base, "java", aid, rel, modules=mods)
        plugins = {p.text for p in root.iter() if p.tag.endswith("artifactId") and p.text}
        mvn = "./mvnw" if joinp(base, "mvnw") in inv.repo.fileset else "mvn"
        common = dict(classification="inferred_candidate", source=rel, cwd=base, ecosystem="java", confidence="medium",
                      prerequisites=["JDK", "Maven"])
        if not any(r.endswith("pom.xml") and d(r) != base and base.startswith(d(r)) for r in inv.repo.glob("pom.xml")) or base == ".":
            inv.add(f"infer:mvn:{base}:verify", name="mvn verify", command=f"{mvn} verify",
                    categories=["aggregate", "unit_testing"] + (["integration_testing"] if "maven-failsafe-plugin" in plugins else []), **common)
        for plug, cats in (("maven-checkstyle-plugin", ["linting"]), ("spotbugs-maven-plugin", ["static_analysis"]),
                           ("maven-pmd-plugin", ["static_analysis"]), ("spotless-maven-plugin", ["formatting"]),
                           ("dependency-check-maven", ["dependency_vulnerability"]), ("maven-enforcer-plugin", ["dependency_validation"]),
                           ("pitest-maven", ["regression_testing"]), ("openapi-generator-maven-plugin", ["generated_code_consistency"]),
                           ("flyway-maven-plugin", ["migration_verification"]), ("liquibase-maven-plugin", ["migration_verification"]),
                           ("jacoco-maven-plugin", [])):
            if plug in plugins and cats:
                inv.add(f"infer:mvn:{base}:{plug}", name=f"{plug} (bound to the Maven lifecycle)", command=None, categories=cats,
                        **{**common, "evidence": [f"plugin {plug} declared"]})
    gradle = inv.repo.glob("build.gradle", "build.gradle.kts")
    for rel in gradle:
        text = inv.repo.read(rel) or ""
        base = d(rel)
        add_ws(inv, base, "java", None, rel)
        inv.parsed_sources.add(rel)
        top = not any(d(o) != base and base.startswith(d(o) + "/") for o in gradle) or base == "."
        gw = "./gradlew" if joinp(base, "gradlew") in inv.repo.fileset else "gradle"
        if top:
            inv.add(f"infer:gradle:{base}:check", name="gradle check", command=f"{gw} check", categories=["aggregate", "unit_testing"],
                    classification="inferred_candidate", source=rel, cwd=base, ecosystem="java", confidence="medium",
                    conditions=["Gradle build scripts are code; tasks and plugins not evaluated"])
        for pid, cats in (("checkstyle", ["linting"]), ("spotless", ["formatting"]), ("detekt", ["static_analysis"]),
                          ("ktlint", ["linting", "formatting"]), ("org.owasp.dependencycheck", ["dependency_vulnerability"]),
                          ("pmd", ["static_analysis"]), ("spotbugs", ["static_analysis"]), ("info.solidsoft.pitest", ["regression_testing"])):
            if re.search(r"""id\s*\(?\s*["'][^"']*%s""" % re.escape(pid), text) or re.search(r"apply\s+plugin:\s*['\"]%s" % re.escape(pid), text):
                inv.add(f"infer:gradle:{base}:{pid}", name=f"gradle plugin {pid}", command=None, categories=cats,
                        classification="inferred_candidate", source=rel, cwd=base, ecosystem="java", confidence="low",
                        evidence=[f"plugin id {pid} found by pattern"])
    if gradle:
        inv.limitations.append("Gradle build scripts are not evaluated; only plugin ids found by pattern are reported.")


def collect_dotnet(inv: Inventory):
    projs = inv.repo.glob("*.csproj", "*.fsproj", "*.vbproj")
    for rel in inv.repo.glob("*.sln", "*.slnx"):
        add_ws(inv, d(rel), "dotnet", rel.rsplit("/", 1)[-1], rel)
        inv.add(f"infer:dotnet:{rel}:build", name="dotnet build", command=f"dotnet build {rel.rsplit('/', 1)[-1]}",
                categories=["compilation"], classification="inferred_candidate", source=rel, cwd=d(rel), ecosystem="dotnet", confidence="medium")
    for rel in projs:
        text = inv.repo.read(rel) or ""
        if "<!DOCTYPE" in text:
            continue
        inv.parsed_sources.add(rel)
        is_test = bool(re.search(r'Include="(Microsoft\.NET\.Test\.Sdk|xunit|NUnit|MSTest\.TestFramework)"', text, re.I))
        add_ws(inv, d(rel), "dotnet", rel.rsplit("/", 1)[-1], rel, test_project=is_test)
        for ref in re.findall(r'<ProjectReference\s+Include="([^"]+)"', text):
            inv.workspaces.append({"edge": True, "from": d(rel), "to": d(joinp(d(rel), ref.replace("\\", "/"))), "kind": ".NET project reference"})
        if is_test:
            cats = ["integration_testing"] if re.search(r"integration", rel, re.I) else ["unit_testing"]
            inv.add(f"infer:dotnet:{rel}:test", name=f"dotnet test {rel.rsplit('/', 1)[-1]}", command=f"dotnet test {rel}",
                    categories=cats, classification="inferred_candidate", source=rel, cwd=".", ecosystem="dotnet", confidence="medium")
        if re.search(r'Include="(FsCheck|CsCheck)', text):
            inv.add(f"infer:dotnet:{rel}:prop", name="property-based tests present", command=None, categories=["property_based_testing"],
                    classification="inferred_candidate", source=rel, cwd=d(rel), ecosystem="dotnet", confidence="low")


def collect_dart(inv: Inventory):
    for rel in inv.repo.glob("pubspec.yaml"):
        loaded = yaml_load(inv, rel)
        if not loaded or not isinstance(loaded[0], dict):
            continue
        p = loaded[0]
        base = d(rel)
        flutter = isinstance(p.get("dependencies"), dict) and "flutter" in p["dependencies"]
        tool = "flutter" if flutter else "dart"
        add_ws(inv, base, "dart", p.get("name"), rel, flutter=flutter)
        dev = p.get("dev_dependencies") or {}
        common = dict(classification="inferred_candidate", source=rel, cwd=base, ecosystem="dart", confidence="low",
                      prerequisites=[f"{tool} SDK"])
        inv.add(f"infer:dart:{base}:analyze", name=f"{tool} analyze", command=f"{tool} analyze", categories=["static_analysis", "linting"], **common)
        inv.add(f"infer:dart:{base}:format", name="dart format check", command="dart format --output=none --set-exit-if-changed .",
                categories=["formatting"], **common)
        if has_files(inv, base, "*_test.dart"):
            inv.add(f"infer:dart:{base}:test", name=f"{tool} test", command=f"{tool} test", categories=["unit_testing"], **common)
        if has_files(inv, joinp(base, "integration_test"), "*.dart"):
            inv.add(f"infer:dart:{base}:it", name="flutter integration tests", command="flutter test integration_test",
                    categories=["end_to_end_testing"], **{**common, "conditions": ["needs a device or emulator"]})
        if "build_runner" in dev:
            inv.add(f"infer:dart:{base}:codegen", name="build_runner code generation", command="dart run build_runner build --delete-conflicting-outputs",
                    categories=["generated_code_consistency"], **{**common, "effects": ["rewrites generated source files"]})


def collect_composer(inv: Inventory):
    for rel in inv.repo.glob("composer.json"):
        c = load_json(inv, rel)
        if not isinstance(c, dict):
            continue
        base = d(rel)
        add_ws(inv, base, "php", c.get("name"), rel)
        text = inv.repo.read(rel) or ""
        for sname, body in (c.get("scripts") or {}).items():
            body_s = " ; ".join(body) if isinstance(body, list) else str(body)
            if sname.startswith(("pre-", "post-")):
                continue
            inv.add(f"composer:{base}:{sname}", name=f"composer {sname}", classification="confirmed_project", source=rel, cwd=base,
                    command=f"composer run-script {sname}", categories=classify(body_s, sname)[0], ecosystem="php",
                    key=f"scripts.{sname}", line=line_of(text, f'"{sname}"'), evidence=[body_s])
        dev = c.get("require-dev") or {}
        common = dict(classification="inferred_candidate", source=rel, cwd=base, ecosystem="php", confidence="low")
        if "phpunit/phpunit" in dev or has_files(inv, base, "phpunit.xml", "phpunit.xml.dist"):
            inv.add(f"infer:php:{base}:phpunit", name="phpunit", command="vendor/bin/phpunit", categories=["unit_testing"], **common)
        if "phpstan/phpstan" in dev:
            inv.add(f"infer:php:{base}:phpstan", name="phpstan", command="vendor/bin/phpstan analyse", categories=["static_analysis"], **common)


def collect_precommit(inv: Inventory):
    rel = ".pre-commit-config.yaml"
    if rel not in inv.repo.fileset:
        return
    loaded = yaml_load(inv, rel)
    if not loaded or not isinstance(loaded[0], dict):
        return
    cfg, text = loaded
    hooks, cats = [], []
    for repo in cfg.get("repos") or []:
        for h in (repo or {}).get("hooks") or []:
            hid = str(h.get("id", "?"))
            hooks.append(hid + (f" (local: {clip(h.get('entry', ''), 60)})" if repo.get("repo") == "local" else ""))
            for c in classify(f"{hid} {h.get('entry', '')}", hid)[0] or ["linting"]:
                if c not in cats:
                    cats.append(c)
    inv.add("precommit:all", name="pre-commit hooks", classification="confirmed_project", source=rel, cwd=".",
            command="pre-commit run --all-files", categories=["aggregate"] + cats, evidence=hooks,
            prerequisites=["pre-commit; hook environments are downloaded on first run"],
            effects=["may rewrite files (fixer hooks)", "downloads hook environments on first run"])


_TOOL_CONFIGS = [
    ((".golangci.yml", ".golangci.yaml", ".golangci.toml", ".golangci.json"), "golangci-lint run", ["linting", "static_analysis"], "go"),
    (("eslint.config.js", "eslint.config.mjs", "eslint.config.cjs", "eslint.config.ts", ".eslintrc", ".eslintrc.js", ".eslintrc.cjs", ".eslintrc.json", ".eslintrc.yml"), "npx eslint .", ["linting"], "javascript"),
    ((".prettierrc", ".prettierrc.json", ".prettierrc.yml", ".prettierrc.js", "prettier.config.js", "prettier.config.mjs"), "npx prettier --check .", ["formatting"], "javascript"),
    (("biome.json", "biome.jsonc"), "npx biome check .", ["linting", "formatting"], "javascript"),
    (("tsconfig.json",), "npx tsc --noEmit", ["type_checking"], "typescript"),
    (("rustfmt.toml", ".rustfmt.toml"), "cargo fmt --check", ["formatting"], "rust"),
    (("clippy.toml", ".clippy.toml"), "cargo clippy", ["linting"], "rust"),
    ((".clang-format",), "clang-format --dry-run --Werror <files>", ["formatting"], "cpp"),
    ((".clang-tidy",), "clang-tidy <files>", ["static_analysis"], "cpp"),
    ((".hadolint.yaml", ".hadolint.yml"), "hadolint Dockerfile", ["infrastructure_validation"], "docker"),
    ((".tflint.hcl",), "tflint", ["infrastructure_validation"], "terraform"),
    ((".yamllint", ".yamllint.yml", ".yamllint.yaml"), "yamllint .", ["linting"], None),
    ((".markdownlint.json", ".markdownlint.yaml", ".markdownlint.yml", ".markdownlint-cli2.yaml"), "markdownlint-cli2 '**/*.md'", ["documentation_validation"], None),
    ((".gitleaks.toml",), "gitleaks detect", ["secret_scanning"], None),
    ((".secrets.baseline",), "detect-secrets scan --baseline .secrets.baseline", ["secret_scanning"], None),
    (("buf.yaml",), "buf lint", ["linting", "api_schema_compatibility"], "protobuf"),
    ((".spectral.yaml", ".spectral.yml", ".spectral.json"), "spectral lint <openapi file>", ["linting", "api_schema_compatibility"], None),
    ((".sqlfluff",), "sqlfluff lint", ["linting"], "sql"),
    (("sqlc.yaml", "sqlc.yml", "sqlc.json"), "sqlc diff", ["generated_code_consistency"], "sql"),
    (("analysis_options.yaml",), None, ["static_analysis"], "dart"),
]


def collect_tool_configs(inv: Inventory):
    for names, cmd, cats, eco in _TOOL_CONFIGS:
        for rel in inv.repo.glob(*names):
            if cmd is None:
                continue
            inv.add(f"infer:cfg:{rel}", name=f"{cmd.split()[0] if not cmd.startswith('npx') else cmd.split()[1]} (configured by {rel.rsplit('/', 1)[-1]})",
                    command=cmd, categories=cats, classification="inferred_candidate", source=rel, cwd=d(rel), ecosystem=eco,
                    confidence="low", conditions=(["placeholder <...> must be filled"] if "<" in cmd else []))


_DOC_TOOLS = r"(make|go|npm|pnpm|yarn|bun|npx|cargo|pytest|python3?|tox|nox|uv|poetry|hatch|mvn|\./mvnw|gradle|\./gradlew|dotnet|flutter|dart|composer|just|task|pre-commit|golangci-lint|ruff|mypy|eslint|tsc|buf|helm|terraform|tofu|docker|BC_[A-Z_]+=\S+\s+go)"


def collect_docs(inv: Inventory):
    for rel in inv.repo.files:
        base = rel.rsplit("/", 1)[-1]
        if base not in ("AGENTS.md", "CONTRIBUTING.md", "CLAUDE.md", "TESTING.md", "DEVELOPMENT.md") or rel.count("/") > 3:
            continue
        text = inv.repo.read(rel)
        if text is None:
            continue
        inv.parsed_sources.add(rel)
        cands = []
        in_fence = False
        for no, line in enumerate(text.splitlines(), 1):
            if line.strip().startswith("```"):
                in_fence = not in_fence
                continue
            if in_fence:
                cands.append((no, line.strip().lstrip("$ ").strip()))
            for m in re.finditer(r"`([^`\n]{3,200})`", line):
                cands.append((no, m.group(1).strip()))
        for no, c in cands:
            if not re.match(_DOC_TOOLS + r"\b", c):
                continue
            cats, ecos = classify(c, c.split()[1] if c.startswith("make ") and len(c.split()) > 1 else None)
            if not cats:
                continue
            gid = inv.add(f"doc:{rel}:{no}", name=f"documented: {clip(c, 60)}", classification="documented_manual", source=rel,
                    cwd=".", command=c, categories=cats, ecosystem=sorted(ecos)[0] if ecos else None, line=no,
                    confidence="medium")
            if gid:
                inv.gates[gid]["working_directory_assumed"] = True  # documentation rarely states where to run a command


def collect_scripts(inv: Inventory):
    for rel in inv.repo.files:
        parts = rel.split("/")
        if len(parts) < 2 or parts[-2] not in ("scripts", "script", "tools", "hack", "ci", ".ci", "bin"):
            continue
        name = parts[-1]
        if not re.search(r"(check|verify|validate|lint|test|gate|audit|guard|fmt|format)", name, re.I):
            continue
        if not re.search(r"\.(sh|bash|py|ps1|js|mjs|ts|rb|pl)$", name) and "." in name:
            continue
        inv.add(f"script:{rel}", name=f"script {rel}", classification="inferred_candidate", source=rel, cwd=".",
                command=f"./{rel}" if rel.endswith((".sh", ".bash")) or "." not in name else None,
                categories=classify("", name)[0] or ["aggregate"], confidence="low",
                conditions=["repository script: purpose and side effects not verified; read it before running"])
    for rel in inv.repo.files:  # Go programs under scripts/<name>/main.go
        parts = rel.split("/")
        if len(parts) == 3 and parts[0] in ("scripts", "tools", "hack") and parts[2] == "main.go" and \
                re.search(r"(check|verify|guard|lint|gate|validate)", parts[1], re.I):
            inv.add(f"script:{parts[0]}/{parts[1]}", name=f"go run ./{parts[0]}/{parts[1]}", classification="inferred_candidate",
                    source=rel, cwd=".", command=f"go run ./{parts[0]}/{parts[1]}", categories=["aggregate"], ecosystem="go",
                    confidence="low", conditions=["repository program: purpose not verified; read it before running"])


def collect_containers(inv: Inventory) -> list[str]:
    services = []
    for rel in inv.repo.glob("docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml", "docker-compose.*.yml"):
        loaded = yaml_load(inv, rel)
        if loaded and isinstance(loaded[0], dict) and isinstance(loaded[0].get("services"), dict):
            for s, cfg in loaded[0]["services"].items():
                img = cfg.get("image") if isinstance(cfg, dict) else None
                services.append(f"{s} ({img or 'built locally'}) in {rel}")
    return services


# --------------------------------------------------------------------------- linking, recommendations

def link_invocations(inv: Inventory):
    index = {}
    for g in inv.gates.values():
        cmd = g["command"] or ""
        for kind, rx in (("make", r"^make (\S+)$"), ("npm", r"^\S+ (?:run )?(\S+)$"), ("task", r"^task (\S+)$"),
                         ("just", r"^just (\S+)$"), ("tox", r"^tox -e (\S+)$"), ("composer", r"^composer run-script (\S+)$"),
                         ("hatch", r"^hatch run (\S+)$"), ("nox", r"^nox -s (\S+)$")):
            m = re.match(rx, cmd)
            if m and g["classification"] == "confirmed_project":
                index.setdefault((kind, g["working_directory"], m.group(1)), g["id"])
    for gid, kind, target, cwd in inv.invocations:
        if gid not in inv.gates:
            continue
        if kind == "gitlab-needs":
            tgt = f"ci:gitlab:{target}"
            if tgt in inv.gates:
                inv.dep(tgt, gid, "GitLab needs", ".gitlab-ci.yml")
            continue
        tid = index.get((kind, cwd, target))
        if not tid or tid == gid:
            continue
        inv.dep(gid, tid, f"invokes ({kind} {target})", inv.gates[gid]["source"]["file"])
        src, tgt = inv.gates[gid], inv.gates[tid]
        if src["in_ci"]:
            tgt["in_ci"] = True
            tgt["ci_sources"].append(gid)
        if src["classification"] == "documented_manual":
            tgt.setdefault("documented_by", []).append(f"{src['source']['file']}:{src['source']['line']}")
            if re.fullmatch(r"(make|npm|pnpm|yarn|bun|task|just|tox|composer|hatch|nox)\s+(run\s+|-e\s+|-s\s+|run-script\s+)?[\w:.\-/]+",
                            src["command"] or ""):
                inv.gates.pop(gid, None)
                inv.deps[:] = [e for e in inv.deps if gid not in (e["before"], e["after"])]


def find_cycles(deps: list[dict]) -> list[list[str]]:
    graph: dict[str, list[str]] = {}
    for e in deps:
        if e["kind"].startswith("invokes"):
            continue  # invocation is not an ordering constraint
        graph.setdefault(e["before"], []).append(e["after"])
    cycles, state = [], {}

    def visit(n, stack):
        state[n] = 1
        stack.append(n)
        for m in graph.get(n, []):
            if state.get(m) == 1:
                cycles.append(stack[stack.index(m):] + [m])
            elif not state.get(m):
                visit(m, stack)
        stack.pop()
        state[n] = 2
    for n in list(graph):
        if not state.get(n):
            visit(n, [])
    return cycles[:10]


def recommendations(inv: Inventory, services: list[str]) -> list[dict]:
    present = {}
    for g in inv.gates.values():
        if g["classification"] in ("confirmed_project", "confirmed_ci", "documented_manual"):
            for c in g["categories"]:
                present.setdefault(c, []).append(g["id"])
    has = lambda c: c in present
    rec = []

    def r(cat, why, tools):
        rec.append({"category": cat, "reason": why, "example_tools": tools,
                    "note": "recommendation only: no project command exists for this; choose and configure a tool"})
    ecos = inv.ecosystems
    if inv.repo.glob(".github/workflows/*.yml", ".github/workflows/*.yaml", ".gitlab-ci.yml") == [] and inv.gates:
        r("aggregate", "no CI configuration found: nothing runs the gates automatically", ["GitHub Actions", "GitLab CI"])
    if "go" in ecos and not has("race_detection") and any(g["id"].startswith("infer:go") and "race_detection" in g["categories"] for g in inv.gates.values()):
        r("race_detection", "Go tests exist but no configured gate runs them with -race", ["go test -race"])
    vuln_tools = {"go": "govulncheck", "javascript": "npm audit / osv-scanner", "python": "pip-audit", "rust": "cargo audit / cargo deny",
                  "java": "OWASP dependency-check", "dotnet": "dotnet list package --vulnerable", "php": "composer audit", "dart": "osv-scanner"}
    if not has("dependency_vulnerability") and ecos & set(vuln_tools):
        r("dependency_vulnerability", "no configured dependency vulnerability check", sorted({vuln_tools[e] for e in ecos if e in vuln_tools}))
    if not has("secret_scanning"):
        r("secret_scanning", "no configured secret scanning", ["gitleaks", "trufflehog", "detect-secrets"])
    mig = [f for f in inv.repo.files if re.search(r"(^|/)(migrations?|db/migrate|alembic|flyway|liquibase|changelog)(/|$)", f)][:3]
    if mig and not has("migration_verification"):
        r("migration_verification", f"migration files found ({', '.join(mig)}) but no gate verifies migrations", ["apply up/down against a disposable database in CI"])
    api = inv.repo.glob("openapi*.yaml", "openapi*.yml", "openapi*.json", "swagger*.yaml", "swagger*.json", "*.proto", "*.graphql", "*.avsc")[:3]
    if api and not has("api_schema_compatibility"):
        r("api_schema_compatibility", f"API/schema files found ({', '.join(api)}) but no compatibility check", ["buf breaking", "oasdiff", "graphql-inspector"])
    gen = inv.repo.glob("buf.gen.yaml", "sqlc.yaml", "sqlc.yml", "openapitools.json", ".openapi-generator-ignore")[:3]
    if gen and not has("generated_code_consistency"):
        r("generated_code_consistency", f"code generation configured ({', '.join(gen)}) but no check that generated code is current",
          ["regenerate, then git diff --exit-code"])
    if inv.repo.glob("*.tf") and not has("infrastructure_validation"):
        r("infrastructure_validation", "Terraform files found but no validation gate", ["terraform validate", "tflint"])
    if inv.repo.glob("Dockerfile", "*.Dockerfile") and not has("infrastructure_validation"):
        r("infrastructure_validation", "Dockerfiles found but no lint gate", ["hadolint"])
    if inv.repo.glob(".github/workflows/*.yml", ".github/workflows/*.yaml") and not any("actionlint" in (g["command"] or "") for g in inv.gates.values()):
        r("infrastructure_validation", "GitHub workflows are not linted", ["actionlint"])
    if (services or any(g["external_services"] for g in inv.gates.values())) and not has("integration_testing"):
        r("integration_testing", "services are declared (compose/CI) but no integration-test gate was identified", ["tests against disposable service containers"])
    return rec


# --------------------------------------------------------------------------- change-aware planning

_REPO_WIDE = re.compile(r"(^|/)(\.github/|\.gitlab-ci\.yml|Makefile$|makefile$|Taskfile|justfile|\.pre-commit-config|go\.work|"
                        r"package-lock\.json|pnpm-lock\.yaml|yarn\.lock|pnpm-workspace\.yaml|Cargo\.lock|"
                        r"docker-compose|compose\.ya?ml|Dockerfile|tsconfig\.base|\.golangci|\.eslintrc|eslint\.config|"
                        r"\.editorconfig|renovate|dependabot)")
_SHARED_KIND = [
    (re.compile(r"(^|/)(migrations?|db/migrate|alembic|flyway|liquibase)/"), "database migration"),
    (re.compile(r"\.(proto|graphql|avsc)$|openapi|swagger|(^|/)schemas?/"), "API or event schema"),
    (re.compile(r"\.(tf|tfvars)$|(^|/)(k8s|kubernetes|helm|charts|deploy|infra)/"), "infrastructure"),
    (re.compile(r"(^|/)(go\.mod|go\.sum|package\.json|pyproject\.toml|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?|composer\.json|pubspec\.yaml|.*\.csproj)$"), "dependency manifest"),
    (re.compile(r"(^|/)(\.env\.example|config/|settings)"), "configuration"),
]


_EXT_ECO = {".go": "go", ".py": "python", ".pyi": "python", ".ts": "javascript", ".tsx": "javascript", ".js": "javascript",
            ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".vue": "javascript", ".svelte": "javascript",
            ".rs": "rust", ".java": "java", ".kt": "java", ".kts": "java", ".scala": "java", ".groovy": "java",
            ".cs": "dotnet", ".fs": "dotnet", ".vb": "dotnet", ".dart": "dart", ".php": "php"}
_ECO_ALIAS = {"typescript": "javascript"}


def change_plan(inv: Inventory, changed: list[str], risk: str | None, capped) -> dict:
    modules = sorted({w["path"] for w in inv.workspaces if not w.get("edge") and w.get("path")}, key=len, reverse=True)
    edges = [w for w in inv.workspaces if w.get("edge")]
    owners, kinds, repo_wide, rejected = {}, {}, [], []
    file_ecos = set()
    for f in changed:  # taken verbatim: spaces, tabs and newlines are legal in file names
        if f.startswith(inv.repo.root + "/"):
            f = f[len(inv.repo.root) + 1:]
        while f.startswith("./"):
            f = f[2:]
        if not f or f.startswith("/") or ".." in f.split("/"):
            rejected.append(f)
            continue
        if f in owners:
            continue
        eco = _EXT_ECO.get(os.path.splitext(f)[1].lower())
        if eco:
            file_ecos.add(eco)
        owner = next((m for m in modules if m != "." and (f == m or f.startswith(m + "/"))), ".")
        owners[f] = owner
        k = [label for rx, label in _SHARED_KIND if rx.search(f)]
        if k:
            kinds[f] = k
        if _REPO_WIDE.search(f):
            repo_wide.append(f)
    touched = set(owners.values())
    dependents, frontier = set(), set(touched)
    while frontier:  # modules that depend (transitively) on touched modules
        nxt = {e["from"] for e in edges if e["to"] in frontier and e["from"] not in touched | dependents}
        dependents |= nxt
        frontier = nxt
    relevant, possibly = [], []
    shared_cats = {"integration_testing", "contract_testing", "api_schema_compatibility", "migration_verification",
                   "generated_code_consistency", "infrastructure_validation", "end_to_end_testing", "aggregate"}
    for g in inv.gates.values():
        cwd = g["working_directory"]
        geco = _ECO_ALIAS.get(g["ecosystem"], g["ecosystem"])
        same_eco = geco is None or not file_ecos or geco in file_ecos
        reason = None
        if repo_wide:
            reason = f"repository-wide file changed ({', '.join(clip(x, 120) for x in repo_wide[:3])})"
        elif any(kinds.values()) and set(g["categories"]) & shared_cats:
            reason = "shared contract, migration, infrastructure or manifest changed"
        if reason is None:
            for m in touched:
                if m != "." and (m == cwd or m.startswith(cwd + "/") and cwd != "." or cwd.startswith(m + "/")):
                    reason = f"runs in changed module {m}"
                    break
                if cwd == "." and same_eco:
                    reason = "repository-level gate for the changed language" if geco else "repository-level gate"
                    break
        if reason is None:
            for m in dependents:
                if cwd == m or cwd.startswith(m + "/"):
                    reason = f"module {m} depends on a changed module"
                    break
        if reason:
            relevant.append({"id": g["id"], "reason": reason})
        else:
            why = ("repository-level gate for another language; cross-language effects possible" if cwd == "."
                   else "not linked by static analysis; may still be affected (cross-module or cross-language effects)")
            possibly.append({"id": g["id"], "reason": why})
    if len(modules) <= 1:
        dep_info = "single_module: no cross-module edges to look for"
    elif edges:
        dep_info = f"partial: {len(edges)} module edge(s) found by static parsing; other dependencies may exist"
    else:
        dep_info = "unknown: no module edges found; dependent modules cannot be determined"
    out = {
        "changed_files": len(owners), "changed_languages": sorted(file_ecos),
        "owning_modules": sorted(touched), "dependent_modules": sorted(dependents),
        "shared_change_kinds": dict(capped("change_analysis.shared_change_kinds", list(kinds.items()))),
        "repository_wide_changes": capped("change_analysis.repository_wide_changes", repo_wide),
        "relevant_gates": capped("change_analysis.relevant_gates", relevant),
        "possibly_relevant_gates": capped("change_analysis.possibly_relevant_gates", possibly),
        "dependency_information": dep_info,
        "rejected_paths": len(rejected),
        "notes": [],
    }
    if not owners:
        out["notes"].append("empty change set: no gate was matched to a change. Check the comparison base and untracked files "
                            "before concluding that nothing changed.")
    if rejected:
        out["notes"].append(f"{len(rejected)} path(s) ignored: empty, absolute outside the repository, or containing '..'")
    if risk:
        out["verification_scope"] = risk_scope(inv, relevant, risk)
    return out


_TIER_CATS = {
    "trivial": {"formatting", "linting", "compilation", "type_checking", "static_analysis", "unit_testing"},
    "ordinary": None,  # all categories, relevant gates
    "significant": None,
    "critical": None,
}


def risk_scope(inv: Inventory, relevant: list[dict] | None, risk: str) -> dict:
    confirmed = [g for g in inv.gates.values() if g["classification"] in ("confirmed_project", "confirmed_ci")]
    mandatory = sorted(g["id"] for g in confirmed if g["in_ci"] or g["id"] == "precommit:all")
    rel_ids = {r["id"] for r in relevant} if relevant is not None else {g["id"] for g in confirmed}
    pool = [g for g in inv.gates.values() if g["id"] in rel_ids and g["classification"] != "inferred_candidate"]
    if risk == "trivial":
        run = [g["id"] for g in pool if set(g["categories"]) & _TIER_CATS["trivial"] and "aggregate" not in g["categories"]]
    elif risk == "ordinary":
        run = [g["id"] for g in pool if not set(g["categories"]) & {"end_to_end_testing", "performance"}]
    elif risk == "significant":
        run = [g["id"] for g in pool]
    else:
        run = sorted({g["id"] for g in confirmed} | {g["id"] for g in pool})
    return {
        "tier": risk,
        # Never shortened: a missing gate here would read as a gate that is not required.
        "run_for_this_change": sorted(run),
        "run_for_this_change_total": len(run),
        "required_before_merge": mandatory,
        "required_before_merge_total": len(mandatory),
        "notes": [
            "required_before_merge lists every confirmed CI and pre-commit gate that was discovered; a risk tier never removes "
            "them. See discovery for known gaps, and the repository's branch protection for what actually blocks merging.",
            "Static selection is a starting point: the acceptance criteria, invariants and failure modes decide what else is needed.",
            "Gates with side effects or external services need an isolated environment and explicit approval before running.",
        ] + (["critical: also consider the recommended_missing_gates (race, property, migration, compatibility)"] if risk == "critical" else []),
    }


# --------------------------------------------------------------------------- report

def build(repo_path: str, changed: list[str] | None, risk: str | None, details: bool,
          excludes=(), include_fixtures=False, no_limit=False) -> dict:
    repo = Repo(repo_path, excludes, include_fixtures)
    truncated: dict[str, dict] = {}
    gaps: list[str] = []

    def capped(key: str, items: list, limit: int = LIST_CAP) -> list:
        """Shorten a list for output and record what was left out."""
        if no_limit or len(items) <= limit:
            return items
        truncated[key] = {"total": len(items), "shown": limit, "omitted": len(items) - limit}
        return items[:limit]

    inv = Inventory(repo)
    services = []
    steps = [collect_github, collect_gitlab, note_other_ci, collect_make, collect_taskfile, collect_just, collect_node,
             collect_go, collect_cargo, collect_python, collect_jvm, collect_dotnet, collect_dart, collect_composer,
             collect_precommit, collect_tool_configs, collect_docs, collect_scripts]
    for step in steps:
        try:
            repo.check_time()
            step(inv)
        except Budget:
            inv.limitations.append(f"time budget reached before {step.__name__}; later sources not inspected")
            gaps.append("time budget reached: some sources were not inspected")
            break
        except (RecursionError, MemoryError, ValueError, TypeError, AttributeError, KeyError) as e:
            inv.unres("(collector)", f"{step.__name__} failed on unexpected structure: {type(e).__name__}")
            gaps.append(f"{step.__name__} failed")
    try:
        services = collect_containers(inv)
    except Budget:
        pass
    link_invocations(inv)
    # Fold inferred candidates into a confirmed gate that already covers them: same command, or every
    # category of the candidate covered by one project/CI gate in the same directory (or the root).
    confirmed = [g for g in inv.gates.values() if g["classification"] in ("confirmed_project", "confirmed_ci")]
    for gid in [g["id"] for g in inv.gates.values() if g["classification"] == "inferred_candidate"]:
        g = inv.gates[gid]
        dup = next((c for c in confirmed if c["working_directory"] in (g["working_directory"], ".")
                    and ((g["command"] and c["command"] and (c["command"] == g["command"] or g["command"] in c["command"]))
                         or (set(g["categories"]) <= set(c["categories"]) and "aggregate" not in g["categories"]
                             and c["working_directory"] == g["working_directory"]))), None)
        if dup:
            dup.setdefault("equivalent_inferred", []).append(g["command"])
            del inv.gates[gid]
    # merge identical confirmed commands (same command and directory) from different sources
    seen = {}
    for gid in list(inv.gates):
        g = inv.gates[gid]
        if not g["command"] or g["classification"] in ("inferred_candidate", "confirmed_ci"):
            continue  # CI steps stay separate: merging them would invent ordering edges between jobs
        k = (g["command"], g["working_directory"])
        if k in seen and inv.gates[seen[k]]["classification"] == g["classification"]:
            inv.gates[seen[k]].setdefault("also_defined_in", []).append(g["source"])
            for e in inv.deps:
                e["before"] = seen[k] if e["before"] == gid else e["before"]
                e["after"] = seen[k] if e["after"] == gid else e["after"]
            del inv.gates[gid]
        else:
            seen[k] = gid
    cycles = find_cycles(inv.deps)
    recs = recommendations(inv, services)
    gates = list(inv.gates.values())
    if not details:
        for g in gates:
            g.pop("evidence", None)
    conf = [g for g in gates if g["classification"] in ("confirmed_project", "confirmed_ci", "documented_manual") and not g["conditions"]]
    cond = [g for g in gates if g["classification"] in ("confirmed_project", "confirmed_ci", "documented_manual") and g["conditions"]]
    infer = [g for g in gates if g["classification"] == "inferred_candidate"]
    head = None
    try:
        head = (repo.read(".git/HEAD") or "").strip() or None
    except OSError:
        pass
    reported = {u["file"] for u in inv.unresolved}
    for rel, why in sorted(repo.unread.items()):
        if rel not in reported:
            inv.unres(rel, f"not read: {why}")
    if repo.truncated:
        gaps.append("file walk truncated: some files were not indexed")
    if repo.depth_skipped:
        gaps.append(f"{repo.depth_skipped} directories deeper than {MAX_DEPTH} levels not indexed")
    if repo.special_skipped:
        gaps.append(f"{repo.special_skipped} special files (FIFO, socket, device) not read")
    if yaml is None:
        gaps.append("PyYAML not available: YAML sources not parsed")
    if inv.unresolved:
        gaps.append(f"{len(inv.unresolved)} unresolved configuration item(s)")
    inv.limitations += [
        "Static inspection only: nothing was executed; a listed gate may be broken, slow, flaky or environment-specific.",
        "Commands are reported as written; variables, CI expressions and matrices are not expanded.",
        "Detecting a gate is not proof of correctness, and passing gates do not establish that acceptance criteria are met.",
    ]
    if repo.truncated:
        inv.limitations.append(f"file walk truncated at {len(repo.files)} files or the time budget")
    if yaml is None:
        inv.limitations.append("PyYAML not available: CI, Taskfile, pubspec and pre-commit YAML were not parsed")
    out = {
        "schema_version": SCHEMA_VERSION,
        "repository": {"root": repo.root, "name": os.path.basename(repo.root), "git_head": head if head and len(head) < 200 else None,
                       "files_indexed": len(repo.files), "sources_parsed": capped("repository.sources_parsed", sorted(inv.parsed_sources)),
                       "secret_like_files_skipped": repo.skipped_secret, "symlinks_skipped": repo.symlinks_skipped,
                       "special_files_skipped": repo.special_skipped,
                       "excluded_directories": capped("repository.excluded_directories", repo.excluded_dirs)},
        # "no_known_gaps" is not a proof of completeness; see limitations.
        "discovery": {"status": "partial" if gaps else "no_known_gaps", "gaps": list(dict.fromkeys(gaps))},
        "detected_ecosystems": sorted(inv.ecosystems),
        "workspaces": capped("workspaces", [w for w in inv.workspaces if not w.get("edge")]),
        "workspace_dependencies": capped("workspace_dependencies", [w for w in inv.workspaces if w.get("edge")]),
        "confirmed_gates": capped("confirmed_gates", conf),
        "conditional_gates": capped("conditional_gates", cond),
        "inferred_candidates": capped("inferred_candidates", infer),
        "recommended_missing_gates": recs,
        "execution_dependencies": capped("execution_dependencies", inv.deps, LIST_CAP * 2),
        "dependency_cycles": cycles,
        "potential_side_effects": capped("potential_side_effects", [{"id": g["id"], "effects": g["side_effects"]} for g in gates if g["side_effects"]]),
        "declared_services": capped("declared_services", services),
        "unresolved_configuration": capped("unresolved_configuration", inv.unresolved),
        "limitations": [x for x in dict.fromkeys(inv.limitations) if x],
        "notes": ["documented_manual gates come from documentation; they are not verified to exist or pass.",
                  "inferred_candidate gates are conventions of the detected tooling, not project-defined commands."],
        "counts": {"confirmed": len(conf), "conditional": len(cond), "inferred": len(infer), "recommended": len(recs),
                   "unresolved": len(inv.unresolved)},
        "elapsed_seconds": round(time.monotonic() - repo.t0, 2),
    }
    if changed is not None:
        out["change_analysis"] = change_plan(inv, changed, risk, capped)
    elif risk:
        out["verification_scope"] = risk_scope(inv, None, risk)
    out["truncated_lists"] = truncated
    return out


def shorten(ids: list[str], limit: int) -> str:
    """Join ids for the summary; say how many were left out."""
    if len(ids) <= limit:
        return ", ".join(ids) or "-"
    return f"{', '.join(ids[:limit])}, … {len(ids) - limit} more not shown (use --json)"


def human(r: dict) -> str:
    L = []
    rp = r["repository"]
    L.append(f"Quality gates for {rp['name']} ({rp['root']})  schema {r['schema_version']}  {r['elapsed_seconds']}s")
    L.append(f"ecosystems: {', '.join(r['detected_ecosystems']) or 'none'}   workspaces: {len(r['workspaces'])}   "
             f"files: {rp['files_indexed']}")
    c = r["counts"]
    L.append(f"confirmed {c['confirmed']}, conditional {c['conditional']}, inferred {c['inferred']}, "
             f"recommended {c['recommended']}, unresolved {c['unresolved']}")
    if r["discovery"]["status"] == "partial":
        L.append(f"DISCOVERY PARTIAL: {'; '.join(r['discovery']['gaps'])}")

    def row(g):
        where = "" if g["working_directory"] == "." else f" [{g['working_directory']}]"
        ci = " CI" if g["in_ci"] else ""
        src = f"{g['source']['file']}" + (f":{g['source']['line']}" if g['source']['line'] else "")
        return f"  - {g['id']}{where}{ci}  ({', '.join(g['categories'])})\n      {g['command'] or '(no local command)'}   <{src}>"
    for title, key in (("CONFIRMED", "confirmed_gates"), ("CONDITIONAL (conditions apply)", "conditional_gates"),
                       ("INFERRED CANDIDATES (not project-defined)", "inferred_candidates")):
        if r[key]:
            total = r["truncated_lists"].get(key, {}).get("total", len(r[key]))
            L.append(f"\n{title}:")
            L += [row(g) for g in r[key][:25]]
            if total > 25:
                L.append(f"  … {total - 25} more (use --json --no-limit)")
    if r["recommended_missing_gates"]:
        L.append("\nRECOMMENDED MISSING (no project command exists):")
        L += [f"  - {x['category']}: {x['reason']} (e.g. {', '.join(x['example_tools'])})" for x in r["recommended_missing_gates"]]
    if r["execution_dependencies"]:
        L.append(f"\nDEPENDENCIES: {len(r['execution_dependencies'])} declared ordering/invocation edges (see --json)")
    if r["dependency_cycles"]:
        L.append(f"CYCLES: {r['dependency_cycles']}")
    if r["potential_side_effects"]:
        L.append("\nSIDE EFFECTS:")
        L += [f"  - {x['id']}: {'; '.join(x['effects'])}" for x in r["potential_side_effects"][:15]]
    if r["unresolved_configuration"]:
        L.append("\nUNRESOLVED:")
        L += [f"  - {x['file']}: {x['issue']}" for x in r["unresolved_configuration"][:15]]
    ca = r.get("change_analysis")
    if ca:
        L.append(f"\nCHANGE: {ca['changed_files']} files; modules {ca['owning_modules']}; dependents {ca['dependent_modules']}; "
                 f"dependency info {ca['dependency_information']}")
        totals = {k: r["truncated_lists"].get(f"change_analysis.{k}", {}).get("total", len(ca[k]))
                  for k in ("relevant_gates", "possibly_relevant_gates")}
        L.append(f"  relevant ({totals['relevant_gates']}): {', '.join(x['id'] for x in ca['relevant_gates'][:20]) or '-'}"
                 + (", … (use --json --no-limit)" if totals["relevant_gates"] > 20 else ""))
        L.append(f"  possibly relevant (not excluded): {totals['possibly_relevant_gates']}")
        L += [f"  note: {x}" for x in ca["notes"]]
    scope = (ca or {}).get("verification_scope") or r.get("verification_scope")
    if scope:
        L.append(f"\nSCOPE ({scope['tier']}): run ({scope['run_for_this_change_total']}) {shorten(scope['run_for_this_change'], 40)}")
        L.append(f"  required before merge ({scope['required_before_merge_total']}): {shorten(scope['required_before_merge'], 40)}")
    L.append("\nLIMITATIONS:")
    L += [f"  - {x}" for x in r["limitations"]]
    return "\n".join(L)


def split_paths(data: bytes, *, nul_only: bool) -> list[str]:
    """Changed paths from raw input: NUL-delimited, or one per line when allowed and no NUL is present."""
    if nul_only and data and not data.endswith(b"\0"):
        raise ValueError("expected NUL-delimited paths (for example from git diff --name-only -z)")
    if b"\0" in data:
        parts = data.split(b"\0")
    else:
        parts = [ln.rstrip(b"\r") for ln in data.split(b"\n")]
        if any(p.startswith(b'"') for p in parts):
            raise ValueError("input contains Git-quoted paths; use --changed-files-from0 with git's -z output")
    return [os.fsdecode(p) for p in parts if p]


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Static, read-only discovery of a repository's quality gates.")
    ap.add_argument("--repo", default=".", help="repository root (default: current directory)")
    ap.add_argument("--json", action="store_true", help="print JSON instead of the summary")
    ap.add_argument("--details", action="store_true", help="include evidence lines (recipes, CI step scripts)")
    src = ap.add_mutually_exclusive_group()
    src.add_argument("--changed-files", nargs="*", metavar="PATH",
                     help="repository-relative changed paths, or '-' to read them from stdin (NUL-delimited, or one per line)")
    src.add_argument("--changed-files-from0", metavar="FILE",
                     help="read NUL-delimited changed paths from FILE or '-' (stdin); safe for every file name")
    ap.add_argument("--risk", choices=["trivial", "ordinary", "significant", "critical"], help="task risk tier from AGENTS.md")
    ap.add_argument("--exclude", action="append", default=[], metavar="GLOB",
                    help="repository-relative directory glob to skip (repeatable), e.g. 'benchmarks/*'")
    ap.add_argument("--include-fixtures", action="store_true",
                    help="also inspect testdata/fixtures directories (skipped by default)")
    ap.add_argument("--no-limit", action="store_true",
                    help=f"do not shorten output lists (default: {LIST_CAP} entries; truncated_lists reports what was left out)")
    args = ap.parse_args(argv)
    changed = None
    try:
        if args.changed_files_from0 == "-":
            changed = split_paths(sys.stdin.buffer.read(), nul_only=True)
        elif args.changed_files_from0 is not None:
            with open(args.changed_files_from0, "rb") as fh:
                changed = split_paths(fh.read(), nul_only=True)
        elif args.changed_files == ["-"]:
            changed = split_paths(sys.stdin.buffer.read(), nul_only=False)
        elif args.changed_files is not None:
            changed = [c for c in args.changed_files if c]
    except (OSError, ValueError) as e:
        ap.error(f"changed files: {e}")
    sys.setrecursionlimit(3000)
    r = build(args.repo, changed, args.risk, args.details, args.exclude, args.include_fixtures, args.no_limit)
    text = json.dumps(r, indent=1, default=str) if args.json else human(r)
    print(text.encode("utf-8", "backslashreplace").decode("utf-8"))  # file names may not be valid UTF-8
    return 0


if __name__ == "__main__":
    sys.exit(main())
