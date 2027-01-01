# Installation

Pi 1.12.0 and Node.js 22.19 or newer are the initial compatibility target. The local source installation used during extraction is not a clean installation test.

After the repository is published, install from Git with:

```sh
pi install https://github.com/akynte/pi-engineering-guardrails
```

Pi's package installer supports removal by package identity. Once published, remove with:

```sh
pi remove git:github.com/akynte/pi-engineering-guardrails
```

Review package source before installing it: Pi extensions run with the user's permissions. Installing does not configure external tools, enable a model provider, or add a shell service. Do not install until the release's compatibility and integration notes match your environment.
