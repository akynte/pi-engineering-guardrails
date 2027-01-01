#!/usr/bin/env python3
"""Read-only, live discovery of latest stable / LTS / compatible versions.

Usage: python3 -I latest_version.py ECOSYSTEM [NAME] [options]

Prints one JSON object. Exit codes: 0 verified, 3 partial (some facts could
not be verified; see limitations/errors), 1 unverified, 2 usage error.

Each ecosystem uses its own version rules (Go via the go command, npm via
npm's bundled semver library, PyPI via `packaging` (PEP 440), Maven via the
documented Maven version order, NuGet via NuGet versioning, crates/pub/Node
via SemVer 2). Package names are sent to a public registry only with --public
and only when they match no configured private registry; otherwise only the
user's configured tooling is used, or nothing is queried.
"""
from __future__ import annotations

import argparse
import datetime as _dt
import email.utils
import fnmatch
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zlib

TIMEOUT = 30.0          # per network operation (connect, each read)
DEFAULT_DEADLINE = 60.0  # whole run; measured normal runs take 0.2-23 s
_DEADLINE: float | None = None  # time.monotonic() value by which all work must end
MAX_BYTES = 64 * 1024 * 1024
MAX_TOOL_OUTPUT = 8 * 1024 * 1024
LIST_LIMIT = 10
USER_AGENT = "latest-stable-version-helper/1.0"
PUBLIC_NPM = {"registry.npmjs.org", "registry.yarnpkg.com", "registry.npmmirror.com"}
PUBLIC_PYPI = {"pypi.org", "files.pythonhosted.org"}


class Unverified(Exception):
    """The requested fact could not be verified."""


class NotFound(Unverified):
    pass


class DeadlineExceeded(Unverified):
    """The overall time budget ran out; remaining checks were not run."""


def _budget(per_op: float) -> float:
    """Timeout for the next operation: the per-operation limit, capped by the time left."""
    if _DEADLINE is None:
        return per_op
    left = _DEADLINE - time.monotonic()
    if left <= 0:
        raise DeadlineExceeded("overall deadline exceeded; remaining checks were not run")
    return max(0.05, min(per_op, left))


def _deadline_passed() -> bool:
    return _DEADLINE is not None and time.monotonic() >= _DEADLINE


class Refused(Unverified):
    """Querying would risk disclosing a name; nothing was sent."""


# --------------------------------------------------------------------------
# Output

def new_result(eco: str, pkg: str | None, current: str | None) -> dict:
    return {
        "ecosystem": eco,
        "package": pkg,
        "current_version": current,
        "latest_stable": None,
        "latest_lts": None,
        "latest_compatible": None,
        "latest_stable_release_date": None,
        "latest_lts_release_date": None,
        "latest_compatible_release_date": None,
        "release_date_source": None,
        "verification_status": "unverified",
        "source_urls": [],
        "checked_at_utc": _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "excluded_versions": {"prerelease": [], "yanked": [], "retracted": [], "deprecated": []},
        "limitations": [],
        "errors": [],
    }


def bounded(items: list, newest_first: bool = True) -> dict | list:
    """Keep output small: at most LIST_LIMIT entries plus a total count."""
    items = list(items)
    if len(items) <= LIST_LIMIT:
        return items
    return {"newest": items[:LIST_LIMIT] if newest_first else items[-LIST_LIMIT:], "total": len(items)}


_SECRET_PATTERNS = [
    (re.compile(r"(//)[^/@\s:]+:[^/@\s]+@"), r"\1***:***@"),
    (re.compile(r"(?i)(_authToken|_auth|_password|token|password)(\s*[=:]\s*)\S+"), r"\1\2***"),
    (re.compile(r"(?i)(bearer\s+)\S+"), r"\1***"),
]


def redact(text: str) -> str:
    for rx, rep in _SECRET_PATTERNS:
        text = rx.sub(rep, text)
    return text


def url_for_report(url: str) -> str:
    p = urllib.parse.urlsplit(url)
    host = p.hostname or ""
    if p.port:
        host += f":{p.port}"
    return urllib.parse.urlunsplit((p.scheme, host, p.path, p.query, ""))


# --------------------------------------------------------------------------
# Release dates

_DATE_ONLY = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def iso_date(value) -> str | None:
    """Normalise a source date to ISO 8601 without inventing precision.

    Date-only values stay date-only; timestamps become UTC with 'Z' and keep
    their sub-second precision. Returns None for missing, malformed, naive,
    placeholder (before 1990) or future values.
    """
    if not isinstance(value, str) or not value.strip():
        return None
    v = value.strip()
    now = _dt.datetime.now(_dt.timezone.utc)
    if _DATE_ONLY.match(v):
        try:
            d = _dt.date.fromisoformat(v)
        except ValueError:
            return None
        return d.isoformat() if 1990 <= d.year and d <= (now + _dt.timedelta(days=1)).date() else None
    try:
        t = _dt.datetime.fromisoformat(v[:-1] + "+00:00" if v.endswith("Z") else v)
    except ValueError:
        try:
            t = email.utils.parsedate_to_datetime(v)  # HTTP-date (Last-Modified)
        except (TypeError, ValueError, IndexError):
            return None
    if t.tzinfo is None or t.year < 1990 or t > now + _dt.timedelta(days=1):
        return None
    u = t.astimezone(_dt.timezone.utc)
    m = re.search(r"T\d{2}:\d{2}(:\d{2})?(?:\.(\d+))?", v)
    if not m:  # HTTP-date: whole seconds
        return u.strftime("%Y-%m-%dT%H:%M:%SZ")
    out = u.strftime("%Y-%m-%dT%H:%M" + (":%S" if m.group(1) else ""))
    if m.group(2):  # keep the source's fractional digits (no padding, no extra precision)
        digits = m.group(2) if t.utcoffset() == _dt.timedelta(0) else f"{u.microsecond:06d}"[:len(m.group(2))]
        out += "." + digits
    return out + "Z"


def set_dates(res: dict, source: str, stable=None, lts=None, compatible=None):
    """Record publication dates; a missing date never affects verification."""
    for key, raw in (("latest_stable_release_date", stable), ("latest_lts_release_date", lts),
                     ("latest_compatible_release_date", compatible)):
        if raw is not None:
            res[key] = iso_date(raw)
            if res[key] is None:
                res["limitations"].append(f"{key}: source value missing or invalid ({str(raw)[:40]!r}); left null")
    res["release_date_source"] = source


# --------------------------------------------------------------------------
# HTTP (HTTPS only, bounded, no credentials)

def _loopback_http_allowed(url: str) -> bool:
    p = urllib.parse.urlsplit(url)
    return (os.environ.get("LSV_TEST_ALLOW_LOOPBACK_HTTP") == "1" and p.scheme == "http"
            and p.hostname in ("127.0.0.1", "localhost", "::1"))


class _SafeRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if urllib.parse.urlsplit(newurl).scheme != "https" and not _loopback_http_allowed(newurl):
            raise Unverified(f"refused non-HTTPS redirect from {urllib.parse.urlsplit(req.full_url).hostname}")
        req.timeout = _budget(req.timeout or TIMEOUT)  # the follow-up request gets only the time left
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_OPENER = urllib.request.build_opener(_SafeRedirect)


def http_get(url: str, accept: str | None = None, max_bytes: int = MAX_BYTES, timeout: float | None = None) -> bytes:
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "https" and not _loopback_http_allowed(url):
        raise Unverified(f"refused non-HTTPS URL for {parts.hostname}")
    if parts.username or parts.password:
        raise Unverified("refused URL containing credentials")
    headers = {"User-Agent": USER_AGENT, "Accept-Encoding": "gzip"}
    if accept:
        headers["Accept"] = accept
    req = urllib.request.Request(url, headers=headers)
    host = parts.hostname
    per_op = timeout or TIMEOUT
    try:
        with _OPENER.open(req, timeout=_budget(per_op)) as resp:
            # Read in pieces, re-arming the socket timeout with the time left, so a slow
            # (trickling) response cannot run past the overall deadline.
            sock = getattr(getattr(getattr(resp, "fp", None), "raw", None), "_sock", None)
            chunks, total = [], 0
            while not resp.isclosed():  # http.client closes the response once the body is complete
                t = _budget(per_op)
                if sock is not None:
                    try:
                        sock.settimeout(t)
                    except OSError:  # socket already released; the next read returns b""
                        sock = None
                chunk = resp.read1(65536)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise Unverified(f"response from {host} exceeded {max_bytes} bytes")
                chunks.append(chunk)
            raw = b"".join(chunks)
            if (resp.headers.get("Content-Encoding") or "").lower() == "gzip":
                d = zlib.decompressobj(16 + zlib.MAX_WBITS)
                raw = d.decompress(raw, max_bytes + 1)
                if len(raw) > max_bytes or d.unconsumed_tail:
                    raise Unverified(f"decompressed response from {host} exceeded {max_bytes} bytes")
            return raw
    except urllib.error.HTTPError as e:
        if e.code in (404, 410):
            raise NotFound(f"not found at {host} (HTTP {e.code})") from None
        raise Unverified(f"HTTP {e.code} from {host}") from None
    except urllib.error.URLError as e:
        if _deadline_passed():
            raise DeadlineExceeded(f"overall deadline exceeded while contacting {host}") from None
        raise Unverified(f"network error contacting {host}: {redact(str(e.reason))}") from None
    except (TimeoutError, OSError) as e:
        if _deadline_passed():
            raise DeadlineExceeded(f"overall deadline exceeded while reading from {host}") from None
        raise Unverified(f"network error contacting {host}: {type(e).__name__}") from None
    except zlib.error:
        raise Unverified(f"corrupt compressed response from {host}") from None


