"""Deterministic tests for scripts/latest_version.py (no public network).

Run: python3 -I -m unittest discover -s ~/.pi/agent/skills/latest-stable-version/tests -v
Live smoke tests run only with LSV_LIVE=1.
"""
import contextlib
import functools
import hashlib
import http.server
import importlib.util
import io
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "scripts", "latest_version.py")
_spec = importlib.util.spec_from_file_location("lv", SCRIPT)
lv = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(lv)


class FakeNet:
    """Replace HTTP and tool execution; record every URL and command."""

    def __init__(self, routes=None, tools=None):
        self.routes, self.tools = routes or {}, tools or (lambda argv, **kw: None)
        self.urls, self.cmds = [], []

    def http_get(self, url, accept=None, max_bytes=lv.MAX_BYTES, timeout=None):
        self.urls.append(url)
        for prefix, val in self.routes.items():
            if url.startswith(prefix):
                if isinstance(val, Exception):
                    raise val
                return val if isinstance(val, bytes) else json.dumps(val).encode()
        raise lv.NotFound(f"no fixture for {url}")

    def http_head(self, url, timeout=None):
        self.urls.append("HEAD " + url)
        for prefix, val in self.routes.items():
            if prefix.startswith("HEAD ") and url.startswith(prefix[5:]):
                if isinstance(val, Exception):
                    raise val
                return val
        raise lv.NotFound(f"no fixture for HEAD {url}")

    def run_tool(self, argv, **kw):
        self.cmds.append((argv, kw))
        r = self.tools(argv, **kw)
        if r is None:
            raise AssertionError(f"unexpected tool call {argv}")
        return r

    def __enter__(self):
        self._saved = lv.http_get, lv.run_tool, lv.http_head
        lv.http_get, lv.run_tool, lv.http_head = self.http_get, self.run_tool, self.http_head
        return self

    def __exit__(self, *exc):
        lv.http_get, lv.run_tool, lv.http_head = self._saved


def run_main(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            rc = lv.main(argv)
        except SystemExit as e:  # argparse rejected the arguments
            return e.code, None
        finally:
            lv._DEADLINE = None  # main() sets a run deadline; do not leak it into other tests
    return rc, json.loads(out.getvalue())


def done(stdout="", rc=0, stderr=""):
    return subprocess.CompletedProcess([], rc, stdout, stderr)


# ---------------------------------------------------------------- ordering

class TestOrdering(unittest.TestCase):
    def test_semver_precedence_spec_example(self):
        seq = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2",
               "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.9.0", "1.10.0", "2.0.0"]
        self.assertEqual(sorted(seq, key=lambda v: lv.SemVer(v).key()), seq)
        self.assertEqual(lv.SemVer("1.0.0+build.5").key(), lv.SemVer("1.0.0").key())
        self.assertIsNone(lv.semver_or_none("1.0"))
        self.assertIsNone(lv.semver_or_none("01.0.0"))

    MAVEN_SPEC = [  # https://maven.apache.org/pom.html#version-order-specification
        ("1", "<", "1.1"), ("1-snapshot", "<", "1"), ("1", "<", "1-sp"), ("1-foo2", "<", "1-foo10"),
        ("1.foo", "=", "1-foo"), ("1-foo", "<", "1-1"), ("1-1", "<", "1.1"),
        ("1.ga", "=", "1-ga"), ("1-ga", "=", "1-0"), ("1-0", "=", "1_0"), ("1_0", "=", "1.0"), ("1.0", "=", "1"),
        ("1-sp", ">", "1-ga"), ("1-sp.1", ">", "1-ga.1"), ("1-sp-1", "<", "1-ga-1"), ("1-a1", "=", "1-alpha-1"),
        ("1.0-alpha1", "=", "1.0-ALPHA1"), ("1.7", ">", "1.K"), ("5.zebra", ">", "5.aardvark"),
        ("1.0.0", "=", "1"), ("1.final", "=", "1"), ("1.", "=", "1"), ("1-", "=", "1"), ("1_", "=", "1"),
        ("1.0.0-foo.0.0", "=", "1-foo"), ("1.0.0-0.0.0", "=", "1"),
        ("1-alpha", "<", "1-a1"), ("1-a1", "<", "1-beta"), ("1-beta", "<", "1-b1"), ("1-b1", "<", "1-milestone"),
        ("1-milestone", "<", "1-m1"), ("1-m1", "<", "1-rc"), ("1-rc", "=", "1-cr"), ("1-rc", "<", "1-snapshot"),
        ("1-snapshot", "<", "1-release"), ("1-release", "<", "1-sp"),
    ]

    def test_maven_spec_examples(self):
        sym = {-1: "<", 0: "=", 1: ">"}
        for a, op, b in self.MAVEN_SPEC:
            with self.subTest(a=a, b=b):
                self.assertEqual(sym[lv.MavenVersion(a).cmp(lv.MavenVersion(b))], op)
                self.assertEqual(sym[lv.MavenVersion(b).cmp(lv.MavenVersion(a))], {"<": ">", ">": "<", "=": "="}[op])

    def test_maven_classification(self):
        self.assertEqual(lv.MavenVersion("2.0-rc1").classify(), "prerelease")
        self.assertEqual(lv.MavenVersion("6.0.0-M3").classify(), "prerelease")
        self.assertEqual(lv.MavenVersion("1.0-SNAPSHOT").classify(), "prerelease")
        self.assertEqual(lv.MavenVersion("21-ea+5").classify(), "prerelease")
        self.assertEqual(lv.MavenVersion("33.8.0-jre").classify(), "variant")
        self.assertEqual(lv.MavenVersion("5.3.20.RELEASE").classify(), "release")
        self.assertEqual(lv.MavenVersion("2.17.1").classify(), "release")

    def test_nuget(self):
        k = lambda v: lv.NuGetVersion(v).key()
        self.assertEqual(k("1.0.0-Beta"), k("1.0.0-beta"))
        self.assertGreater(k("1.0.0.1"), k("1.0.0"))
        self.assertEqual(k("1.0"), k("1.0.0.0"))
        self.assertGreater(k("1.0.0-beta.10"), k("1.0.0-beta.9"))
        self.assertGreater(k("1.0.0"), k("1.0.0-rc.1"))
        self.assertEqual(k("1.0.0+meta"), k("1.0.0"))

    def test_pep440_via_packaging(self):
        from packaging.version import Version
        self.assertTrue(Version("2.0rc1").is_prerelease)
        self.assertTrue(Version("2.0.dev3").is_prerelease)
        self.assertFalse(Version("2.0.post1").is_prerelease)
        self.assertGreater(Version("2.0.post1"), Version("2.0"))
        self.assertGreater(Version("1.10"), Version("1.9"))

    def test_go_versions(self):
        k = lv.go_toolchain_key
        self.assertLess(k("go1.21rc1"), k("go1.21.0"))
        self.assertLess(k("go1.9"), k("go1.10"))
        self.assertLess(k("go1.21beta1"), k("go1.21rc1"))
        self.assertLess(lv.go_lang_key("1.21"), lv.go_lang_key("1.21rc1"))
        self.assertLess(lv.go_lang_key("1.25"), lv.go_lang_key("1.27.0"))
        self.assertIsNone(k("1.21"))


