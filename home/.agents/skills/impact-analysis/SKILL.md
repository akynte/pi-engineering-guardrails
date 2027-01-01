---
name: impact-analysis
description: Mandatory change-impact analysis before modifying Go interfaces, functions with many callers, HTTP/gRPC APIs, Kafka topics/event schemas (JSON/Avro/Protobuf), DB migrations, shared libraries, Kubernetes/Terraform/CI config. Produces a confirmed-vs-uncertain dependency list across repos.
---

# Impact analysis

Goal: before changing X, know what else breaks. Output a short table: *entity → dependents → evidence → confidence*.
Static tools do not see runtime wiring; label anything inferred from strings/config as **uncertain**.

## Go symbol (function, method, interface, struct field)
1. `find_symbol` (Serena) to locate it; `find_referencing_symbols` for callers across the workspace (go.work modules included when gopls sees them).
2. Interfaces: `find_implementations`; also `rg -n "\b<Method>\(" --type go` for implementations gopls may miss (generated code, other repos).
3. Exact call hierarchy when needed: `gopls call_hierarchy <file>:<line>:<col>` (1-indexed); package deps: `goda graph ./...`.
4. Other repositories: `rg -n "<pkg>\.<Symbol>\b" /path/to/sibling-repos --type go`. If a repo is not on disk, say so.
5. Tests: `rg -ln "<Symbol>" --type go -g '*_test.go'`.

## Kafka topic / event schema
1. Find the topic constant and the event struct: `rg -n "<TopicConst>|\"<topic.name>\"" --type go`.
2. Producers: references to the constant/literal passed to `Publish`/`Produce`/`WriteMessages`; consumers: `Subscribe`/`Consume`/`ReadMessage` with the same topic; handler functions that `json.Unmarshal`/avro-decode into the event struct.
3. Schema artifacts: `rg -l "<EventName>" -g '*.avsc' -g '*.proto' -g '*.json'`; schema registry compatibility mode if configured (BACKWARD = consumers must read old+new; adding optional fields is safe, renaming/removing is not).
4. Shared libraries: if the struct lives in a shared module (e.g. `events`), every module that `require`s it is a candidate — list `go.mod` requirers with `rg -l "github.com/org/events" -g go.mod`.
5. Deployment: consumer group names, topic config (partitions/retention) in Terraform/Helm/k8s; CI jobs that run the affected services' tests.
6. Compatibility plan: additive change + versioned topic/struct vs. breaking change needing coordinated deploy order (consumers first for additive, producers last).

## HTTP / gRPC API
1. Route or RPC definition → handler → service method (Serena `find_referencing_symbols`).
2. Clients: `rg -n "<path-segment>|<rpcName>" web/ --type ts --type tsx`, other Go services' clients, OpenAPI/proto files, Postman/contract tests.
3. Frontend: find the client function (e.g. `src/lib/*Client.ts`) then its callers (`find_referencing_symbols` via typescript-language-server), then the pages/components.

## Database migration
1. Table/column → `rg -n "<table>|<column>"` in Go (sqlc/gorm/raw SQL), in other services sharing the DB, in fixtures/tests, in analytics/dbt if present.
2. Backward compatibility: expand/contract pattern; check rollback.

## Infra / CI
- K8s/Helm: `rg -n "<service-name>" deploy/ charts/ infra/`; env vars/secrets referenced by code (`os.Getenv("X")`) vs. provided in manifests.
- Terraform: `tofu plan` (read-only) via `/skill:infra-validate`.
- GitHub Actions: jobs whose `working-directory`/paths match the changed modules.

## Report format
```
| Entity | Dependent | Kind | Evidence | Confidence |
| events.UserLoggedIn | audit-service onLoggedIn | consumer | find_referencing_symbols + Subscribe(TopicUserLoggedIn) | confirmed |
| ... | ... | ... | string-built topic name in config | uncertain |
```
Then: direct impact, indirect impact, coordinated change plan, verification plan (contract/integration tests to run).