def http_head(url: str, timeout: float | None = None) -> dict:
    """HEAD request returning lower-cased response headers (HTTPS only)."""
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != "https" and not _loopback_http_allowed(url):
        raise Unverified(f"refused non-HTTPS URL for {parts.hostname}")
    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": USER_AGENT})
    try:
        with _OPENER.open(req, timeout=_budget(timeout or TIMEOUT)) as resp:
            return {k.lower(): v for k, v in resp.headers.items()}
    except urllib.error.HTTPError as e:
        raise (NotFound if e.code in (404, 410) else Unverified)(f"HTTP {e.code} from {parts.hostname}") from None
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise Unverified(f"network error contacting {parts.hostname}: {type(e).__name__}") from None


def get_json(url: str, **kw):
    data = http_get(url, **kw)
    try:
        return json.loads(data)
    except (ValueError, UnicodeDecodeError):
        raise Unverified(f"malformed JSON from {urllib.parse.urlsplit(url).hostname}") from None


def run_tool(argv: list[str], *, cwd: str, env: dict | None = None, timeout: float | None = None,
             stdin_data: str | None = None) -> subprocess.CompletedProcess:
    """Run a native tool without a shell, in its own process group, within the time budget.

    On timeout the whole group is killed (go, for example, starts git), output is bounded,
    and errors are redacted.
    """
    name = os.path.basename(argv[0])
    limit = _budget(timeout or TIMEOUT * 2)
    try:
        proc = subprocess.Popen(argv, cwd=cwd, env=env, text=True, start_new_session=True,
                                stdin=subprocess.PIPE if stdin_data is not None else subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except OSError as e:
        raise Unverified(f"could not run {name}: {e.strerror}") from None
    try:
        out, err = proc.communicate(input=stdin_data, timeout=limit)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.communicate()
        if _deadline_passed():
            raise DeadlineExceeded(f"overall deadline exceeded while running {name}") from None
        raise Unverified(f"{name} timed out") from None
    p = subprocess.CompletedProcess(argv, proc.returncode, out, err)
    if len(p.stdout) > MAX_TOOL_OUTPUT:
        raise Unverified(f"{os.path.basename(argv[0])} output exceeded limit")
    return p


def tool_error(p: subprocess.CompletedProcess, name: str) -> str:
    msg = (p.stderr or p.stdout or "").strip().splitlines()
    tail = " | ".join(msg[-3:])[:400]
    return redact(f"{name} exited {p.returncode}: {tail}")


# --------------------------------------------------------------------------
# Version rules

_SEMVER = re.compile(
    r"^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?"
    r"(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$")


class SemVer:
    """SemVer 2.0.0 precedence (build metadata ignored for ordering)."""
    __slots__ = ("major", "minor", "patch", "pre", "build", "text")

    def __init__(self, text: str):
        m = _SEMVER.match(text)
        if not m:
            raise ValueError(f"not SemVer: {text!r}")
        self.text = text
        self.major, self.minor, self.patch = (int(m.group(i)) for i in (1, 2, 3))
        self.pre = tuple(m.group(4).split(".")) if m.group(4) else ()
        self.build = m.group(5) or ""

    @property
    def is_prerelease(self) -> bool:
        return bool(self.pre)

    def key(self):
        pre = tuple((0, int(x), "") if x.isdigit() else (1, 0, x) for x in self.pre)
        return (self.major, self.minor, self.patch, 0 if self.pre else 1, pre)


def semver_or_none(text: str) -> SemVer | None:
    try:
        return SemVer(text)
    except (ValueError, TypeError):
        return None


# Maven: https://maven.apache.org/pom.html#version-order-specification
_MVN_QUALIFIERS = ["alpha", "beta", "milestone", "rc", "snapshot", "", "sp"]
_MVN_ALIASES = {"ga": "", "final": "", "release": "", "cr": "rc"}
_MVN_RELEASE_INDEX = str(_MVN_QUALIFIERS.index(""))
_MVN_PRERELEASE_EXTRA = {"ea", "preview", "pre", "dev", "nightly", "incubating", "incubator", "canary"}


def _mvn_qualifier_key(q: str) -> str:
    if q in _MVN_QUALIFIERS:
        return str(_MVN_QUALIFIERS.index(q))
    return f"{len(_MVN_QUALIFIERS)}-{q}"


class _MInt:
    def __init__(self, v: str):
        self.v = int(v)

    def is_null(self):
        return self.v == 0

    def cmp(self, o) -> int:
        if o is None:
            return 0 if self.v == 0 else 1
        if isinstance(o, _MInt):
            return (self.v > o.v) - (self.v < o.v)
        return 1  # int > string, int > list


class _MStr:
    def __init__(self, v: str, followed_by_digit: bool):
        if followed_by_digit and len(v) == 1:
            v = {"a": "alpha", "b": "beta", "m": "milestone"}.get(v, v)
        self.v = _MVN_ALIASES.get(v, v)

    def is_null(self):
        return _mvn_qualifier_key(self.v) == _MVN_RELEASE_INDEX

    def cmp(self, o) -> int:
        if o is None:
            a, b = _mvn_qualifier_key(self.v), _MVN_RELEASE_INDEX
            return (a > b) - (a < b)
        if isinstance(o, _MStr):
            a, b = _mvn_qualifier_key(self.v), _mvn_qualifier_key(o.v)
            return (a > b) - (a < b)
        return -1  # string < int, string < list


class _MList(list):
    def is_null(self):
        return len(self) == 0

    def normalize(self):
        for i in range(len(self) - 1, -1, -1):
            if self[i].is_null():
                del self[i]
            elif not isinstance(self[i], _MList):
                break

    def cmp(self, o) -> int:
        if o is None:
            return 0 if not self else self[0].cmp(None)
        if isinstance(o, _MInt):
            return -1
        if isinstance(o, _MStr):
            return 1
        for i in range(max(len(self), len(o))):
            left = self[i] if i < len(self) else None
            right = o[i] if i < len(o) else None
            if left is None:
                r = 0 if right is None else -right.cmp(None)
            else:
                r = left.cmp(right)
            if r:
                return r
        return 0


def _is_ascii_digit(c: str) -> bool:
    return "0" <= c <= "9"


class MavenVersion:
    """Port of Maven's ComparableVersion as documented in the POM reference."""

    def __init__(self, text: str):
        self.text = text
        v = text.lower()
        root = cur = _MList()
        stack = [root]
        is_digit = False
        start = 0
        sep = ""  # separator that preceded the current token

        def add(digit: bool, s: str):
            nonlocal cur
            if not digit and sep == "." and cur:
                # ".qualifier" sorts like "-qualifier" (spec: 1.foo = 1-foo)
                nxt = _MList()
                cur.append(nxt)
                cur = nxt
                stack.append(cur)
            cur.append(_MInt(s) if digit else _MStr(s, False))

        for i, c in enumerate(v):
            if c == ".":
                if i == start:
                    cur.append(_MInt("0"))
                else:
                    add(is_digit, v[start:i])
                start, sep = i + 1, "."
            elif c in "-_":
                if i == start:
                    cur.append(_MInt("0"))
                else:
                    add(is_digit, v[start:i])
                start, sep = i + 1, "-"
                nxt = _MList()
                cur.append(nxt)
                cur = nxt
                stack.append(cur)
            elif _is_ascii_digit(c):
                if not is_digit and i > start:
                    if sep == "." and cur:
                        nxt = _MList()
                        cur.append(nxt)
                        cur = nxt
                        stack.append(cur)
                    cur.append(_MStr(v[start:i], True))
                    start, sep = i, "-"
                    nxt = _MList()
                    cur.append(nxt)
                    cur = nxt
                    stack.append(cur)
                is_digit = True
            else:
                if is_digit and i > start:
                    cur.append(_MInt(v[start:i]))
                    start, sep = i, "-"
                    nxt = _MList()
                    cur.append(nxt)
                    cur = nxt
                    stack.append(cur)
                is_digit = False
        if len(v) > start:
            add(is_digit, v[start:])
        while stack:
            stack.pop().normalize()
        self.items = root

    def cmp(self, other: "MavenVersion") -> int:
        return self.items.cmp(other.items)

    def qualifiers(self) -> list[str]:
        out = []

        def walk(lst):
            for it in lst:
                if isinstance(it, _MList):
                    walk(it)
                elif isinstance(it, _MStr):
                    out.append(it.v)
        walk(self.items)
        return out

    def classify(self) -> str:
        """'prerelease', 'variant' (unknown qualifier, e.g. -jre), or 'release'."""
        qs = self.qualifiers()
        known_pre = {"alpha", "beta", "milestone", "rc", "snapshot"}
        words = {w for q in qs for w in re.split(r"[^a-z]+", q) if w}
        if words & (known_pre | _MVN_PRERELEASE_EXTRA):
            return "prerelease"
        if any(q not in ("", "sp") for q in qs):
            return "variant"
        return "release"


def maven_sorted(versions: list[str]) -> list[MavenVersion]:
    import functools
    objs = [MavenVersion(v) for v in versions]
    return sorted(objs, key=functools.cmp_to_key(lambda a, b: a.cmp(b)), reverse=True)


_NUGET = re.compile(r"^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?"
                    r"(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$")


class NuGetVersion:
    """NuGet ordering: four numeric parts, release > prerelease, labels compared
    case-insensitively (numeric labels numerically), metadata ignored."""

    def __init__(self, text: str):
        m = _NUGET.match(text)
        if not m:
            raise ValueError(f"not a NuGet version: {text!r}")
        self.text = text
        self.nums = tuple(int(m.group(i) or 0) for i in (1, 2, 3, 4))
        self.pre = tuple(m.group(5).split(".")) if m.group(5) else ()

    @property
    def is_prerelease(self):
        return bool(self.pre)

    def key(self):
        pre = tuple((0, int(x), "") if x.isdigit() else (1, 0, x.lower()) for x in self.pre)
        return (self.nums, 0 if self.pre else 1, pre)


_GO_TOOLCHAIN = re.compile(r"^go(\d+)\.(\d+)(?:\.(\d+))?(?:(rc|beta)(\d+))?$")


def go_toolchain_key(v: str):
    m = _GO_TOOLCHAIN.match(v)
    if not m:
        return None
    pre = m.group(4)
    # go1.21rc1 < go1.21.0; beta < rc < release
    rank = {"beta": 0, "rc": 1, None: 2}[pre]
    return (int(m.group(1)), int(m.group(2)), int(m.group(3) or 0), rank, int(m.group(5) or 0))


def go_lang_key(v: str):
    """Key for a Go version like 1.21, 1.21.0, 1.21rc1 (a `go` directive or --go)."""
    text = v if v.startswith("go") else "go" + v
    m = _GO_TOOLCHAIN.match(text)
    if not m:
        return None
    k = go_toolchain_key(text)
    if m.group(3) is None and m.group(4) is None and (k[0], k[1]) >= (1, 21):
        k = (k[0], k[1], -1, 0, 0)  # language version 1.21 sorts before 1.21rc1 and 1.21.0
    return k


# --------------------------------------------------------------------------
# Privacy

def _go_pattern_match(patterns: str, path: str) -> bool:
    """Go's module.MatchPrefixPatterns: glob per path element against a prefix."""
    elems = path.split("/")
    for pat in filter(None, (p.strip() for p in patterns.split(","))):
        pat_elems = pat.rstrip("/").split("/")
        if len(pat_elems) > len(elems):
            continue
        if all(fnmatch.fnmatchcase(e, pe) for e, pe in zip(elems, pat_elems)):
            return True
    return False


def _host(url: str) -> str:
    try:
        return (urllib.parse.urlsplit(url.strip().strip("'\"")).hostname or "").lower()
    except ValueError:
        return ""


def require_public(args, res: dict, what: str):
    if not args.public:
        raise Refused(
            f"{what} was not queried: its visibility is not established. Pass --public only if it is a "
            "public package; private packages must match a configured private registry.")


# --------------------------------------------------------------------------
# Ecosystems: runtimes and toolchains

def eco_go_toolchain(args, res):
    url = "https://go.dev/dl/?mode=json"
    data = get_json(url)
    res["source_urls"].append(url)
    if not isinstance(data, list) or not data:
        raise Unverified("empty or malformed Go release list")
    stable, pre = [], []
    for r in data:
        if not isinstance(r, dict) or not isinstance(r.get("version"), str):
            continue
        k = go_toolchain_key(r["version"])
        if k is None:
            continue
        (stable if r.get("stable") is True and k[3] == 2 else pre).append((k, r["version"]))
    if not stable:
        raise Unverified("no stable Go release found")
    stable.sort(reverse=True)
    res["latest_stable"] = stable[0][1]
    res["supported_releases"] = [v for _, v in stable]
    hurl = "https://go.dev/doc/devel/release"
    try:
        page = http_get(hurl, max_bytes=4 * 1024 * 1024).decode("utf-8", "replace")
        text = re.sub(r"<[^>]+>", " ", page)
        m = re.search(re.escape(stable[0][1]) + r"\s*\(released\s+(\d{4}-\d{2}-\d{2})\)", text)
        set_dates(res, "go.dev release history (date only)", stable=m.group(1) if m else "")
        res["source_urls"].append(hurl)
    except Unverified as e:
        res["limitations"].append(f"release date not verified: {e}")
    res["excluded_versions"]["prerelease"] = bounded([v for _, v in sorted(pre, reverse=True)])
    res["limitations"].append("Go has no LTS; the two newest major lines are supported.")


def eco_node(args, res):
    url = "https://nodejs.org/dist/index.json"
    data = get_json(url)
    res["source_urls"].append(url)
    if not isinstance(data, list) or not data:
        raise Unverified("empty or malformed Node.js release index")
    rel, pre = [], []
    for r in data:
        v = semver_or_none(r.get("version", "")) if isinstance(r, dict) else None
        if v is None:
            continue
        (pre if v.is_prerelease else rel).append((v.key(), v.text, r.get("lts"), r.get("date")))
    if not rel:
        raise Unverified("no stable Node.js release found")
    rel.sort(key=lambda x: x[0], reverse=True)
    res["latest_stable"] = rel[0][1]
    lts = [x for x in rel if isinstance(x[2], str) and x[2]]
    if lts:
        res["latest_lts"] = f"{lts[0][1]} ({lts[0][2]})"
    set_dates(res, "nodejs.org/dist/index.json release date (date only)", stable=rel[0][3] or "",
              lts=(lts[0][3] or "") if lts else None)
    res["excluded_versions"]["prerelease"] = bounded([x[1] for x in sorted(pre, key=lambda x: x[0], reverse=True)])
    surl = "https://raw.githubusercontent.com/nodejs/Release/main/schedule.json"
    try:
        sched = get_json(surl)
        today = _dt.date.today().isoformat()
        lines = []
        for line, info in sched.items():
            if isinstance(info, dict) and info.get("start", "9") <= today <= info.get("end", "0"):
                phase = "maintenance" if info.get("maintenance", "9") <= today else (
                    "active LTS" if info.get("lts", "9") <= today else "current")
                lines.append({"line": line, "phase": phase, "end": info.get("end")})
        res["supported_lines"] = lines
        res["source_urls"].append(surl)
    except Unverified as e:
        res["errors"].append(f"support schedule: {e}")
        res["limitations"].append("support schedule not verified")


def eco_python(args, res):
    from packaging.version import InvalidVersion, Version
    curl_ = "https://peps.python.org/api/release-cycle.json"
    cycle = get_json(curl_)
    res["source_urls"].append(curl_)
    durl = "https://www.python.org/api/v2/downloads/release/?is_published=true&pre_release=false&version=3"
    rels = get_json(durl)
    res["source_urls"].append(durl)
    if not isinstance(cycle, dict) or not isinstance(rels, list):
        raise Unverified("malformed Python release data")
    branch_status = {k: v.get("status") for k, v in cycle.items() if isinstance(v, dict)}
    found = []
    for r in rels:
        name = r.get("name", "") if isinstance(r, dict) else ""
        m = re.fullmatch(r"Python (\S+)", name)
        if not m or r.get("pre_release") or not r.get("is_published", True):
            continue
        try:
            v = Version(m.group(1))
        except InvalidVersion:
            continue
        if v.is_prerelease:
            continue
        status = branch_status.get(f"{v.major}.{v.minor}")
        if status in ("bugfix", "security"):
            found.append((v, r.get("release_date")))
    if not found:
        raise Unverified("no supported stable Python release found")
    found.sort(key=lambda x: x[0], reverse=True)
    res["latest_stable"] = str(found[0][0])
    set_dates(res, "python.org downloads API release_date", stable=found[0][1] or "")
    res["supported_lines"] = [{"line": k, "status": v.get("status"), "end_of_life": v.get("end_of_life")}
                              for k, v in cycle.items() if isinstance(v, dict)
                              and v.get("status") in ("bugfix", "security", "feature")][:8]
    res["limitations"].append("Python has no LTS; 'bugfix' lines get full support, 'security' lines only security fixes, 'feature' is pre-release.")


def eco_rust(args, res):
    url = "https://static.rust-lang.org/dist/channel-rust-stable.toml"
    raw = http_get(url, max_bytes=16 * 1024 * 1024)
    res["source_urls"].append(url)
    try:
        doc = tomllib.loads(raw.decode("utf-8"))
        ver = doc["pkg"]["rust"]["version"]
    except (tomllib.TOMLDecodeError, KeyError, TypeError, UnicodeDecodeError):
        raise Unverified("malformed Rust channel manifest") from None
    m = re.match(r"(\d+\.\d+\.\d+)\b", str(ver))
    if not m:
        raise Unverified("unrecognized Rust version string")
    res["latest_stable"] = m.group(1)
    res["release_date"] = doc.get("date")
    set_dates(res, "date of the stable channel manifest (date only)", stable=str(doc.get("date") or ""))
    res["limitations"].append("Rust has no LTS.")


def eco_dotnet(args, res):
    url = "https://builds.dotnet.microsoft.com/dotnet/release-metadata/releases-index.json"
    try:
        data = get_json(url)
    except Unverified as e:
        res["errors"].append(f"primary source: {e}")
        url = "https://dotnetcli.blob.core.windows.net/dotnet/release-metadata/releases-index.json"
        data = get_json(url)
    res["source_urls"].append(url)
    chans = data.get("releases-index") if isinstance(data, dict) else None
    if not isinstance(chans, list) or not chans:
        raise Unverified("empty or malformed .NET release index")
    supported, pre = [], []
    for c in chans:
        try:
            ck = tuple(int(x) for x in str(c["channel-version"]).split("."))
            rel = str(c["latest-release"])
        except (KeyError, ValueError, TypeError):
            continue
        phase = c.get("support-phase")
        if phase in ("preview", "go-live") or "-" in rel:
            pre.append(rel)
        elif phase in ("active", "maintenance"):
            supported.append((ck, c))
    if not supported:
        raise Unverified("no supported .NET channel found")
    supported.sort(key=lambda x: x[0], reverse=True)
    top = supported[0][1]
    res["latest_stable"] = top["latest-release"]
    res["latest_sdk"] = top.get("latest-sdk")
    lts = [c for _, c in supported if c.get("release-type") == "lts"]
    if lts:
        res["latest_lts"] = lts[0]["latest-release"]
    set_dates(res, ".NET releases-index latest-release-date (date only)", stable=top.get("latest-release-date") or "",
              lts=(lts[0].get("latest-release-date") or "") if lts else None)
    res["supported_lines"] = [{"channel": c["channel-version"], "release_type": c.get("release-type"),
                               "support_phase": c.get("support-phase"), "eol_date": c.get("eol-date")}
                              for _, c in supported]
    res["excluded_versions"]["prerelease"] = bounded(pre)


def eco_jdk(args, res):
    url = "https://api.adoptium.net/v3/info/available_releases"
    info = get_json(url)
    res["source_urls"].append(url)
    try:
        feature, lts = int(info["most_recent_feature_release"]), int(info["most_recent_lts"])
    except (KeyError, TypeError, ValueError):
        raise Unverified("malformed Adoptium release info") from None

    names = {}

    def exact(n: int) -> str | None:
        u = f"https://api.adoptium.net/v3/assets/latest/{n}/hotspot?os=linux&architecture=x64&image_type=jdk"
        try:
            a = get_json(u)
            res["source_urls"].append(u)
            names[n] = a[0].get("release_name")
            return a[0]["version"]["openjdk_version"]
        except (Unverified, KeyError, IndexError, TypeError) as e:
            res["errors"].append(f"exact build for JDK {n}: {e}")
            return None

    def released(n: int) -> str:
        if not isinstance(names.get(n), str):
            return ""
        u = ("https://api.adoptium.net/v3/assets/release_name/eclipse/"
             + urllib.parse.quote(names[n], safe="") + "?os=linux&architecture=x64&image_type=jdk")
        try:
            return str(get_json(u).get("timestamp") or "")  # release time; updated_at is a metadata change
        except (Unverified, AttributeError) as e:
            res["limitations"].append(f"JDK {n} release date not verified: {e}")
            return ""

    res["latest_stable"] = exact(feature) or str(feature)
    res["latest_lts"] = exact(lts) or str(lts)
    set_dates(res, "Adoptium release timestamp", stable=released(feature), lts=released(lts))
    res["available_lts_releases"] = info.get("available_lts_releases")
    res["limitations"].append("Versions are Eclipse Temurin (Adoptium) GA builds; other JDK distributions publish their own builds and dates.")


def eco_dart(args, res):
    url = "https://storage.googleapis.com/dart-archive/channels/stable/release/latest/VERSION"
    data = get_json(url)
    res["source_urls"].append(url)
    v = semver_or_none(str(data.get("version", ""))) if isinstance(data, dict) else None
    if v is None or v.is_prerelease:
        raise Unverified("unexpected Dart stable VERSION data")
    res["latest_stable"] = v.text
    res["release_date"] = data.get("date")
    set_dates(res, "date in the stable channel VERSION file (date only)", stable=str(data.get("date") or ""))
    res["limitations"].append("Dart has no LTS.")


# --------------------------------------------------------------------------
# Ecosystems: packages

_NAME_RULES = {
    "npm": re.compile(r"^(?:@[A-Za-z0-9][A-Za-z0-9._~-]*/)?[A-Za-z0-9][A-Za-z0-9._~-]*$"),
    "pypi": re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$"),
    "crate": re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,63}$"),
    "maven": re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]*:[A-Za-z0-9_][A-Za-z0-9_.-]*$"),
    "nuget": re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$"),
    "pub": re.compile(r"^[a-z_][a-z0-9_]{0,63}$"),
    "go-module": re.compile(r"^[A-Za-z0-9][A-Za-z0-9._~+-]*(?:/[A-Za-z0-9._~+-]+)*$"),
}


