---
name: infra-validate
description: Safe, read-only/dry-run validation for Docker, Kubernetes, Helm, Terraform/OpenTofu, GitHub Actions and cloud CLIs. Never applies changes; lists what needs explicit user authorization.
---

# Infrastructure validation (read-only by default)

Installed: `docker`, `kubectl`, `helm`, `tofu` (OpenTofu, Terraform-compatible), `tflint`, `kubeconform`.
Not installed: `aws`, `az`, `gcloud` — if a task needs them, say so and ask before installing or authenticating.

## Dry-run commands
- Docker: `docker build --check .` (Dockerfile lint), `docker compose config` (validate/merge).
- Kubernetes: `kubeconform -strict -summary <manifests>`; `kubectl apply --dry-run=client -f <file>`; `--dry-run=server` and `kubectl diff -f` only when a cluster context is intentionally selected (`kubectl config current-context` first; never assume).
- Helm: `helm lint <chart>`, `helm template <release> <chart> -f values.yaml | kubeconform -strict`.
- Terraform/OpenTofu: `tofu fmt -check -recursive`, `tofu init -backend=false`, `tofu validate`, `tflint`; `tofu plan` only with the user's confirmation that the backend/credentials are safe to read. Never `apply`/`destroy` without explicit authorization in the current conversation.
- GitHub Actions: check YAML with `python3 -c "import yaml,sys;yaml.safe_load(open(sys.argv[1]))" .github/workflows/x.yml`; review `working-directory`, matrix and secrets usage; `gh workflow list` only when a remote is configured.

## Secrets
Never print secret values. Redact tokens in tool output before quoting it. Do not write credentials into `.pi/ledger`, Serena memories, or AGENTS.md.

## Impact
Map changed infra to services: env vars/secret keys referenced by code must exist in manifests; image tags must match CI build outputs; topic/partition changes must be compatible with running consumers.