# ---------------------------------------------------------------- selection

NODE_INDEX = [
    {"version": "v28.0.0-nightly2026", "lts": False},
    {"version": "v27.0.0-alpha.1", "lts": False},
    {"version": "v27.1.0", "lts": False},
    {"version": "v26.15.0", "lts": "Lithium"},
    {"version": "v24.24.0", "lts": "Krypton"},
    {"version": "garbage", "lts": False},
]


def pypi_doc(releases):
    return {"info": {"version": "x"}, "releases": releases}


def f(yanked=False, rp=None):
    return {"yanked": yanked, "requires_python": rp}


class TestSelection(unittest.TestCase):
    def test_node_lts_vs_current_and_prerelease(self):
        with FakeNet({"https://nodejs.org/dist/index.json": NODE_INDEX,
                      "https://raw.githubusercontent.com/nodejs/Release": {}}):
            rc, r = run_main(["node"])
        self.assertEqual(rc, 0)
        self.assertEqual(r["latest_stable"], "v27.1.0")
        self.assertEqual(r["latest_lts"], "v26.15.0 (Lithium)")
        self.assertIn("v27.0.0-alpha.1", r["excluded_versions"]["prerelease"])

    def test_pypi_prerelease_yanked_requires_python(self):
        doc = pypi_doc({
            "3.0.0rc1": [f()], "2.2.0": [f(yanked=True), f(yanked=True)], "2.1.0": [f(rp=">=3.12")],
            "2.0.0": [f(rp=">=3.8")], "1.0": [], "not-a-version!": [f()]})
        with FakeNet({"https://pypi.org/pypi/demo/json": doc,
                      "https://pypi.org/simple/demo/": {"project-status": {"status": "active"}}},
                     tools=lambda argv, **kw: done("")):
            rc, r = run_main(["pypi", "demo", "--public", "--python", "3.10", "--current", "2.2.0"])
        self.assertEqual(r["latest_stable"], "2.1.0")
        self.assertEqual(r["latest_compatible"], "2.0.0")
        self.assertEqual(r["excluded_versions"]["yanked"], ["2.2.0"])
        self.assertEqual(r["excluded_versions"]["prerelease"], ["3.0.0rc1"])
        self.assertEqual(r["current_status"], "yanked")
        self.assertEqual(rc, 0)

    def test_pypi_deprecated_project_status(self):
        with FakeNet({"https://pypi.org/pypi/old/json": pypi_doc({"1.0": [f()]}),
                      "https://pypi.org/simple/old/": {"project-status": {"status": "deprecated", "reason": "use new"}}},
                     tools=lambda argv, **kw: done("")):
            rc, r = run_main(["pypi", "old", "--public"])
        self.assertIn("deprecated", r["deprecation"])

    def test_crate_yanked_and_rust_version(self):
        lines = "\n".join(json.dumps(x) for x in [
            {"vers": "1.0.0", "yanked": False, "rust_version": "1.56"},
            {"vers": "1.1.0", "yanked": False, "rust_version": "1.70"},
            {"vers": "1.2.0", "yanked": True, "rust_version": "1.60"},
            {"vers": "2.0.0-beta.1", "yanked": False},
        ]) + "\n{not json}\n"
        with FakeNet({"https://index.crates.io/de/mo/demo": lines.encode()}):
            rc, r = run_main(["crate", "demo", "--public", "--rust", "1.65"])
        self.assertEqual(r["latest_stable"], "1.1.0")
        self.assertEqual(r["latest_compatible"], "1.0.0")
        self.assertEqual(r["excluded_versions"]["yanked"], ["1.2.0"])
        self.assertEqual(r["excluded_versions"]["prerelease"], ["2.0.0-beta.1"])
        self.assertEqual(r["verification_status"], "partial")  # malformed line reported
        self.assertEqual(rc, 3)

    def test_pub_retracted_and_discontinued(self):
        doc = {"latest": {"version": "2.0.0"}, "versions": [
            {"version": "2.1.0", "retracted": True}, {"version": "2.0.0"}, {"version": "3.0.0-dev.1"}]}
        with FakeNet({"https://pub.dev/api/packages/demo/options": {"isDiscontinued": True, "replacedBy": "neo"},
                      "https://pub.dev/api/packages/demo": doc}):
            rc, r = run_main(["pub", "demo", "--public"])
        self.assertEqual(r["latest_stable"], "2.0.0")
        self.assertEqual(r["excluded_versions"]["retracted"], ["2.1.0"])
        self.assertIn("discontinued", r["deprecation"])

    def test_nuget_unlisted_deprecated_prerelease(self):
        reg = {"items": [{"items": [
            {"catalogEntry": {"version": "1.0.0"}},
            {"catalogEntry": {"version": "1.1.0", "deprecation": {"reasons": ["Legacy"]}}},
            {"catalogEntry": {"version": "1.2.0", "listed": False}},
            {"catalogEntry": {"version": "2.0.0-preview.1"}},
        ]}]}
        with FakeNet({"https://api.nuget.org/v3/registration5-gz-semver2/demo.pkg/index.json": reg}):
            rc, r = run_main(["nuget", "Demo.Pkg", "--public", "--current", "1.1.0", "--project", tempfile.gettempdir()])
        self.assertEqual(r["latest_stable"], "1.0.0")
        self.assertEqual(r["excluded_versions"]["unlisted"], ["1.2.0"])
        self.assertEqual(r["excluded_versions"]["deprecated"], ["1.1.0"])
        self.assertTrue(r["current_status"].startswith("deprecated"))

    def test_dotnet_lts_and_preview(self):
        idx = {"releases-index": [
            {"channel-version": "12.0", "latest-release": "12.0.0-preview.1", "release-type": "lts", "support-phase": "preview"},
            {"channel-version": "11.0", "latest-release": "11.0.1", "release-type": "sts", "support-phase": "active"},
            {"channel-version": "10.0", "latest-release": "10.0.16", "release-type": "lts", "support-phase": "active"},
            {"channel-version": "8.0", "latest-release": "8.0.34", "release-type": "lts", "support-phase": "eol"}]}
        with FakeNet({"https://builds.dotnet.microsoft.com/": idx}):
            rc, r = run_main(["dotnet"])
        self.assertEqual((r["latest_stable"], r["latest_lts"]), ("11.0.1", "10.0.16"))
        self.assertEqual(r["excluded_versions"]["prerelease"], ["12.0.0-preview.1"])

    def test_maven_selection(self):
        xml = b"""<metadata><versioning><release>3.0.0-RC1</release><versions>
          <version>r09</version><version>2.9.0</version><version>2.10.0</version>
          <version>3.0.0-RC1</version><version>3.0.0-SNAPSHOT</version></versions></versioning></metadata>"""
        with FakeNet({"https://repo1.maven.org/maven2/org/demo/lib/maven-metadata.xml": xml}):
            rc, r = run_main(["maven", "org.demo:lib", "--public"])
        self.assertEqual(r["latest_stable"], "2.10.0")
        self.assertEqual(r["metadata_release"], "3.0.0-RC1")

    def test_go_module_retracted_deprecated_prerelease(self):
        def tools(argv, **kw):
            if argv[:2] == ["go", "env"]:
                return done(json.dumps({"GOPROXY": "https://proxy.golang.org,direct", "GOPRIVATE": "", "GONOPROXY": ""}))
            a = argv[3:]
            if "-versions" in a:
                path = a[-1]
                if path.endswith("/v2"):
                    return done(json.dumps({"Path": path}))
                vs = ["v1.0.0", "v1.1.0", "v1.2.0-rc.1"] + (["v1.3.0"] if "-retracted" in a else [])
                return done(json.dumps({"Path": path, "Versions": vs}))
            return done(json.dumps({"Path": "example.com/m", "Version": "v1.1.0", "Deprecated": "use example.com/n"}))
        with FakeNet(tools=tools) as net:
            rc, r = run_main(["go-module", "example.com/m", "--public", "--current", "v1.3.0"])
        self.assertEqual(r["latest_stable"], "v1.1.0")
        self.assertEqual(r["excluded_versions"]["retracted"], ["v1.3.0"])
        self.assertEqual(r["excluded_versions"]["prerelease"], ["v1.2.0-rc.1"])
        self.assertEqual(r["current_status"], "retracted")
        self.assertEqual(r["deprecation"], "use example.com/n")
        # Implicit toolchain download prevention and isolation.
        for argv, kw in net.cmds:
            self.assertEqual(kw["env"]["GOTOOLCHAIN"], "local")
            self.assertTrue(os.path.basename(kw["cwd"]) == "work" and "lsv-go-" in kw["cwd"])
        self.assertTrue(all(not os.path.exists(kw["cwd"]) for _, kw in net.cmds), "temp dir not cleaned up")