def validate_name(eco: str, name: str | None):
    if not name:
        raise Unverified(f"{eco} requires a package name")
    if len(name) > 214 or ".." in name or not _NAME_RULES[eco].match(name):
        raise Unverified(f"invalid {eco} package identifier")
    if eco == "go-module" and "." not in name.split("/")[0]:
        raise Unverified("invalid Go module path: first element must be a domain")


def _go_env(base_env: dict, cwd: str) -> dict:
    p = run_tool(["go", "env", "-json", "GOPROXY", "GOPRIVATE", "GONOPROXY", "GONOSUMDB", "GOSUMDB",
                  "GOFLAGS", "GOINSECURE"], cwd=cwd, env=base_env)
    if p.returncode:
        raise Unverified(tool_error(p, "go env"))
    return json.loads(p.stdout)


def eco_go_module(args, res):
    mod = args.name
    validate_name("go-module", mod)
    if not shutil.which("go"):
        raise Unverified("go command not found; Go module queries use the go command")
    tmp = tempfile.mkdtemp(prefix="lsv-go-")
    try:
        env = dict(os.environ)
        env.update(GOTOOLCHAIN="local", GOWORK="off", GO111MODULE="on")
        work = os.path.join(tmp, "work")
        os.mkdir(work)
        genv = _go_env(env, work)
        # Isolated module cache (writable so it can be removed); keep the user's GOFLAGS.
        env.update(GOMODCACHE=os.path.join(tmp, "modcache"),
                   GOFLAGS=(genv.get("GOFLAGS", "") + " -modcacherw").strip())
        private = (_go_pattern_match(genv.get("GOPRIVATE", ""), mod)
                   or _go_pattern_match(genv.get("GONOPROXY", ""), mod))
        if private:
            res["visibility"] = "private (matches GOPRIVATE/GONOPROXY; queried with your go configuration, no proxy or checksum database)"
            env["GONOSUMDB"] = ",".join(filter(None, [genv.get("GONOSUMDB", ""), mod]))
        else:
            require_public(args, res, "This module path")
            res["visibility"] = "public (asserted with --public; matches no GOPRIVATE/GONOPROXY pattern)"
        res["go_proxy"] = redact(genv.get("GOPROXY", ""))

        def golist(*a):
            p = run_tool(["go", "list", "-m", "-json", *a], cwd=work, env=env)
            if p.returncode:
                err = tool_error(p, "go list")
                if re.search(r"no matching versions|not found|404|410|unrecognized import path", err):
                    raise NotFound(err)
                raise Unverified(err)
            return json.loads(p.stdout)

        latest = golist("--", f"{mod}@latest")
        allv = golist("-versions", "-retracted", "--", mod).get("Versions") or []
        live = set(golist("-versions", "--", mod).get("Versions") or [])
        res["source_urls"].append(f"go list -m (GOPROXY={res['go_proxy']})")
        retracted = [v for v in allv if v not in live]
        pre = [v for v in allv if v in live and (semver_or_none(v) is None or semver_or_none(v).is_prerelease)]
        res["excluded_versions"]["retracted"] = bounded(list(reversed(retracted)))
        res["excluded_versions"]["prerelease"] = bounded(list(reversed(pre)))
        lv = latest.get("Version", "")
        sv = semver_or_none(lv)
        if latest.get("Retracted"):
            res["limitations"].append("go reports the @latest version as retracted")
        elif sv is not None and not sv.is_prerelease:
            res["latest_stable"] = lv
            res["latest_stable_time"] = latest.get("Time")
            set_dates(res, "version time from the Go module proxy (commit time of the tagged revision, not an upload time)",
                      stable=latest.get("Time") or "")
        else:
            res["limitations"].append(f"no release version; go resolves @latest to {lv or 'nothing'} (prerelease or pseudo-version)")
        if latest.get("Deprecated"):
            res["deprecation"] = latest["Deprecated"][:500]
            res["excluded_versions"]["deprecated"] = ["(whole module)"]
        if args.current:
            if args.current in retracted:
                res["current_status"] = "retracted"
        if args.go and res["latest_stable"]:
            want = go_lang_key(args.go)
            if want is None:
                res["errors"].append("--go is not a Go version")
            else:
                parsed = [semver_or_none(v) for v in live]
                stable_live = [x.text for x in sorted((x for x in parsed if x and not x.is_prerelease),
                                                      key=SemVer.key, reverse=True)][:LIST_LIMIT]
                for v in stable_live:
                    vinfo = golist("--", f"{mod}@{v}")
                    gv = vinfo.get("GoVersion")
                    gk = go_lang_key(gv) if gv else None
                    if gk is None or gk <= want:
                        res["latest_compatible"] = v
                        res["latest_compatible_release_date"] = iso_date(vinfo.get("Time"))
                        if gk is None:
                            res["limitations"].append(f"{v} declares no go directive; assumed compatible")
                        break
                else:
                    res["limitations"].append(
                        f"none of the {len(stable_live)} newest stable versions supports Go {args.go}; older ones were not checked")
        # Newer major versions live at a different module path.
        if not mod.startswith("gopkg.in/"):
            m = re.search(r"/v(\d+)$", mod)
            base, major = (mod[: m.start()], int(m.group(1))) if m else (mod, 1)
            found = []
            for k in range(major + 1, major + 11):
                # `-versions` lists tags of exactly this module path; `@latest` on a missing
                # path would fall back to a parent module and download its full source.
                try:
                    vers = golist("-versions", "--", f"{base}/v{k}").get("Versions") or []
                except NotFound:
                    break
                except Unverified as e:
                    res["errors"].append(f"major-version probe v{k}: {e}")
                    break
                if not vers:
                    break
                found.append(f"{base}/v{k}")
            newer = []
            for path in reversed(found):  # validate the highest path that resolves as a module
                try:
                    info = golist("--", f"{path}@latest")
                except Unverified as e:
                    res["limitations"].append(f"{path} has tags but does not resolve as a module: {str(e)[:160]}")
                    continue
                v = semver_or_none(info.get("Version", ""))
                newer.append({"module": path, "latest": info.get("Version"),
                              "stable": bool(v and not v.is_prerelease), "deprecated": info.get("Deprecated")})
                break
            if newer:
                res["newer_major_module_paths"] = newer
                res["limitations"].append("A newer major version is a different module path; moving to it is a migration.")
        else:
            res["limitations"].append("gopkg.in major versions (.vN) were not probed")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


