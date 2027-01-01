"""Regression tests for scripts/quality_gates.py (static fixtures only; nothing in them is executed).

Run: python3 -I -m unittest discover -s ~/.pi/agent/skills/project-onboarding/tests -v
Status: the tests marked "Phase 3.4" were written without being executed.
"""
import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "scripts", "quality_gates.py")
SCHEMA = os.path.join(HERE, "..", "scripts", "quality_gates.schema.json")
FIX = os.path.join(HERE, "fixtures")
_spec = importlib.util.spec_from_file_location("qg", SCRIPT)
qg = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(qg)


def call(repo, *extra, stdin=b""):
    return subprocess.run([sys.executable, "-I", SCRIPT, "--repo", repo, *extra],
                          input=stdin, capture_output=True, timeout=120)


def run(repo, *extra, stdin=b""):
    p = call(repo, "--json", *extra, stdin=stdin)
    assert p.returncode == 0, p.stderr.decode("utf-8", "replace")
    return json.loads(p.stdout)


def write(root, rel, text):
    p = os.path.join(root, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w") as fh:
        fh.write(text)


def all_gates(r):
    return r["confirmed_gates"] + r["conditional_gates"] + r["inferred_candidates"]


def tree_hash(d):
    h = hashlib.sha256()
    for root, dirs, files in sorted(os.walk(d)):
        dirs.sort()
        for n in sorted(files):
            p = os.path.join(root, n)
            h.update(p.encode())
            with open(p, "rb") as fh:
                h.update(fh.read())
    return h.hexdigest()


class TestPolyglotFixture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.before = tree_hash(os.path.join(FIX, "poly"))
        cls.r = run(os.path.join(FIX, "poly"), "--details")
        cls.g = {g["id"]: g for g in all_gates(cls.r)}

    def test_nothing_executed_or_modified(self):
        self.assertFalse(os.path.exists(os.path.join(FIX, "poly", "PWNED")))
        self.assertEqual(tree_hash(os.path.join(FIX, "poly")), self.before)

    def test_secret_values_never_appear(self):
        self.assertNotIn("super-secret-value", json.dumps(self.r))
        self.assertIn("secrets.TEST_DATABASE_URL", self.g["ci:ci:go:4"]["env_var_names"])

    def test_ecosystems_and_fixture_exclusion(self):
        self.assertTrue({"go", "javascript", "python"} <= set(self.r["detected_ecosystems"]))
        self.assertIn("testdata", self.r["repository"]["excluded_directories"])
        self.assertFalse(any("testdata" in g["id"] for g in all_gates(self.r)))

    def test_github_actions_parsing(self):
        vet, test = self.g["ci:ci:go:3"], self.g["ci:ci:go:4"]
        self.assertEqual((vet["command"], vet["working_directory"], vet["classification"]), ("go vet ./...", "svc/go", "confirmed_ci"))
        self.assertIn("race_detection", test["categories"])
        self.assertTrue(any("db" in s for s in test["external_services"]))
        self.assertTrue(test["isolation_required"])
        self.assertIn("go 1.27", test["prerequisites"])
        lint = self.g["ci:ci:lint:1"]
        self.assertIsNone(lint["command"])
        self.assertIn("linting", lint["categories"])
        node_lint = self.g["ci:ci:node:2"]
        self.assertTrue(any("matrix" in c for c in node_lint["conditions"]))
        self.assertTrue(any("job if" in c for c in node_lint["conditions"]))
        deploy = [g for g in all_gates(self.r) if g["id"].startswith("ci:ci:deploy")]
        self.assertFalse(deploy and "project_specific_check" not in deploy[0]["categories"], "a deploy step is not a gate")

    def test_ci_dependencies_and_invocation(self):
        kinds = {(e["before"], e["after"], e["kind"]) for e in self.r["execution_dependencies"]}
        self.assertIn(("ci:ci:go:3", "ci:ci:go:4", "step order within CI job"), kinds)
        self.assertTrue(any(e["kind"] == "CI job needs" and e["after"].startswith("ci:ci:node") for e in self.r["execution_dependencies"]))
        self.assertTrue(self.g["make:check"]["in_ci"], "make check is invoked by CI")
        self.assertTrue(any(k[2].startswith("invokes (make check)") for k in kinds))

    def test_makefile(self):
        self.assertIn("make:fmt", self.g)
        self.assertIn("make:audit", self.g, "targets from included makefiles")
        self.assertIn("dependency_vulnerability", self.g["make:audit"]["categories"])
        deps = {(e["before"], e["after"]) for e in self.r["execution_dependencies"] if e["kind"] == "Makefile prerequisite"}
        self.assertTrue({("make:fmt", "make:check"), ("make:test", "make:check")} <= deps)
        self.assertNotIn("make:trap", self.g, "a target without a verification command is not a gate")

    def test_node_workspaces_and_lifecycle(self):
        t = self.g["npm:test"]
        self.assertTrue(any("pretest" in e for e in t["side_effects"]))
        self.assertTrue(any("postinstall" in u["issue"] for u in self.r["unresolved_configuration"]))
        edges = {(e["from"], e["to"]) for e in self.r["workspace_dependencies"]}
        self.assertIn(("packages/b", "packages/a"), edges)

    def test_python_go_inference(self):
        self.assertIn("tox:py:lint", self.g)
        self.assertEqual(self.g["tox:py:lint"]["classification"], "confirmed_project")
        self.assertIn("hatch:py:default:cov", self.g)
        self.assertTrue(any(g["id"].startswith("infer:py:py:hypothesis") for g in all_gates(self.r)))
        fuzz = [g for g in all_gates(self.r) if "fuzz_testing" in g["categories"]]
        self.assertTrue(fuzz and fuzz[0]["classification"] == "inferred_candidate")

    def test_precommit_and_docs(self):
        pc = self.g["precommit:all"]
        self.assertIn("secret_scanning", pc["categories"])
        self.assertTrue(any("documented_by" in g and any("AGENTS.md" in s for s in g["documented_by"])
                            for g in all_gates(self.r)))

    def test_recommendations_are_not_commands(self):
        cats = {x["category"] for x in self.r["recommended_missing_gates"]}
        self.assertTrue({"migration_verification", "api_schema_compatibility"} <= cats)
        self.assertNotIn("secret_scanning", cats, "pre-commit gitleaks covers it")
        for x in self.r["recommended_missing_gates"]:
            self.assertNotIn("command", x)

    def test_change_analysis_is_conservative(self):
        r = run(os.path.join(FIX, "poly"), "--changed-files", "packages/a/index.ts", "--risk", "trivial")
        ca = r["change_analysis"]
        self.assertIn("packages/a", ca["owning_modules"])
        self.assertIn("packages/b", ca["dependent_modules"])
        ids_rel = {x["id"] for x in ca["relevant_gates"]}
        ids_pos = {x["id"] for x in ca["possibly_relevant_gates"]}
        self.assertIn("npm:packages/b:test", ids_rel)
        self.assertEqual(len(ids_rel | ids_pos), len(all_gates(r)), "no gate is ever dropped")
        scope = ca["verification_scope"]
        ci_ids = {g["id"] for g in all_gates(r) if g["in_ci"] and g["classification"] in ("confirmed_ci", "confirmed_project")}
        self.assertTrue(ci_ids <= set(scope["required_before_merge"]), "a tier never removes CI gates")

    def test_repository_wide_change(self):
        r = run(os.path.join(FIX, "poly"), "--changed-files", "./.github/workflows/ci.yml")
        self.assertEqual(r["change_analysis"]["repository_wide_changes"], [".github/workflows/ci.yml"])
        self.assertEqual(r["change_analysis"]["possibly_relevant_gates"], [])

    def test_schema(self):
        try:
            import jsonschema
        except ImportError:
            self.skipTest("jsonschema not installed")
        with open(SCHEMA) as fh:
            jsonschema.Draft202012Validator(json.load(fh)).validate(self.r)


class TestOtherFixtures(unittest.TestCase):
    def test_gitlab(self):
        r = run(os.path.join(FIX, "gitlab"))
        g = {x["id"]: x for x in all_gates(r)}
        self.assertIn("ci:gitlab:unit", g)
        self.assertNotIn("ci:gitlab:.template", g)
        self.assertTrue(any("rules" in c for c in g["ci:gitlab:unit"]["conditions"]))
        self.assertTrue(any("include" in u["issue"] for u in r["unresolved_configuration"]))
        self.assertIn(("ci:gitlab:compile", "ci:gitlab:unit"),
                      {(e["before"], e["after"]) for e in r["execution_dependencies"]})

    def test_cycle_detected(self):
        r = run(os.path.join(FIX, "cycle"))
        self.assertTrue(r["dependency_cycles"])

    def test_malformed_inputs_reported_not_fatal(self):
        r = run(os.path.join(FIX, "malformed"))
        issues = " ".join(u["issue"] for u in r["unresolved_configuration"])
        self.assertIn("YAML parse error", issues)
        self.assertIn("JSON parse error", issues)


class TestSafety(unittest.TestCase):
    def test_symlink_outside_repository_not_followed(self):
        with tempfile.TemporaryDirectory() as outside, tempfile.TemporaryDirectory() as repo:
            with open(os.path.join(outside, "package.json"), "w") as fh:
                json.dump({"name": "outside", "scripts": {"test": "jest"}}, fh)
            os.symlink(outside, os.path.join(repo, "linked"))
            os.symlink(os.path.join(outside, "package.json"), os.path.join(repo, "package.json"))
            r = run(repo)
            self.assertEqual(all_gates(r), [])
            self.assertGreaterEqual(r["repository"]["symlinks_skipped"], 1)

    def test_size_limit(self):
        with tempfile.TemporaryDirectory() as repo:
            with open(os.path.join(repo, "package.json"), "w") as fh:
                fh.write('{"scripts":{"test":"jest"},"x":"' + "a" * (qg.MAX_FILE_BYTES + 10) + '"}')
            r = run(repo)
            self.assertEqual(all_gates(r), [])

    def test_classification_does_not_trust_names_alone(self):
        cats, _ = qg.classify("rm -rf build", "test-db-down")
        self.assertNotIn("unit_testing", cats)
        self.assertIn("deletes or rewrites files or history", qg.side_effects("rm -rf build"))


class TestWorkflowEnvNames(unittest.TestCase):
    """Phase 3.6: names declared in env mappings and the names their values reference, never the values."""

    def test_workflow_job_and_step_env_are_handled_alike(self):
        with tempfile.TemporaryDirectory() as repo:
            write(repo, ".github/workflows/ci.yml", """
name: ci
on: push
env:
  WF_KEY: ${{ secrets.WF_SECRET }}
jobs:
  t:
    runs-on: x
    env:
      JOB_KEY: ${{ vars.JOB_VAR }}
    steps:
      - run: go test ./a
        env:
          STEP_KEY: ${{ secrets.STEP_SECRET }}
          LITERAL: postgres://user:hunter2@db/x
          NUMBER: 8080
      - run: go test ./b
""")
            r = run(repo, "--details")
        g = {x["id"]: x for x in all_gates(r)}
        shared = {"WF_KEY", "secrets.WF_SECRET", "JOB_KEY", "vars.JOB_VAR"}
        self.assertEqual(set(g["ci:ci:t:1"]["env_var_names"]),
                         shared | {"STEP_KEY", "secrets.STEP_SECRET", "LITERAL", "NUMBER"})
        self.assertEqual(set(g["ci:ci:t:2"]["env_var_names"]), shared, "step env stays with its step")
        self.assertNotIn("hunter2", json.dumps(r))
        self.assertNotIn("8080", json.dumps(r))

    def test_only_reference_names_are_taken_from_expressions(self):
        self.assertEqual(qg.declared_env({"A": "${{ secrets.ONE || secrets.TWO }}"}), ["A", "secrets.ONE", "secrets.TWO"])
        self.assertEqual(qg.declared_env({"A": "x-${{ secrets['ONE'] }}-${{ vars.V }}"}), ["A", "secrets.ONE", "vars.V"])
        self.assertEqual(qg.declared_env({"A": "${{ format('{0}@db', secrets.ONE) }}"}), ["A", "secrets.ONE"])
        self.assertEqual(qg.declared_env({"A": "${{ github.ref == 'secrets.NOT_A_REF' && 'private text' }}"}), ["A"])
        self.assertEqual(qg.declared_env({"A": "${{ steps.x.outputs.secrets.NO }} secrets.PLAIN_TEXT"}), ["A"])
        self.assertEqual(qg.declared_env({"A": "${{ secrets[matrix.name] }}"}), ["A"], "dynamic names are not guessed")
        self.assertEqual(qg.declared_env({True: None, 2: 3}), ["2", "True"])
        self.assertEqual(qg.declared_env("${{ matrix.env }}"), [])

    def test_references_in_commands_still_work(self):
        self.assertEqual(qg.env_names("tool --token ${{ secrets.T }} --url $BASE_URL"), ["BASE_URL", "secrets.T"])


class TestChangedFileInput(unittest.TestCase):
    """Phase 3.4: changed paths are taken verbatim."""
    ODD = ["packages/a/with space.ts", "packages/a/tab\there.ts", "packages/a/new\nline.ts", " lead.ts", "trail.ts "]

    def plan(self, paths):
        data = b"".join(os.fsencode(p) + b"\0" for p in paths)
        return run(os.path.join(FIX, "poly"), "--changed-files-from0", "-", "--risk", "ordinary", stdin=data)["change_analysis"]

    def test_nul_input_keeps_every_name(self):
        self.assertEqual(qg.split_paths(b"".join(os.fsencode(p) + b"\0" for p in self.ODD), nul_only=True), self.ODD)
        ca = self.plan(self.ODD)
        self.assertEqual(ca["changed_files"], len(self.ODD))
        self.assertEqual(ca["owning_modules"], [".", "packages/a"])
        self.assertEqual(ca["rejected_paths"], 0)

    def test_nul_input_from_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = os.path.join(tmp, "list")
            with open(p, "wb") as fh:
                fh.write(b"packages/a/with space.ts\0")
            ca = run(os.path.join(FIX, "poly"), "--changed-files-from0", p)["change_analysis"]
        self.assertEqual((ca["changed_files"], ca["owning_modules"]), (1, ["packages/a"]))

    def test_undecodable_name_is_kept(self):
        r = run(os.path.join(FIX, "poly"), "--changed-files-from0", "-", stdin=b"packages/a/\xff.ts\0")
        self.assertEqual(r["change_analysis"]["changed_files"], 1)

    def test_rename_and_deletion_are_plain_paths(self):
        ca = self.plan(["packages/a/removed.ts", "packages/b/renamed.ts", "packages/b/renamed.ts"])
        self.assertEqual(ca["changed_files"], 2, "missing files count, duplicates do not")
        self.assertEqual(ca["owning_modules"], ["packages/a", "packages/b"])

    def test_empty_change_set_is_reported(self):
        ca = self.plan([])
        self.assertEqual(ca["changed_files"], 0)
        self.assertTrue(any("empty change set" in n for n in ca["notes"]))

    def test_non_nul_input_is_refused(self):
        p = call(os.path.join(FIX, "poly"), "--changed-files-from0", "-", stdin=b"a.ts\nb.ts\n")
        self.assertEqual(p.returncode, 2)
        self.assertIn(b"NUL-delimited", p.stderr)

    def test_stdin_fallback_is_one_path_per_line(self):
        self.assertEqual(qg.split_paths(b"a b.ts\nc.ts\n", nul_only=False), ["a b.ts", "c.ts"])
        self.assertEqual(qg.split_paths(b"a b.ts\0c.ts\0", nul_only=False), ["a b.ts", "c.ts"])
        with self.assertRaises(ValueError):
            qg.split_paths(b'"tab\\there.ts"\n', nul_only=False)

    def test_paths_outside_the_repository_are_counted(self):
        ca = self.plan(["../x.ts", "/etc/hostname", os.path.join(os.path.realpath(FIX), "poly", "packages/a/i.ts")])
        self.assertEqual((ca["changed_files"], ca["rejected_paths"]), (1, 2))


class TestCompleteness(unittest.TestCase):
    """Phase 3.4: nothing is left out silently."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.n = qg.LIST_CAP + 15
        steps = "".join(f"      - run: go test ./pkg{i}\n" for i in range(cls.n))
        write(cls.tmp.name, ".github/workflows/ci.yml",
              "name: ci\non: push\njobs:\n  t:\n    runs-on: x\n    steps:\n" + steps)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_required_gates_are_never_shortened(self):
        r = run(self.tmp.name, "--risk", "critical")
        scope = r["verification_scope"]
        self.assertEqual(len(set(scope["required_before_merge"])), self.n)
        self.assertEqual(scope["required_before_merge_total"], self.n)
        self.assertEqual(len(scope["run_for_this_change"]), self.n)

    def test_shortened_lists_are_declared(self):
        r = run(self.tmp.name)
        self.assertEqual(len(r["confirmed_gates"]), qg.LIST_CAP)
        self.assertEqual(r["truncated_lists"]["confirmed_gates"], {"total": self.n, "shown": qg.LIST_CAP, "omitted": 15})
        full = run(self.tmp.name, "--no-limit")
        self.assertEqual(len(full["confirmed_gates"]), self.n)
        self.assertEqual(full["truncated_lists"], {})

    def test_summary_states_what_it_leaves_out(self):
        text = call(self.tmp.name, "--risk", "critical").stdout.decode()
        self.assertIn(f"required before merge ({self.n})", text)
        self.assertIn(f"{self.n - 40} more not shown", text)

    def test_discovery_gaps(self):
        self.assertEqual(run(self.tmp.name)["discovery"], {"status": "no_known_gaps", "gaps": []})
        r = run(os.path.join(FIX, "malformed"))
        self.assertEqual(r["discovery"]["status"], "partial")
        self.assertTrue(r["discovery"]["gaps"])

    def test_dependency_information_never_claims_completeness(self):
        info = run(os.path.join(FIX, "poly"), "--changed-files", "packages/a/i.ts")["change_analysis"]["dependency_information"]
        self.assertTrue(info.startswith("partial:"), info)
        with tempfile.TemporaryDirectory() as repo:
            write(repo, "a/package.json", '{"name": "a"}')
            write(repo, "b/package.json", '{"name": "b"}')
            info = run(repo, "--changed-files", "a/i.ts")["change_analysis"]["dependency_information"]
        self.assertTrue(info.startswith("unknown:"), info)


@unittest.skipUnless(hasattr(os, "mkfifo"), "needs named pipes")
class TestSpecialFiles(unittest.TestCase):
    """Phase 3.4: a named pipe must not block discovery (the call would end with TimeoutExpired)."""

    def test_fifo_is_not_opened(self):
        with tempfile.TemporaryDirectory() as repo:
            os.mkfifo(os.path.join(repo, "package.json"))
            os.makedirs(os.path.join(repo, ".github", "workflows"))
            os.mkfifo(os.path.join(repo, ".github", "workflows", "ci.yml"))
            p = subprocess.run([sys.executable, "-I", SCRIPT, "--repo", repo, "--json"], capture_output=True, timeout=20)
            r = json.loads(p.stdout)
        self.assertEqual(r["repository"]["special_files_skipped"], 2)
        self.assertEqual(r["discovery"]["status"], "partial")

    def test_read_rejects_a_fifo_that_replaced_a_file_after_the_walk(self):
        with tempfile.TemporaryDirectory() as root:
            write(root, "Makefile", "test:\n\tgo test ./...\n")
            repo = qg.Repo(root)
            os.remove(os.path.join(root, "Makefile"))
            os.mkfifo(os.path.join(root, "Makefile"))
            self.assertIsNone(repo.read("Makefile"))
            self.assertEqual(repo.unread["Makefile"], "not a regular file")

    def test_oversized_file_is_a_reported_gap(self):
        with tempfile.TemporaryDirectory() as repo:
            write(repo, "package.json", '{"x":"' + "a" * (qg.MAX_FILE_BYTES + 10) + '"}')
            r = run(repo)
        self.assertTrue(any(u["file"] == "package.json" and "larger than" in u["issue"] for u in r["unresolved_configuration"]))
        self.assertEqual(r["discovery"]["status"], "partial")


if __name__ == "__main__":
    unittest.main()