# ---------------------------------------------------------------- release dates

LEGACY_KEYS = {"ecosystem", "package", "current_version", "latest_stable", "latest_lts", "latest_compatible",
               "verification_status", "source_urls", "checked_at_utc", "excluded_versions", "limitations", "errors"}
DATE_KEYS = {"latest_stable_release_date", "latest_lts_release_date", "latest_compatible_release_date",
             "release_date_source"}


class TestReleaseDates(unittest.TestCase):
    def test_iso_date_normalisation(self):
        cases = {
            "2026-12-15T18:55:01.941Z": "2026-12-15T18:55:01.941Z",          # precision kept
            "2026-05-14T19:25:26.443000Z": "2026-05-14T19:25:26.443000Z",
            "2025-09-16T08:13:09.313+00:00": "2025-09-16T08:13:09.313Z",
            "2026-01-02T03:04:05.5+02:00": "2026-01-02T01:04:05.5Z",          # converted to UTC
            "Sun, 08 Nov 2026 14:10:58 GMT": "2026-11-08T14:10:58Z",          # HTTP-date
            "2026-12-08": "2026-12-08",                                        # date-only stays date-only
        }
        for raw, want in cases.items():
            self.assertEqual(lv.iso_date(raw), want, raw)
        for bad in ["1900-01-01T00:00:00+00:00", "2099-01-01", "2026-13-01", "2026-12-08T10:00:00",
                    "garbage", "", None, 20261208]:
            self.assertIsNone(lv.iso_date(bad), bad)

    def test_node_stable_and_lts_dates(self):
        idx = [{"version": "v27.0.0-alpha.1", "lts": False, "date": "2026-12-09"},
               {"version": "v27.1.0", "lts": False, "date": "2026-12-01"},
               {"version": "v26.15.0", "lts": "Lithium", "date": "2026-11-20"}]
        with FakeNet({"https://nodejs.org/dist/index.json": idx, "https://raw.githubusercontent.com/nodejs/Release": {}}):
            rc, r = run_main(["node"])
        self.assertEqual((r["latest_stable_release_date"], r["latest_lts_release_date"]), ("2026-12-01", "2026-11-20"))
        self.assertNotEqual(r["latest_stable_release_date"], "2026-12-09")  # not the prerelease's date
        self.assertEqual(rc, 0)

    def test_pypi_stable_compatible_dates_ignore_prerelease_and_yanked_files(self):
        doc = pypi_doc({
            "3.0.0rc1": [{"yanked": False, "upload_time_iso_8601": "2026-12-01T00:00:00Z"}],
            "2.1.0": [{"yanked": True, "upload_time_iso_8601": "2026-09-01T00:00:00Z", "requires_python": ">=3.12"},
                      {"yanked": False, "upload_time_iso_8601": "2026-10-02T10:00:00.5Z", "requires_python": ">=3.12"},
                      {"yanked": False, "upload_time_iso_8601": "2026-10-01T09:00:00.25Z", "requires_python": ">=3.12"}],
            "2.0.0": [{"yanked": False, "upload_time_iso_8601": "2026-01-05T00:00:00Z", "requires_python": ">=3.8"}]})
        with FakeNet({"https://pypi.org/pypi/demo/json": doc, "https://pypi.org/simple/demo/": {}},
                     tools=lambda a, **k: done("")):
            rc, r = run_main(["pypi", "demo", "--public", "--python", "3.10"])
        self.assertEqual(r["latest_stable_release_date"], "2026-10-01T09:00:00.25Z")  # earliest non-yanked file
        self.assertEqual(r["latest_compatible_release_date"], "2026-01-05T00:00:00Z")
        self.assertEqual(rc, 0)

    def _nuget(self, entry):
        reg = {"items": [{"items": [{"catalogEntry": entry}]}]}
        with FakeNet({"https://api.nuget.org/v3/registration5-gz-semver2/demo/index.json": reg}):
            return run_main(["nuget", "Demo", "--public", "--project", tempfile.gettempdir()])

    def test_missing_date_does_not_affect_verification(self):
        rc, r = self._nuget({"version": "1.0.0"})
        self.assertEqual((rc, r["verification_status"], r["latest_stable"]), (0, "verified", "1.0.0"))
        self.assertIsNone(r["latest_stable_release_date"])

    def test_invalid_placeholder_date_is_null_with_limitation(self):
        rc, r = self._nuget({"version": "1.0.0", "published": "1900-01-01T00:00:00+00:00"})
        self.assertEqual((rc, r["verification_status"]), (0, "verified"))
        self.assertIsNone(r["latest_stable_release_date"])
        self.assertTrue(any("latest_stable_release_date" in x for x in r["limitations"]))

    def test_recent_release_not_rejected(self):
        now = lv._dt.datetime.now(lv._dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        rc, r = self._nuget({"version": "2.0.0", "published": now})
        self.assertEqual((rc, r["latest_stable"], r["latest_stable_release_date"]), (0, "2.0.0", now))

    def test_dotnet_lts_date_and_maven_head_date(self):
        idx = {"releases-index": [
            {"channel-version": "11.0", "latest-release": "11.0.1", "latest-release-date": "2026-12-08",
             "release-type": "sts", "support-phase": "active"},
            {"channel-version": "10.0", "latest-release": "10.0.16", "latest-release-date": "2026-11-10",
             "release-type": "lts", "support-phase": "active"}]}
        with FakeNet({"https://builds.dotnet.microsoft.com/": idx}):
            rc, r = run_main(["dotnet"])
        self.assertEqual((r["latest_stable_release_date"], r["latest_lts_release_date"]), ("2026-12-08", "2026-11-10"))
        xml = b"<metadata><versioning><versions><version>1.0.0</version></versions></versioning></metadata>"
        with FakeNet({"https://repo1.maven.org/maven2/org/demo/lib/maven-metadata.xml": xml,
                      "HEAD https://repo1.maven.org/maven2/org/demo/lib/1.0.0/lib-1.0.0.pom":
                          {"last-modified": "Sun, 08 Nov 2026 14:10:58 GMT"}}):
            rc, r = run_main(["maven", "org.demo:lib", "--public"])
        self.assertEqual(r["latest_stable_release_date"], "2026-11-08T14:10:58Z")
        self.assertIn("not maven-metadata.xml lastUpdated", r["release_date_source"])

    def test_json_backward_compatible(self):
        rc, r = self._nuget({"version": "1.0.0"})
        self.assertTrue(LEGACY_KEYS <= set(r) and DATE_KEYS <= set(r))
        for k in ("prerelease", "yanked", "retracted", "deprecated"):
            self.assertIn(k, r["excluded_versions"])
        rc, r = run_main(["cobol", "x"])  # even failures carry every key
        self.assertTrue(LEGACY_KEYS <= set(r) and DATE_KEYS <= set(r))


# ---------------------------------------------------------------- failures

class _Handler(http.server.BaseHTTPRequestHandler):
    mode = "big"

    def do_GET(self):
        if self.server.mode == "slow":
            time.sleep(3)
        body = b"x" * 4096
        try:
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass  # the client gave up (timeout test)

    def log_message(self, *a):
        pass


class TestFailures(unittest.TestCase):
    def test_malformed_and_empty(self):
        with FakeNet({"https://nodejs.org/dist/index.json": b"{not json"}):
            rc, r = run_main(["node"])
        self.assertEqual((rc, r["verification_status"]), (1, "unverified"))
        self.assertTrue(any("malformed JSON" in e for e in r["errors"]))
        with FakeNet({"https://nodejs.org/dist/index.json": []}):
            rc, r = run_main(["node"])
        self.assertEqual(rc, 1)
        with FakeNet({"https://pypi.org/pypi/demo/json": pypi_doc({})}, tools=lambda a, **k: done("")):
            rc, r = run_main(["pypi", "demo", "--public"])
        self.assertEqual(rc, 1)
        with FakeNet({"https://repo1.maven.org/": b"<!DOCTYPE x [<!ENTITY a 'b'>]><metadata/>"}):
            rc, r = run_main(["maven", "a:b", "--public"])
        self.assertEqual(rc, 1)
        self.assertTrue(any("DTD" in e for e in r["errors"]))

    def test_not_found(self):
        with FakeNet({}):
            rc, r = run_main(["crate", "nonexistent-crate", "--public"])
        self.assertEqual((rc, r["verification_status"]), (1, "not_found"))

    def test_network_failure_timeout_size_and_scheme(self):
        os.environ["LSV_TEST_ALLOW_LOOPBACK_HTTP"] = "1"
        try:
            s = socket.socket()
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
            s.close()  # nothing listens here now
            with self.assertRaises(lv.Unverified) as cm:
                lv.http_get(f"http://127.0.0.1:{port}/x", timeout=2)
            self.assertIn("network error", str(cm.exception))
            srv = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            base = f"http://127.0.0.1:{srv.server_address[1]}/"
            srv.mode = "slow"
            t0 = time.time()
            with self.assertRaises(lv.Unverified):
                lv.http_get(base, timeout=1)
            self.assertLess(time.time() - t0, 2.9)
            srv.mode = "big"
            with self.assertRaises(lv.Unverified) as cm:
                lv.http_get(base, max_bytes=1000)
            self.assertIn("exceeded", str(cm.exception))
            srv.shutdown(); srv.server_close()
        finally:
            del os.environ["LSV_TEST_ALLOW_LOOPBACK_HTTP"]
        with self.assertRaises(lv.Unverified):
            lv.http_get("http://registry.npmjs.org/x")
        with self.assertRaises(lv.Unverified):
            lv.http_get("https://user:pw@example.org/x")

    def test_invalid_identifiers_make_no_calls(self):
        bad = [("npm", "../etc/passwd"), ("npm", "-rf"), ("pypi", "-r"), ("pypi", "a b"),
               ("go-module", "github.com/../x"), ("go-module", "-modfile=x"), ("go-module", "nodomain/x"),
               ("maven", "a:b:c"), ("crate", "1abc"), ("nuget", "a/b"), ("pub", "Bad-Name")]
        for eco, name in bad:
            with self.subTest(eco=eco, name=name), FakeNet() as net:
                rc, r = run_main([eco, "--public", "--", name])
                self.assertEqual(rc, 1)
                self.assertEqual((net.urls, net.cmds), ([], []))

    def test_option_like_name_rejected_by_parser(self):
        with FakeNet() as net:
            rc, r = run_main(["npm", "-rf"])
        self.assertEqual((rc, net.urls, net.cmds), (2, [], []))

    def test_unsupported_ecosystem(self):
        rc, r = run_main(["cobol", "x"])
        self.assertEqual(rc, 1)
        self.assertIn("unsupported", r["errors"][0])

    def test_redaction(self):
        s = lv.redact("https://bob:s3cret@reg.example/x _authToken=abc123 Authorization: Bearer xyz")
        self.assertNotIn("s3cret", s)
        self.assertNotIn("abc123", s)
        self.assertNotIn("xyz", s)


# ---------------------------------------------------------------- total deadline

class _Slow(http.server.BaseHTTPRequestHandler):
    """trickle: valid headers, then 1 byte every 0.2 s; redirect: 302 to itself after 0.4 s."""

    def do_GET(self):
        self.server.hits += 1
        try:
            if self.server.mode == "redirect":
                time.sleep(0.4)
                self.send_response(302)
                self.send_header("Location", self.path)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Length", "1000")
            self.end_headers()
            for _ in range(1000):
                self.wfile.write(b"x")
                self.wfile.flush()
                time.sleep(0.2)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, *a):
        pass