_NPM_JS = r"""
const semver = require(process.argv[1]);
let input = '';
process.stdin.on('data', d => input += d);
process.stdin.on('end', () => {
  const q = JSON.parse(input);
  const out = {invalid: [], prerelease: [], deprecated: [], order: [], highest_stable: null,
               dist_latest_ok: null, compatible: null, compat_unknown: []};
  const ok = [];
  for (const v of q.versions) {
    if (semver.valid(v) === v) ok.push(v); else out.invalid.push(v);
  }
  ok.sort(semver.rcompare);
  out.order = ok;
  for (const v of ok) {
    const meta = (q.meta || {})[v] || {};
    const dep = typeof meta.deprecated === 'string' && meta.deprecated.length > 0;
    if (semver.prerelease(v)) { out.prerelease.push(v); continue; }
    if (dep) { out.deprecated.push(v); continue; }
    if (out.highest_stable === null) out.highest_stable = v;
    if (q.node && out.compatible === null && q.meta) {
      const eng = meta.engines && typeof meta.engines === 'object' ? meta.engines.node : undefined;
      if (typeof eng !== 'string' || !semver.validRange(eng)) { out.compat_unknown.push(v); }
      else if (semver.satisfies(q.node, eng, {includePrerelease: true})) out.compatible = v;
    }
  }
  const dl = q.distLatest;
  if (typeof dl === 'string' && semver.valid(dl) === dl) {
    const meta = (q.meta || {})[dl] || {};
    out.dist_latest_ok = !semver.prerelease(dl) && !(typeof meta.deprecated === 'string' && meta.deprecated);
  }
  out.node_valid = q.node ? semver.valid(q.node) !== null : null;
  process.stdout.write(JSON.stringify(out));
});
"""


