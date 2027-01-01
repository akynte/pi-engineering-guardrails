---
name: latest-stable-version
description: Determine the latest officially released stable, LTS, and compatible versions of a language, runtime, SDK, framework, package, or container image through live, read-only queries of official release APIs and registries. Use before selecting, introducing, installing, or upgrading any version, and whenever asked what the current or latest version is.
---

# Latest stable version

Find versions from live official sources. Never answer from memory, and never
treat a remembered version as a fallback.

## Rules

- Read-only. Do not install, upgrade, add, or remove anything to learn a
  version. Do not run commands that edit manifests or lockfiles
  (`npm install`, `go get`, `cargo add`, `uv add`, `dotnet add`, ...).
- Run version queries from an empty temporary directory
  (`cd "$(mktemp -d)"`) unless you need the project's registry
  configuration, and then use only the read-only commands listed below.
- Avoid implicit toolchain downloads: set `GOTOOLCHAIN=local` for `go`
  commands, and do not run commands that trigger rustup, nvm/fnm/volta,
  pyenv, or similar to fetch a toolchain. If a query fails because the local
  toolchain is too old, report it; do not switch toolchains.
- Privacy: query public registries only for public names. Private or internal
  packages (company scopes, private module hosts, names covered by
  `GOPRIVATE`, scoped registries in `.npmrc`, a custom pip `index-url`, a
  NuGet or Maven mirror) must be checked only through the project's configured
  tooling (`go list`, `npm view`, `pip index`) or not at all. Never send source
  code, credentials, or internal paths to a public service.
- Respect configured private registries and mirrors; do not bypass them.
- Query only what the task needs. In scoped work, do not survey unrelated
  dependencies.
- If one method fails, try another authoritative one listed below. If all
  fail, report the version as unverified.
- Prefer the helper (next section) for the ecosystems it supports.

## In a subagent

- With bash: run the helper below first for supported ecosystems. Use the
  manual methods only if the helper is missing, does not support the
  ecosystem, or fails.
- Without bash or network access: stop and report immediately that live
  verification is not possible here and which capability is missing, so the
  parent agent verifies it. Do not try anything else.
- Never use local package caches (`~/.npm`, pip or Go module caches),
  lockfiles, remembered versions, or old documentation as a substitute for a
  live query, and do not spend tool calls reconstructing registry data from
  local files.

## Classify before choosing

Report these separately and never substitute one for another silently:

- **Latest stable**: the highest final release (not alpha, beta, rc,
  preview, canary, nightly, next, dev, snapshot, milestone, or experimental).
- **Latest LTS**: the newest release on a long-term-support line, where the
  technology has one (Node.js, Java, .NET, Ubuntu bases, ...).
- **Latest compatible**: the highest stable release that satisfies the
  project's constraints: language or runtime version (`engines`,
  `requires_python`, `rust_version`, the `go` directive, SDK constraints),
  platform, peer dependencies, and the current major version when a major
  migration is out of scope.

Exclude yanked (PyPI, crates.io), retracted (Go, pub.dev), unlisted (NuGet),
deprecated (npm), discontinued (pub.dev), or abandoned (Packagist) releases,
and end-of-life lines. Mention them if the project currently uses them.

A registry's `latest` tag is a publisher convention, not proof of the highest
stable version. Check it against the version list and its status fields.
GitHub's "latest release" is chosen by creation date, not by version number.

Compare versions semantically (1.10 > 1.9), not as strings.

## Preferred: the helper

For supported ecosystems, run the bundled helper first. It queries the
official sources live, applies each ecosystem's own version rules, and prints
one bounded JSON object:

```sh
H=~/.pi/agent/skills/latest-stable-version/scripts/latest_version.py
python3 -I "$H" go                                   # Go toolchain
python3 -I "$H" go-module golang.org/x/mod --public --go 1.25
python3 -I "$H" node                                 # Node.js stable + LTS
python3 -I "$H" npm next --public --node 22.12.0
python3 -I "$H" python                               # CPython
python3 -I "$H" pypi requests --public --python 3.12 --current 2.31.0
python3 -I "$H" rust
python3 -I "$H" crate serde --public --rust 1.80
python3 -I "$H" jdk                                  # Temurin GA + LTS
python3 -I "$H" maven org.apache.commons:commons-lang3 --public
python3 -I "$H" dotnet
python3 -I "$H" nuget Newtonsoft.Json --public
python3 -I "$H" dart
python3 -I "$H" pub http --public
```