class TestDeadline(unittest.TestCase):
    def setUp(self):
        os.environ["LSV_TEST_ALLOW_LOOPBACK_HTTP"] = "1"
        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Slow)
        self.srv.hits, self.srv.mode = 0, "trickle"
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.srv.server_address[1]}/x"

    def tearDown(self):
        lv._DEADLINE = None
        del os.environ["LSV_TEST_ALLOW_LOOPBACK_HTTP"]
        self.srv.shutdown()
        self.srv.server_close()

    def test_complete_responses_read_to_the_end(self):
        # Regression: the read loop must stop cleanly when http.client closes a finished response.
        import gzip
        body = json.dumps({"ok": list(range(2000))}).encode()

        class Done(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                gz = self.path == "/gz"
                data = gzip.compress(body) if gz else body
                self.send_response(200)
                if gz:
                    self.send_header("Content-Encoding", "gzip")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *a):
                pass
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Done)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            base = f"http://127.0.0.1:{srv.server_address[1]}"
            lv._DEADLINE = time.monotonic() + 10
            self.assertEqual(lv.http_get(base + "/plain"), body)
            self.assertEqual(lv.http_get(base + "/gz"), body)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_trickling_response_is_cut_at_the_deadline(self):
        # Each byte arrives well within the 30 s per-operation timeout, so only the
        # total deadline can stop this (the 78 s Rust case).
        lv._DEADLINE = time.monotonic() + 1.0
        t0 = time.monotonic()
        with self.assertRaises(lv.DeadlineExceeded):
            lv.http_get(self.url)
        self.assertLess(time.monotonic() - t0, 1.6)

    def test_expired_deadline_makes_no_request(self):
        lv._DEADLINE = time.monotonic() - 1
        with self.assertRaises(lv.DeadlineExceeded):
            lv.http_get(self.url)
        with self.assertRaises(lv.DeadlineExceeded):
            lv.http_head(self.url)
        time.sleep(0.1)
        self.assertEqual(self.srv.hits, 0)

    def test_redirect_chain_is_bounded(self):
        self.srv.mode = "redirect"
        lv._DEADLINE = time.monotonic() + 1.0
        t0 = time.monotonic()
        with self.assertRaises(lv.Unverified):
            lv.http_get(self.url)
        self.assertLess(time.monotonic() - t0, 1.6)

    def test_subprocess_group_killed_at_deadline(self):
        with tempfile.TemporaryDirectory() as d:
            pidf = os.path.join(d, "child.pid")
            lv._DEADLINE = time.monotonic() + 1.0
            t0 = time.monotonic()
            with self.assertRaises(lv.DeadlineExceeded):
                lv.run_tool(["sh", "-c", f"sleep 30 & echo $! > {pidf}; wait"], cwd=d)
            self.assertLess(time.monotonic() - t0, 2.0)
            time.sleep(0.2)
            with open(pidf) as fh:
                child = int(fh.read())
            with self.assertRaises(ProcessLookupError):  # the grandchild is gone too
                os.kill(child, 0)

    def test_status_when_deadline_hits(self):
        def boom(url, **kw):
            raise lv.DeadlineExceeded("overall deadline exceeded; remaining checks were not run")
        with FakeNet() as net:
            lv.http_get = boom
            rc, r = run_main(["node"])
        self.assertEqual((rc, r["verification_status"], r["latest_stable"]), (1, "unverified", None))
        self.assertIn("deadline", r["errors"][0])
        # A deadline after the version was found keeps it, marked partial (dates/extras missing).
        idx = [{"version": "v26.15.0", "lts": "Lithium", "date": "2026-11-20"}]
        def late(url, **kw):
            if "index.json" in url:
                return json.dumps(idx).encode()
            raise lv.DeadlineExceeded("overall deadline exceeded while contacting raw.githubusercontent.com")
        with FakeNet():
            lv.http_get = late
            rc, r = run_main(["node"])
        self.assertEqual((rc, r["verification_status"], r["latest_stable"]), (3, "partial", "v26.15.0"))

    def test_cli_deadline_option(self):
        p = subprocess.run([sys.executable, "-I", SCRIPT, "node", "--deadline", "0"], capture_output=True, text=True,
                           timeout=60, env=dict(os.environ, HTTPS_PROXY="http://127.0.0.1:9", https_proxy="http://127.0.0.1:9"))
        r = json.loads(p.stdout)
        self.assertNotEqual(p.returncode, 0)
        self.assertNotEqual(r["verification_status"], "verified")