def _npm_semver(payload: dict) -> dict:
    node, npm = shutil.which("node"), shutil.which("npm")
    if not node or not npm:
        raise Unverified("node/npm not found; npm version rules come from npm's own semver library")
    lib = os.path.join(os.path.dirname(os.path.realpath(npm)), "..", "node_modules", "semver")
    if not os.path.isfile(os.path.join(lib, "package.json")):
        raise Unverified("npm's bundled semver library was not found")
    tmp = tempfile.mkdtemp(prefix="lsv-npm-")
    try:
        p = run_tool([node, "-e", _NPM_JS, os.path.realpath(lib)], cwd=tmp, stdin_data=json.dumps(payload))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    if p.returncode:
        raise Unverified(tool_error(p, "node semver"))
    return json.loads(p.stdout)


def _npm_env() -> dict:
    env = dict(os.environ)
    env.update(npm_config_update_notifier="false", npm_config_fund="false", npm_config_audit="false",
               NO_UPDATE_NOTIFIER="1")
    return env


def _npm_config(key: str, cwd: str) -> str:
    p = run_tool(["npm", "config", "get", key], cwd=cwd, env=_npm_env())
    if p.returncode:
        raise Unverified(tool_error(p, "npm config get"))
    val = p.stdout.strip()
    return "" if val in ("undefined", "null") else val