- `--public` asserts that the name is a public package. Use it only for
  well-known public packages or names the user identified as public. Without
  it, a name is queried only through a configured private registry (`GOPRIVATE`
  or `GONOPROXY` for Go, `.npmrc` registries for npm, a private-only pip index)
  or not at all (`"verification_status": "refused"`). A name mapped to a
  private registry is never sent to a public one, even with `--public`.
- Run it from the project directory (or pass `--project DIR`) so the
  project's `.npmrc`, `pyproject.toml`, and `NuGet.Config` apply.
- `latest_stable_release_date`, `latest_lts_release_date` and
  `latest_compatible_release_date` are publication dates in ISO 8601 at the
  source's precision (date-only where the source gives only a date);
  `release_date_source` says what each date means. null means the date could
  not be verified; it does not affect the version result. A recent date is
  not a reason to reject a stable release.
- `--current V` reports whether the version in use is yanked, retracted,
  deprecated, or unlisted. `--node`, `--python`, `--rust`, `--go` fill
  `latest_compatible` from the registry's declared requirements.
- Exit status: 0 `verified`, 3 `partial` (read `limitations` and `errors`),
  1 `unverified`, `refused`, or `not_found`, 2 usage error. On anything but 0,
  report what could not be verified; do not fill gaps from memory.
- Read `limitations`: they carry facts such as a dist-tag that is not the
  highest stable version, a Maven variant qualifier (`-jre`), or a newer Go
  major version that lives at a different module path.
- It does not judge release notes, breaking changes, or migrations. Do that
  yourself from the official release notes.

Use the manual methods below for other ecosystems (Flutter, PHP, Packagist,
GitHub releases, container images, Gradle, ...) or when the helper fails.

## Manual methods

All commands below were tested as read-only on 2026-12-15. They need `curl`
and `jq`; without `jq`, parse with `python3 -I -c 'import json,sys; ...'`.

Replace `MOD`, `PKG`, `NAME`, and similar placeholders. `T` is a temporary
directory (`T=$(mktemp -d)`).

### Go toolchain

Supported stable releases, newest first (add `&include=all` for history):

```sh
curl -fsS 'https://go.dev/dl/?mode=json' | jq -r '.[] | select(.stable) | .version'
```

### Go modules

`go list` honours `GOPROXY`, `GOPRIVATE`, and retractions, and shows
`Retracted` and `Deprecated`:

```sh
cd "$(mktemp -d)" && GOTOOLCHAIN=local go list -m -json MOD@latest
GOTOOLCHAIN=local go list -m -versions MOD     # retracted hidden unless -retracted
GOTOOLCHAIN=local go list -m -u -json all      # inside a project; read-only
```

Public fallback: `https://proxy.golang.org/MOD/@v/list` (does not apply
retractions). Major versions v2+ change the module path (`MOD/v2`); check
them separately.

### Node.js

`index.json` is newest first; `lts` is a codename or `false`. It can list a
prerelease first (an alpha was first in testing), so filter on the version:

```sh
curl -fsS https://nodejs.org/dist/index.json | jq -r '[.[] | select(.version|test("-")|not)][0].version'
curl -fsS https://nodejs.org/dist/index.json | jq -r '[.[] | select(.lts!=false and (.version|test("-")|not))][0] | "\(.version) \(.lts)"'
```

### npm packages and JavaScript/TypeScript frameworks

`npm view` respects the project's `.npmrc` (private registries and scopes):

```sh
npm view PKG dist-tags --json
npm view PKG@latest version engines peerDependencies deprecated --json
npm outdated --json      # inside a project; read-only; exit 1 means "outdated"
```

Public fallback: `https://registry.npmjs.org/PKG/latest`. Check
`engines.node` and peer ranges, and read the framework's official release
notes or upgrade guide for a new major.

### Python

Branch status: `feature` is pre-release, `bugfix` is current stable,
`security` is security-only, `end-of-life` is unsupported.