# ---------------------------------------------------------------- privacy

SECRET = "acme-internal-billing-core"


class TestPrivacy(unittest.TestCase):
    def _no_public(self, net):
        for u in net.urls:
            self.assertNotIn(SECRET, u)
        for argv, _ in net.cmds:
            self.assertFalse(any(SECRET in a for a in argv) and argv[:2] not in (["npm", "view"], ["go", "list"], ["pip3", "index"]))

    def test_npm_unknown_visibility_refused(self):
        def tools(argv, **kw):
            return done("https://registry.npmjs.org/\n") if argv[:3] == ["npm", "config", "get"] else None
        with FakeNet(tools=tools) as net:
            rc, r = run_main(["npm", SECRET])
        self.assertEqual((rc, r["verification_status"]), (1, "refused"))
        self.assertEqual(net.urls, [])

    def test_npm_scoped_private_registry_uses_npm_view_only(self):
        def tools(argv, **kw):
            if argv[:3] == ["npm", "config", "get"]:
                return done("https://npm.acme.example/\n" if argv[3] == "@acme:registry" else "https://registry.npmjs.org/\n")
            if argv[:2] == ["npm", "view"]:
                if argv[-2:] == ["versions", "dist-tags"]:
                    return done(json.dumps({"versions": ["1.0.0", "1.4.2", "2.0.0-rc.1"], "dist-tags": {"latest": "1.4.2"}}))
                return done(json.dumps({"engines": {"node": ">=20"}}))
            if argv[0].endswith("node"):
                return lv.subprocess.run(argv, input=kw.get("stdin_data"), capture_output=True, text=True, cwd=kw["cwd"])
            return None
        with FakeNet(tools=tools) as net:
            rc, r = run_main(["npm", f"@acme/{SECRET}", "--public"])
        self.assertEqual(r["latest_stable"], "1.4.2")
        self.assertEqual(net.urls, [])  # never fetched over HTTP
        self.assertIn("configured registry", r["visibility"])

    def test_go_private_pattern_bypasses_proxy_and_sumdb(self):
        mod = f"git.acme.example/team/{SECRET}"

        def tools(argv, **kw):
            if argv[:2] == ["go", "env"]:
                return done(json.dumps({"GOPROXY": "https://proxy.golang.org,direct", "GOPRIVATE": "git.acme.example/*",
                                        "GONOPROXY": "git.acme.example/*", "GONOSUMDB": ""}))
            if "-versions" in argv:
                return done(json.dumps({"Path": argv[-1], "Versions": ["v1.0.0"] if argv[-1] == mod else []}))
            return done(json.dumps({"Version": "v1.0.0"}))
        with FakeNet(tools=tools) as net:
            rc, r = run_main(["go-module", mod])  # no --public needed: configured private
        self.assertEqual(r["latest_stable"], "v1.0.0")
        self.assertTrue(r["visibility"].startswith("private"))
        for argv, kw in net.cmds[1:]:
            self.assertIn(mod, kw["env"]["GONOSUMDB"])
        self.assertEqual(net.urls, [])
        self.assertTrue(lv._go_pattern_match("git.acme.example/*", mod))
        self.assertFalse(lv._go_pattern_match("git.acme.example/*", "github.com/x/y"))
        self.assertTrue(lv._go_pattern_match("*.corp.example", "src.corp.example/a/b"))

    def test_go_unknown_refused_without_public(self):
        def tools(argv, **kw):
            return done(json.dumps({"GOPROXY": "https://proxy.golang.org,direct", "GOPRIVATE": ""})) if argv[:2] == ["go", "env"] else None
        with FakeNet(tools=tools) as net:
            rc, r = run_main(["go-module", f"github.com/acme/{SECRET}"])
        self.assertEqual(r["verification_status"], "refused")
        self.assertEqual(len(net.cmds), 1)  # only `go env`

    def test_pypi_refused_and_nuget_mapping(self):
        with FakeNet(tools=lambda a, **k: done("")) as net:
            rc, r = run_main(["pypi", SECRET, "--project", tempfile.gettempdir()])
        self.assertEqual(r["verification_status"], "refused")
        self.assertEqual(net.urls, [])
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "NuGet.Config"), "w") as fh:
                fh.write('<configuration><packageSources><add key="acme" value="https://nuget.acme.example/v3/index.json"/>'
                         '<add key="nuget.org" value="https://api.nuget.org/v3/index.json"/></packageSources>'
                         '<packageSourceMapping><packageSource key="acme"><package pattern="Acme.*"/></packageSource>'
                         '</packageSourceMapping></configuration>')
            with FakeNet() as net:
                rc, r = run_main(["nuget", "Acme.Billing", "--public", "--project", d])
            self.assertEqual(r["verification_status"], "refused")
            self.assertEqual(net.urls, [])

    def test_pypi_private_index_only_uses_pip(self):
        def tools(argv, **kw):
            if argv[:3] == ["pip3", "config", "list"]:
                return done("global.index-url='https://pypi.acme.example/simple'\n")
            if argv[:3] == ["pip3", "index", "versions"]:
                return done(f"{SECRET} (1.2.0)\nAvailable versions: 1.2.0, 1.1.0, 1.3.0rc1\n")
            return None
        with FakeNet(tools=tools) as net:
            rc, r = run_main(["pypi", SECRET, "--project", tempfile.gettempdir()])
        self.assertEqual((r["latest_stable"], r["verification_status"], rc), ("1.2.0", "partial", 3))
        self.assertEqual(net.urls, [])