def eco_npm(args, res):
    name = args.name
    validate_name("npm", name)
    if not shutil.which("npm"):
        raise Unverified("npm not found")
    project = os.path.realpath(args.project)
    scope = name.split("/")[0] if name.startswith("@") else None
    registry = (_npm_config(f"{scope}:registry", project) if scope else "") or _npm_config("registry", project)
    host = _host(registry)
    if not host:
        raise Unverified("could not determine the configured npm registry")
    public_dest = host in PUBLIC_NPM
    res["registry"] = url_for_report(registry)
    if public_dest:
        require_public(args, res, "This package name")
        res["visibility"] = "public (asserted with --public; no private registry configured for it)"
        url = registry.rstrip("/") + "/" + urllib.parse.quote(name, safe="@")
        try:
            doc = get_json(url, accept="application/json")  # full document: includes the `time` map
        except Unverified as e:
            if "exceeded" not in str(e):
                raise
            doc = get_json(url, accept="application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8")
            res["limitations"].append("full package document too large; publication dates not available")
        times = doc.get("time") if isinstance(doc, dict) else None
        res["source_urls"].append(url_for_report(url))
        versions = doc.get("versions") if isinstance(doc, dict) else None
        if not isinstance(versions, dict) or not versions:
            raise Unverified("registry returned no versions")
        meta = {v: {"deprecated": m.get("deprecated"), "engines": m.get("engines")}
                for v, m in versions.items() if isinstance(m, dict)}
        tags = doc.get("dist-tags") or {}
    else:
        res["visibility"] = "configured registry (queried with npm and your .npmrc; nothing sent to a public registry)"
        p = run_tool(["npm", "view", "--json", "--", name, "versions", "dist-tags"], cwd=project, env=_npm_env())
        if p.returncode:
            err = tool_error(p, "npm view")
            raise (NotFound if "E404" in err else Unverified)(err)
        doc = json.loads(p.stdout or "{}")
        vs = doc.get("versions") or []
        if isinstance(vs, str):
            vs = [vs]
        tags = doc.get("dist-tags") or {}
        meta = None
        versions = {v: None for v in vs}
        res["source_urls"].append(f"npm view (registry {res['registry']})")
        pt = run_tool(["npm", "view", "--json", "--", name, "time"], cwd=project, env=_npm_env())
        try:
            times = json.loads(pt.stdout) if pt.returncode == 0 and pt.stdout.strip() else None
        except ValueError:
            times = None
    r = _npm_semver({"versions": list(versions), "meta": meta, "distLatest": tags.get("latest"),
                     "node": args.node})
    if meta is None:  # configured registry: fetch deprecation/engines only for top candidates
        stable = [v for v in r["order"] if v not in r["prerelease"]][:LIST_LIMIT]
        meta = {}
        for v in stable:
            p = run_tool(["npm", "view", "--json", "--", f"{name}@{v}", "deprecated", "engines"],
                         cwd=project, env=_npm_env())
            if p.returncode:
                res["errors"].append(tool_error(p, "npm view"))
                break
            d = json.loads(p.stdout or "{}")
            meta[v] = d if isinstance(d, dict) else {}
            if not meta[v].get("deprecated"):
                break
        r = _npm_semver({"versions": list(versions), "meta": meta, "distLatest": tags.get("latest"),
                         "node": args.node})
    ex = res["excluded_versions"]
    ex["prerelease"] = bounded(r["prerelease"])
    ex["deprecated"] = bounded(r["deprecated"])
    res["dist_tags"] = {k: tags[k] for k in list(tags)[:LIST_LIMIT]}
    hs, dl = r["highest_stable"], tags.get("latest")
    if r["dist_latest_ok"]:
        res["latest_stable"] = dl
        if hs and hs != dl:
            res["highest_stable_semver"] = hs
            res["limitations"].append(
                f"dist-tag 'latest' is {dl}, but a higher stable version {hs} exists; the publisher has not marked it latest.")
    elif hs:
        res["latest_stable"] = hs
        res["limitations"].append(f"dist-tag 'latest' ({dl}) is a prerelease, deprecated or invalid; used the highest stable version.")
    if res["latest_stable"]:
        m = (meta or {}).get(res["latest_stable"]) or {}
        if isinstance(m.get("engines"), dict) and "node" in m["engines"]:
            res["latest_stable_engines_node"] = str(m["engines"]["node"])[:200]
    if args.node:
        if r.get("node_valid") is False:
            res["errors"].append("--node is not a valid version")
        else:
            res["latest_compatible"] = r["compatible"]
            if r["compat_unknown"]:
                res["limitations"].append(f"{len(r['compat_unknown'])} newer stable version(s) declare no valid engines.node; not counted as compatible.")
    if r["invalid"]:
        res["limitations"].append(f"{len(r['invalid'])} invalid version string(s) ignored")
    if isinstance(times, dict):  # keys `created`/`modified` are document metadata, not releases
        set_dates(res, "npm registry publication time of the version",
                  stable=(times.get(res["latest_stable"]) or "") if res["latest_stable"] else None,
                  compatible=(times.get(res["latest_compatible"]) or "") if res["latest_compatible"] else None)
    if not hs and r["deprecated"]:
        res["deprecation"] = "every stable version is deprecated"
        msg = ((meta or {}).get(r["deprecated"][0]) or {}).get("deprecated")
        res["deprecation_message"] = str(msg)[:300] if msg else None
        res["highest_deprecated_stable"] = r["deprecated"][0]
    if args.current and args.current in r["deprecated"]:
        res["current_status"] = "deprecated"


def _pip_indexes(project: str) -> dict:
    """Configured package indexes: pip's own (index, extra) and any from uv/poetry/pdm."""
    pip_index = os.environ.get("PIP_INDEX_URL", "").split()
    pip_extra = os.environ.get("PIP_EXTRA_INDEX_URL", "").split()
    urls: list[str] = []
    for k in ("UV_INDEX_URL", "UV_EXTRA_INDEX_URL", "UV_DEFAULT_INDEX", "UV_INDEX"):
        urls += os.environ.get(k, "").split()
    if shutil.which("pip3"):
        p = run_tool(["pip3", "config", "list"], cwd=tempfile.gettempdir(),
                     env=dict(os.environ, PIP_DISABLE_PIP_VERSION_CHECK="1"))
        for line in p.stdout.splitlines():
            m = re.match(r"^[\w.-]*\.(index-url|extra-index-url)=(.*)$", line)
            if m:
                vals = m.group(2).strip("'\" ").split()
                if m.group(1) == "index-url" and not pip_index:
                    pip_index = vals
                elif m.group(1) == "extra-index-url":
                    pip_extra += vals
    candidates = [os.path.join(project, "pyproject.toml"), os.path.join(project, "uv.toml"),
                  os.path.expanduser("~/.config/uv/uv.toml")]
    for f in candidates:
        try:
            with open(f, "rb") as fh:
                doc = tomllib.load(fh)
        except (OSError, tomllib.TOMLDecodeError):
            continue
        tool = doc.get("tool", {}) if f.endswith("pyproject.toml") else {"uv": doc}
        uv = tool.get("uv", {}) or {}
        for idx in uv.get("index", []) or []:
            if isinstance(idx, dict) and idx.get("url"):
                urls.append(idx["url"])
        for k in ("index-url", "extra-index-url"):
            v = uv.get(k)
            urls += v if isinstance(v, list) else ([v] if isinstance(v, str) else [])
        for src in (tool.get("poetry", {}) or {}).get("source", []) or []:
            if isinstance(src, dict) and src.get("url"):
                urls.append(src["url"])
        for src in (tool.get("pdm", {}) or {}).get("source", []) or []:
            if isinstance(src, dict) and src.get("url"):
                urls.append(src["url"])
    pip_index = pip_index or ["https://pypi.org/simple"]
    every = [u for u in pip_index + pip_extra + urls if u]
    return {"pip": pip_index + pip_extra, "private": [u for u in every if _host(u) not in PUBLIC_PYPI]}


def eco_pypi(args, res):
    from packaging.specifiers import InvalidSpecifier, SpecifierSet
    from packaging.utils import canonicalize_name
    from packaging.version import InvalidVersion, Version
    name = args.name
    validate_name("pypi", name)
    project = os.path.realpath(args.project)
    idx = _pip_indexes(project)
    private = idx["private"]
    if private:
        res["private_indexes_configured"] = [url_for_report(u) for u in private][:5]
    if not args.public:
        pip_public = any(_host(u) in PUBLIC_PYPI for u in idx["pip"])
        if private and not pip_public and shutil.which("pip3"):
            return _pypi_via_pip(args, res)  # pip only talks to the configured private index
        require_public(args, res, "This package name")
    res["visibility"] = "public (asserted with --public)"
    if private:
        res["limitations"].append("Private package indexes are configured; the name was still sent to pypi.org because --public was given.")
    canon = canonicalize_name(name)
    url = f"https://pypi.org/pypi/{canon}/json"
    doc = get_json(url)
    res["source_urls"].append(url)
    rels = doc.get("releases") if isinstance(doc, dict) else None
    if not isinstance(rels, dict) or not rels:
        raise Unverified("PyPI returned no releases")
    good, pre, yanked, nofiles, invalid = [], [], [], [], []
    for vs, files in rels.items():  # noqa: B007
        try:
            v = Version(vs)
        except InvalidVersion:
            invalid.append(vs)
            continue
        if not isinstance(files, list) or not files:
            nofiles.append(v)
            continue
        if all(isinstance(f, dict) and f.get("yanked") for f in files):
            yanked.append(v)
            continue
        if v.is_prerelease:
            pre.append(v)
            continue
        live_files = [f for f in files if isinstance(f, dict) and not f.get("yanked")]
        reqs = {f.get("requires_python") or "" for f in live_files}
        ups = sorted(u for u in (iso_date(f.get("upload_time_iso_8601")) for f in live_files) if u)
        good.append((v, reqs, ups[0] if ups else ""))
    good.sort(key=lambda x: x[0], reverse=True)
    ex = res["excluded_versions"]
    ex["prerelease"] = bounded([str(v) for v in sorted(pre, reverse=True)])
    ex["yanked"] = bounded([str(v) for v in sorted(yanked, reverse=True)])
    if nofiles:
        res["limitations"].append(f"{len(nofiles)} release(s) without files ignored")
    if invalid:
        res["limitations"].append(f"{len(invalid)} non-PEP 440 version(s) ignored")
    if good:
        res["latest_stable"] = str(good[0][0])
        res["latest_stable_requires_python"] = sorted(good[0][1])[0] or None
        set_dates(res, "earliest upload time of the version's files on PyPI", stable=good[0][2])
    res["registry_latest"] = (doc.get("info") or {}).get("version")
    if args.python and good:
        try:
            pyv = Version(args.python)
        except InvalidVersion:
            res["errors"].append("--python is not a valid version")
        else:
            unknown = 0
            for v, reqs, up in good:
                ok = False
                for r in reqs:
                    if not r:
                        ok = True
                        break
                    try:
                        if SpecifierSet(r).contains(pyv, prereleases=True):
                            ok = True
                            break
                    except InvalidSpecifier:
                        unknown += 1
                if ok:
                    res["latest_compatible"] = str(v)
                    res["latest_compatible_release_date"] = iso_date(up)
                    break
            if unknown:
                res["limitations"].append(f"{unknown} invalid Requires-Python specifier(s) ignored")
    if args.current:
        try:
            cv = Version(args.current)
            if cv in yanked:
                res["current_status"] = "yanked"
        except InvalidVersion:
            res["errors"].append("--current is not a valid PEP 440 version")
    surl = f"https://pypi.org/simple/{canon}/"
    try:
        simple = get_json(surl, accept="application/vnd.pypi.simple.v1+json")
        st = (simple.get("project-status") or {}) if isinstance(simple, dict) else {}
        res["project_status"] = st.get("status", "active")
        if st.get("status") in ("deprecated", "archived", "quarantined"):
            res["deprecation"] = f"project status: {st.get('status')}" + (f" ({st.get('reason')})" if st.get("reason") else "")
        res["source_urls"].append(surl)
    except Unverified as e:
        res["errors"].append(f"project status: {e}")
        res["limitations"].append("project status (deprecated/archived) not verified")
    if not good:
        raise Unverified("no installable stable release found")