```sh
curl -fsS https://peps.python.org/api/release-cycle.json | jq -c 'to_entries[] | {branch: .key, status: .value.status, end: .value.end_of_life}'
curl -fsS 'https://www.python.org/api/v2/downloads/release/?is_published=true&pre_release=false&version=3' | jq -r '.[].name' | sed 's/Python //' | sort -V | tail -1
```

### PyPI packages

`pip index versions` respects pip configuration (private indexes):

```sh
PIP_DISABLE_PIP_VERSION_CHECK=1 pip3 index versions PKG
curl -fsS --max-time 60 https://pypi.org/pypi/PKG/json | jq -c '{version: .info.version, requires_python: .info.requires_python, yanked: .info.yanked}'
```

The full JSON can be large and slow; for one version use
`https://pypi.org/pypi/PKG/VERSION/json`. Yanked files are marked per file
under `releases`.

### Rust toolchain and crates.io

Rust has no LTS.

```sh
T=$(mktemp -d); curl -fsS https://static.rust-lang.org/dist/channel-rust-stable.toml -o "$T/c.toml"
awk '/^\[pkg.rust\]/{f=1} f&&/^version/{print; exit}' "$T/c.toml"
```

crates.io sparse index (fast, no auth). Each line is one version with
`vers`, `yanked`, and `rust_version` (the minimum Rust version). The path is
lowercase: 1-char names `1/NAME`, 2-char `2/NAME`, 3-char
`3/FIRST_CHAR/NAME`, otherwise `FIRST2/NEXT2/NAME` (`serde` is
`se/rd/serde`):

```sh
curl -fsS https://index.crates.io/se/rd/serde | jq -c 'select(.yanked|not) | {vers, rust_version}' | tail -3
```

The web API (`https://crates.io/api/v1/crates/NAME`, field
`crate.max_stable_version`) requires a `User-Agent` header and can be slow.

### Java and Maven Central

JDK (Eclipse Adoptium/Temurin). For another distribution (Oracle, Corretto,
Zulu), check that vendor's release page:

```sh
curl -fsS https://api.adoptium.net/v3/info/available_releases | jq -c '{most_recent_feature_release, most_recent_lts, available_lts_releases}'
```

Maven Central: group dots become slashes. `<release>` is only the last
non-snapshot deployed and can be an RC or milestone, so list `<versions>`.
Keep entries starting with a digit (old artifacts have legacy names such as
`r09` that sort wrongly) and drop prerelease qualifiers. A suffix such as
`-jre` or `-android` is a variant, not a prerelease. `search.maven.org`
lagged behind the metadata in testing.

```sh
curl -fsS https://repo1.maven.org/maven2/com/google/guava/guava/maven-metadata.xml \
  | sed -n 's:.*<version>\(.*\)</version>.*:\1:p' | grep -E '^[0-9]' \
  | grep -viE 'alpha|beta|rc|cr|-M[0-9]|snapshot|preview' | sort -V | tail -1
curl -fsS https://services.gradle.org/versions/current | jq -c '{version, buildTime}'
```

### .NET and NuGet

Per channel: `latest-release`, `release-type` (`lts` or `sts`), and
`support-phase` (`active`, `maintenance`, `eol`, `preview`). Mirror:
`https://dotnetcli.blob.core.windows.net/dotnet/release-metadata/releases-index.json`.

```sh
curl -fsS https://builds.dotnet.microsoft.com/dotnet/release-metadata/releases-index.json | jq -c '."releases-index"[] | {"channel-version", "latest-release", "release-type", "support-phase"}'
```

NuGet's flat container lists every version, including prereleases and
unlisted ones (ID lowercase). Drop versions containing `-`, then confirm
`listed` and `deprecation` for the candidate in the registration index.
Avoid `dotnet list package --outdated` for discovery: it runs a restore that
writes `obj/`.

```sh
curl -fsS https://api.nuget.org/v3-flatcontainer/newtonsoft.json/index.json | jq -r '[.versions[] | select(test("-")|not)] | last'
curl -fsS --compressed https://api.nuget.org/v3/registration5-gz-semver2/newtonsoft.json/index.json   # pages list catalogEntry.listed / .deprecation
```

### Dart, Flutter, and pub.dev