# ---------------------------------------------------------------- integration (loopback only)

class _Registry(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.seen.append(self.path)
        body = json.dumps({"name": f"@acme/{SECRET}", "dist-tags": {"latest": "1.4.2"},
                           "versions": {"1.4.2": {"name": f"@acme/{SECRET}", "version": "1.4.2", "engines": {"node": ">=20"}},
                                        "1.5.0-rc.1": {"name": f"@acme/{SECRET}", "version": "1.5.0-rc.1"}}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


class _BlackholeProxy(http.server.BaseHTTPRequestHandler):
    def do_CONNECT(self):
        self.server.seen.append(self.path)
        self.send_error(403)

    do_GET = do_CONNECT

    def log_message(self, *a):
        pass


def _serve(handler):
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    srv.seen = []
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def _tree_hash(d):
    h = hashlib.sha256()
    for root, _, files in sorted(os.walk(d)):
        for n in sorted(files):
            p = os.path.join(root, n)
            h.update(p.encode())
            with open(p, "rb") as fh:
                h.update(fh.read())
    return h.hexdigest()


class TestPrivateIntegration(unittest.TestCase):
    """Real npm, private scope registry on loopback, all other traffic to a blackhole proxy."""

    def test_private_scope_never_leaves_configured_registry(self):
        reg, proxy = _serve(_Registry), _serve(_BlackholeProxy)
        try:
            with tempfile.TemporaryDirectory() as proj:
                with open(os.path.join(proj, ".npmrc"), "w") as fh:
                    fh.write(f"@acme:registry=http://127.0.0.1:{reg.server_address[1]}/\n")
                with open(os.path.join(proj, "package.json"), "w") as fh:
                    json.dump({"name": "demo", "dependencies": {f"@acme/{SECRET}": "1.4.2"}}, fh)
                before = _tree_hash(proj)
                purl = f"http://127.0.0.1:{proxy.server_address[1]}"
                env = dict(os.environ, HTTPS_PROXY=purl, HTTP_PROXY=purl, https_proxy=purl, http_proxy=purl,
                           NO_PROXY="127.0.0.1,localhost", no_proxy="127.0.0.1,localhost", npm_config_cache=os.path.join(proj, ".cache-ignored"))
                for extra in ([], ["--public"]):
                    p = subprocess.run([sys.executable, "-I", SCRIPT, "npm", f"@acme/{SECRET}", *extra], cwd=proj,
                                       env=env, capture_output=True, text=True, timeout=120)
                    r = json.loads(p.stdout)
                    self.assertEqual(r["latest_stable"], "1.4.2", p.stdout + p.stderr)
                self.assertTrue(reg.seen, "private registry was not queried")
                self.assertEqual(proxy.seen, [], f"traffic left for {proxy.seen}")
                import shutil
                shutil.rmtree(os.path.join(proj, ".cache-ignored"), ignore_errors=True)
                self.assertEqual(before, _tree_hash(proj), "project files changed")
        finally:
            reg.shutdown(); reg.server_close()
            proxy.shutdown(); proxy.server_close()


# ---------------------------------------------------------------- live (opt-in)

@unittest.skipUnless(os.environ.get("LSV_LIVE") == "1", "set LSV_LIVE=1 for live registry smoke tests")
class TestLive(unittest.TestCase):
    CASES = [["go"], ["node"], ["python"], ["rust"], ["dotnet"], ["jdk"], ["dart"],
             ["go-module", "golang.org/x/mod", "--public"], ["npm", "typescript", "--public"],
             ["pypi", "requests", "--public"], ["crate", "serde", "--public"],
             ["maven", "org.apache.commons:commons-lang3", "--public"], ["nuget", "Newtonsoft.Json", "--public"],
             ["pub", "http", "--public"]]

    def test_live_and_no_project_changes(self):
        with tempfile.TemporaryDirectory() as proj:
            for n, body in {"go.mod": "module example.com/demo\n\ngo 1.99.0\n", "package.json": '{"name":"d"}\n',
                            "requirements.txt": "requests==2.31.0\n"}.items():
                with open(os.path.join(proj, n), "w") as fh:
                    fh.write(body)
            before = _tree_hash(proj)
            tc_dir = os.path.expanduser("~/go/pkg/mod/golang.org")
            tc_before = set(os.listdir(tc_dir)) if os.path.isdir(tc_dir) else set()
            env = dict(os.environ, GOTOOLCHAIN="auto")  # the helper must override this
            for case in self.CASES:
                with self.subTest(case=case):
                    t0 = time.time()
                    p = subprocess.run([sys.executable, "-I", SCRIPT, *case], cwd=proj, env=env,
                                       capture_output=True, text=True, timeout=300)
                    r = json.loads(p.stdout)
                    print(f"\n  {' '.join(case):48} {r['verification_status']:10} {str(r['latest_stable']):18} "
                          f"lts={r['latest_lts']} {time.time() - t0:5.1f}s {len(p.stdout)}B", file=sys.stderr)
                    self.assertEqual(p.returncode, 0, p.stdout)
                    self.assertTrue(r["source_urls"])
            self.assertEqual(before, _tree_hash(proj), "project files changed")
            tc_after = set(os.listdir(tc_dir)) if os.path.isdir(tc_dir) else set()
            self.assertEqual(tc_after - tc_before, set(), "a Go toolchain was downloaded")


if __name__ == "__main__":
    unittest.main()