def _pypi_via_pip(args, res):
    from packaging.version import InvalidVersion, Version
    res["visibility"] = "configured private index (queried with pip index and your pip configuration)"
    p = run_tool(["pip3", "index", "versions", "--pre", "--", args.name], cwd=tempfile.gettempdir(),
                 env=dict(os.environ, PIP_DISABLE_PIP_VERSION_CHECK="1"))
    if p.returncode:
        raise Unverified(tool_error(p, "pip index"))
    m = re.search(r"Available versions:\s*(.+)", p.stdout)
    if not m:
        raise Unverified("pip index returned no versions")
    vs = []
    for s in m.group(1).split(","):
        try:
            vs.append(Version(s.strip()))
        except InvalidVersion:
            pass
    stable = sorted((v for v in vs if not v.is_prerelease), reverse=True)
    res["excluded_versions"]["prerelease"] = bounded([str(v) for v in sorted(vs, reverse=True) if v.is_prerelease])
    res["source_urls"].append("pip index versions (configured index)")
    if not stable:
        raise Unverified("no stable version on the configured index")
    res["latest_stable"] = str(stable[0])
    res["limitations"].append("pip index does not report yanked status, Requires-Python or project status; those were not verified.")
    res["_partial"] = True


def _crate_path(name: str) -> str:
    n = name.lower()
    if len(n) <= 2:
        return f"{len(n)}/{n}"
    if len(n) == 3:
        return f"3/{n[0]}/{n}"
    return f"{n[:2]}/{n[2:4]}/{n}"


def eco_crate(args, res):
    name = args.name
    validate_name("crate", name)
    require_public(args, res, "This crate name")
    res["visibility"] = "public (asserted with --public)"
    url = f"https://index.crates.io/{_crate_path(name)}"
    raw = http_get(url, max_bytes=32 * 1024 * 1024)
    res["source_urls"].append(url)
    entries = []
    for line in raw.decode("utf-8", "replace").splitlines():
        if not line.strip():
            continue
        try:
            e = json.loads(line)
        except ValueError:
            res["errors"].append("malformed index line ignored")
            continue
        v = semver_or_none(str(e.get("vers", ""))) if isinstance(e, dict) else None
        if v is not None:
            entries.append((v, bool(e.get("yanked")), e.get("rust_version")))
    if not entries:
        raise Unverified("crate index returned no versions")
    entries.sort(key=lambda x: x[0].key(), reverse=True)
    stable = [x for x in entries if not x[1] and not x[0].is_prerelease]
    ex = res["excluded_versions"]
    ex["prerelease"] = bounded([v.text for v, y, _ in entries if v.is_prerelease and not y])
    ex["yanked"] = bounded([v.text for v, y, _ in entries if y])
    if stable:
        res["latest_stable"] = stable[0][0].text
        res["latest_stable_rust_version"] = stable[0][2]
    if args.rust and stable:
        try:
            want = tuple(int(x) for x in args.rust.split("."))
        except ValueError:
            res["errors"].append("--rust is not a version like 1.80 or 1.80.1")
        else:
            for v, _, rv in stable:
                try:
                    need = tuple(int(x) for x in str(rv).split(".")) if rv else None
                except ValueError:
                    continue
                if need is None or need <= want + (0,) * (len(need) - len(want)):
                    res["latest_compatible"] = v.text
                    if need is None:
                        res["limitations"].append(f"{v.text} declares no rust-version; treated as compatible, as Cargo's resolver does")
                    break
    if args.current and any(v.text == args.current and y for v, y, _ in entries):
        res["current_status"] = "yanked"
    res["limitations"].append("crates.io has no per-version deprecation flag.")

    def created(ver):
        if not ver:
            return None
        u = f"https://crates.io/api/v1/crates/{name.lower()}/{ver}"
        try:
            d = get_json(u, max_bytes=1024 * 1024)
            return str(((d.get("version") or {}) if isinstance(d, dict) else {}).get("created_at") or "")
        except Unverified as e:
            res["limitations"].append(f"release date of {ver} not verified: {e}")
            return None
    if stable:
        st = created(res["latest_stable"])
        cp = st if res["latest_compatible"] == res["latest_stable"] else created(res["latest_compatible"])
        set_dates(res, "crates.io publication time (created_at)", stable=st, compatible=cp)
    if not stable:
        raise Unverified("no non-yanked stable version")


def eco_maven(args, res):
    coord = args.name
    validate_name("maven", coord)
    require_public(args, res, "This Maven coordinate")
    res["visibility"] = "public (asserted with --public; queried Maven Central)"
    group, artifact = coord.split(":")
    url = f"https://repo1.maven.org/maven2/{group.replace('.', '/')}/{artifact}/maven-metadata.xml"
    raw = http_get(url, max_bytes=8 * 1024 * 1024)
    res["source_urls"].append(url)
    if b"<!DOCTYPE" in raw or b"<!ENTITY" in raw:
        raise Unverified("refused metadata containing DTD/entities")
    try:
        root = ET.fromstring(raw)
    except ET.ParseError:
        raise Unverified("malformed maven-metadata.xml") from None
    versions = [e.text.strip() for e in root.iter("version") if e.text and e.text.strip()]
    if not versions:
        raise Unverified("maven-metadata.xml lists no versions")
    ordered = maven_sorted(versions)
    stable = [v for v in ordered if v.classify() != "prerelease"]
    res["excluded_versions"]["prerelease"] = bounded([v.text for v in ordered if v.classify() == "prerelease"])
    rel = root.find("versioning/release")
    res["metadata_release"] = rel.text if rel is not None else None
    if stable:
        top = stable[0]
        res["latest_stable"] = top.text
        if top.classify() == "variant":
            res["limitations"].append(
                f"{top.text} carries a non-standard qualifier ({', '.join(q for q in top.qualifiers() if q)}), "
                "treated as a release variant; check whether another variant (for example -android) fits the project.")
        res["release_variants"] = bounded([v.text for v in stable if v.classify() == "variant"][:LIST_LIMIT])
    res["limitations"].append("Maven Central has no yanked/deprecated flags; relocations are not checked.")
    if stable:
        purl = (f"https://repo1.maven.org/maven2/{group.replace('.', '/')}/{artifact}/"
                f"{urllib.parse.quote(stable[0].text)}/{artifact}-{urllib.parse.quote(stable[0].text)}.pom")
        try:
            lm = http_head(purl).get("last-modified") or ""
            set_dates(res, "Last-Modified of the published POM on Maven Central (upload time; not maven-metadata.xml lastUpdated)",
                      stable=lm)
        except Unverified as e:
            res["limitations"].append(f"release date not verified: {e}")
    if not stable:
        raise Unverified("no stable version found")


def _nuget_private_patterns(project: str) -> list[str]:
    """packageSourceMapping patterns that route names to non-nuget.org sources."""
    files, d = [], project
    while True:
        for n in ("NuGet.Config", "nuget.config", "NuGet.config"):
            f = os.path.join(d, n)
            if os.path.isfile(f):
                files.append(f)
        parent = os.path.dirname(d)
        if parent == d:
            break
        d = parent
    files.append(os.path.expanduser("~/.nuget/NuGet/NuGet.Config"))
    patterns = []
    for f in files:
        try:
            with open(f, "rb") as fh:
                data = fh.read(1024 * 1024)
            if b"<!DOCTYPE" in data or b"<!ENTITY" in data:
                continue
            root = ET.fromstring(data)
        except (OSError, ET.ParseError):
            continue
        srcs = {a.get("key"): a.get("value", "") for a in root.findall("packageSources/add")}
        for ps in root.findall("packageSourceMapping/packageSource"):
            if "nuget.org" in _host(srcs.get(ps.get("key"), "")):
                continue
            patterns += [p.get("pattern", "") for p in ps.findall("package")]
    return [p for p in patterns if p]