```sh
curl -fsS https://storage.googleapis.com/dart-archive/channels/stable/release/latest/VERSION
curl -fsS https://storage.googleapis.com/flutter_infra_release/releases/releases_linux.json | jq -c '.current_release.stable as $h | .releases[] | select(.hash==$h and .channel=="stable") | {version, release_date}'
curl -fsS https://pub.dev/api/packages/PKG | jq -c '{latest: .latest.version, sdk: .latest.pubspec.environment.sdk, retracted: [.versions[] | select(.retracted==true) | .version]}'
curl -fsS https://pub.dev/api/packages/PKG/options    # isDiscontinued, replacedBy
```

### PHP and Packagist

```sh
curl -fsS 'https://www.php.net/releases/?json' | jq -c 'to_entries | map({(.key): .value.version})'
curl -fsS https://www.php.net/releases/branches.php | jq -c '.[] | {branch, latest, state, security_support_end}'
```

Packagist's `p2` file has tagged releases only and is minified (later
entries omit unchanged fields, so read `require` from the chosen entry or
the first one):

```sh
curl -fsS https://repo.packagist.org/p2/VENDOR/PKG.json | jq -r '[.packages["VENDOR/PKG"][] | select(.version_normalized|test("-")|not)][0].version'
curl -fsS https://packagist.org/packages/VENDOR/PKG.json | jq -c '{abandoned: (.package.abandoned // false)}'
```

### GitHub releases

GitHub's "latest" release is the newest non-draft, non-prerelease release
**by creation date**, so a backport can appear as latest. Publishers do not
always flag prereleases: in testing, `nodejs/node` showed
`v27.0.0-alpha...` as "Latest" even with `--exclude-pre-releases`. Always
filter the version string too, and compare semantically. Prefer `gh`
(authenticated); unauthenticated API calls are rate-limited.

```sh
gh release list --repo OWNER/REPO --exclude-pre-releases --limit 20
gh release view --repo OWNER/REPO --json tagName,isPrerelease,publishedAt
git ls-remote --tags https://github.com/OWNER/REPO   # projects without releases
```

### Container images

Tags such as `latest`, `lts`, and `stable` move. Read the image's official
documentation for what each tag means, and pin the selected tag by digest.

```sh
curl -fsS 'https://hub.docker.com/v2/namespaces/library/repositories/IMAGE/tags?page_size=100&name=FILTER' | jq -c '.results[] | {name, digest, last_updated}'
TOK=$(curl -fsS 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/IMAGE:pull' | jq -r .token)
curl -fsS -H "Authorization: Bearer $TOK" https://registry-1.docker.io/v2/library/IMAGE/tags/list
TOK=$(curl -fsS 'https://ghcr.io/token?scope=repository:OWNER/IMAGE:pull' | jq -r .token)
curl -fsS -H "Authorization: Bearer $TOK" https://ghcr.io/v2/OWNER/IMAGE/tags/list
```

### Anything else

Use the official release API or registry API first, then the official
release notes or downloads page, then the official repository tags.
Third-party trackers (endoflife.date, libraries.io) can corroborate support
dates but are not authoritative.

## Before choosing

1. Find the project's current version and constraints (manifest, lockfile,
   toolchain files, CI images).
2. Query the latest stable, the LTS line if one exists, and the candidate's
   compatibility fields.
3. For a new major version, read the official release notes or migration
   guide and list the breaking changes that affect this project.
4. Select a version and pin it exactly (lockfile, exact tag, or digest).
   Choosing the latest does not mean using a floating reference.
5. A change to a language or toolchain version can trigger an automatic
   toolchain download (Go `GOTOOLCHAIN=auto`, rustup `rust-toolchain.toml`,
   `.nvmrc` with auto-switching, `.python-version` with uv or pyenv). Check
   what is installed and get approval before triggering an install that
   is not already authorized.

## Evidence to report

For each selected technology or dependency:

```
- name:
  current: <version or "none">
  latest stable: <version> (<release date>)  source: <URL or command>
  latest LTS: <version or "n/a">
  selected: <version>
  compatibility: <runtime, platform, peer and major-version notes>
  deviation: <why not the latest stable, or "none">
```

If any value could not be verified live, write "unverified" and the reason.
Never report a verification that did not succeed.