def eco_nuget(args, res):
    pid = args.name
    validate_name("nuget", pid)
    for pat in _nuget_private_patterns(os.path.realpath(args.project)):
        if fnmatch.fnmatchcase(pid.lower(), pat.lower()):
            raise Refused("this package ID is mapped to a private NuGet source (packageSourceMapping); not queried")
    require_public(args, res, "This package ID")
    res["visibility"] = "public (asserted with --public; not mapped to a private source)"
    url = f"https://api.nuget.org/v3/registration5-gz-semver2/{pid.lower()}/index.json"
    idx = get_json(url)
    res["source_urls"].append(url)
    entries = []
    pages = idx.get("items") if isinstance(idx, dict) else None
    if not isinstance(pages, list):
        raise Unverified("malformed NuGet registration index")
    for page in pages[:60]:
        items = page.get("items") if isinstance(page, dict) else None
        if items is None and isinstance(page, dict) and page.get("@id"):
            items = get_json(page["@id"]).get("items")
        for it in items or []:
            ce = it.get("catalogEntry") if isinstance(it, dict) else None
            if isinstance(ce, dict) and isinstance(ce.get("version"), str):
                entries.append(ce)
    vs = []
    for ce in entries:
        try:
            vs.append((NuGetVersion(ce["version"]), ce))
        except ValueError:
            continue
    if not vs:
        raise Unverified("no versions in NuGet registration")
    vs.sort(key=lambda x: x[0].key(), reverse=True)
    ex = res["excluded_versions"]
    unlisted = [v.text for v, ce in vs if ce.get("listed") is False]
    ex["prerelease"] = bounded([v.text for v, ce in vs if v.is_prerelease])
    ex["deprecated"] = bounded([v.text for v, ce in vs if ce.get("deprecation")])
    res["excluded_versions"]["unlisted"] = bounded(unlisted)
    stable = [(v, ce) for v, ce in vs if not v.is_prerelease and ce.get("listed") is not False and not ce.get("deprecation")]
    if stable:
        res["latest_stable"] = stable[0][0].text
        set_dates(res, "NuGet catalog 'published' time", stable=str(stable[0][1].get("published") or ""))
        vul = stable[0][1].get("vulnerabilities")
        if vul:
            res["latest_stable_vulnerabilities"] = len(vul)
    else:
        dep = [ce.get("deprecation") for _, ce in vs if ce.get("deprecation")]
        if dep:
            res["deprecation"] = ", ".join((dep[0] or {}).get("reasons", []))[:200]
        raise Unverified("no listed, non-deprecated stable version")
    if args.current:
        for v, ce in vs:
            if v.text.lower() == args.current.lower():
                if ce.get("deprecation"):
                    res["current_status"] = "deprecated: " + ", ".join(ce["deprecation"].get("reasons", []))
                elif ce.get("listed") is False:
                    res["current_status"] = "unlisted"


def eco_pub(args, res):
    name = args.name
    validate_name("pub", name)
    require_public(args, res, "This package name")
    res["visibility"] = "public (asserted with --public; queried pub.dev)"
    if os.environ.get("PUB_HOSTED_URL"):
        res["limitations"].append("PUB_HOSTED_URL is set; pub.dev was queried because --public was given.")
    url = f"https://pub.dev/api/packages/{name}"
    doc = get_json(url, accept="application/vnd.pub.v2+json")
    res["source_urls"].append(url)
    vs = []
    for e in (doc.get("versions") or []) if isinstance(doc, dict) else []:
        v = semver_or_none(str(e.get("version", ""))) if isinstance(e, dict) else None
        if v is not None:
            sdk = ((e.get("pubspec") or {}).get("environment") or {}).get("sdk")
            vs.append((v, bool(e.get("retracted")), sdk, e.get("published")))
    if not vs:
        raise Unverified("pub.dev returned no versions")
    vs.sort(key=lambda x: (x[0].key(), x[0].build), reverse=True)
    ex = res["excluded_versions"]
    ex["prerelease"] = bounded([v.text for v, r, *_ in vs if v.is_prerelease and not r])
    ex["retracted"] = bounded([v.text for v, r, *_ in vs if r])
    stable = [x for x in vs if not x[1] and not x[0].is_prerelease]
    if stable:
        res["latest_stable"] = stable[0][0].text
        res["latest_stable_sdk_constraint"] = stable[0][2]
        set_dates(res, "pub.dev publication time", stable=str(stable[0][3] or ""))
    res["registry_latest"] = ((doc.get("latest") or {}).get("version"))
    ourl = f"https://pub.dev/api/packages/{name}/options"
    try:
        opt = get_json(ourl)
        res["source_urls"].append(ourl)
        if opt.get("isDiscontinued"):
            res["deprecation"] = "discontinued" + (f"; replaced by {opt['replacedBy']}" if opt.get("replacedBy") else "")
            ex["deprecated"] = ["(whole package)"]
    except (Unverified, AttributeError) as e:
        res["errors"].append(f"discontinued status: {e}")
        res["limitations"].append("discontinued status not verified")
    res["limitations"].append("SDK compatibility is not evaluated (pub applies Dart 3 constraint rewriting); check latest_stable_sdk_constraint.")
    if args.current and any(v.text == args.current and r for v, r, *_ in vs):
        res["current_status"] = "retracted"
    if not stable:
        raise Unverified("no non-retracted stable version")


ECOSYSTEMS = {
    "go": eco_go_toolchain, "go-module": eco_go_module, "node": eco_node, "npm": eco_npm,
    "python": eco_python, "pypi": eco_pypi, "rust": eco_rust, "crate": eco_crate, "maven": eco_maven,
    "nuget": eco_nuget, "dotnet": eco_dotnet, "jdk": eco_jdk, "dart": eco_dart, "pub": eco_pub,
}
ALIASES = {"golang": "go", "gomod": "go-module", "nodejs": "node", "crates": "crate", "cargo": "crate",
           "pip": "pypi", "java": "jdk", "net": "dotnet", ".net": "dotnet"}
NEEDS_NAME = {"go-module", "npm", "pypi", "crate", "maven", "nuget", "pub"}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("ecosystem", help="one of: " + ", ".join(ECOSYSTEMS))
    ap.add_argument("name", nargs="?", help="package/module/coordinate (group:artifact for Maven)")
    ap.add_argument("--public", action="store_true", help="assert the name is a public package")
    ap.add_argument("--current", help="version currently used, for status checks")
    ap.add_argument("--project", default=".", help="project directory whose registry config applies (default: .)")
    ap.add_argument("--node", help="Node.js version for npm engines compatibility")
    ap.add_argument("--python", help="Python version for Requires-Python compatibility")
    ap.add_argument("--rust", help="Rust version for rust-version compatibility")
    ap.add_argument("--go", help="Go version for go.mod compatibility")
    ap.add_argument("--timeout", type=float, default=TIMEOUT, help="per-operation network timeout in seconds")
    ap.add_argument("--deadline", type=float, default=DEFAULT_DEADLINE,
                    help="total time budget in seconds for all requests and tools (default 60)")
    args = ap.parse_args(argv)
    globals()["TIMEOUT"] = max(1.0, min(args.timeout, 300.0))
    globals()["_DEADLINE"] = time.monotonic() + max(1.0, min(args.deadline, 600.0))
    eco = ALIASES.get(args.ecosystem.lower(), args.ecosystem.lower())
    res = new_result(eco, args.name, args.current)
    if eco not in ECOSYSTEMS:
        res["errors"].append(f"unsupported ecosystem '{args.ecosystem}'; follow the manual methods in SKILL.md")
        print(json.dumps(res, indent=1))
        return 1
    if eco not in NEEDS_NAME and args.name:
        res["errors"].append(f"{eco} takes no package name")
        print(json.dumps(res, indent=1))
        return 2
    try:
        ECOSYSTEMS[eco](args, res)
        partial = res.pop("_partial", False) or bool(res["errors"])
        if res["latest_stable"] is None:
            # A verified "no usable stable version" (e.g. every release deprecated) is an answer.
            res["verification_status"] = "verified" if res.get("deprecation") and not res["errors"] else "unverified"
        else:
            res["verification_status"] = "partial" if partial else "verified"
    except Refused as e:
        res["verification_status"] = "refused"
        res["errors"].append(str(e))
    except NotFound as e:
        res["verification_status"] = "not_found"
        res["errors"].append(str(e))
    except Unverified as e:
        res.pop("_partial", None)
        res["errors"].append(str(e))
        res["verification_status"] = "partial" if res["latest_stable"] else "unverified"
    except ImportError as e:
        res["errors"].append(f"missing Python module for {eco} version rules: {e.name}")
    for k, v in list(res["excluded_versions"].items()):
        if not v and k not in ("prerelease", "yanked", "retracted", "deprecated"):
            del res["excluded_versions"][k]
    print(json.dumps(res, indent=1, default=str))
    return {"verified": 0, "partial": 3}.get(res["verification_status"], 1)


if __name__ == "__main__":
    sys.exit(main())
