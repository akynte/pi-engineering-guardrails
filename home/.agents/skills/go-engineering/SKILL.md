---
name: go-engineering
description: Professional Go development checklist for this machine — gopls/gofmt/go vet/race tests/golangci-lint/staticcheck/govulncheck/benchmarks/pprof, go.work multi-module repos, and idiomatic patterns for context, errors, concurrency, Kafka and DB transactions.
---

# Go engineering

Tools on PATH: `go` 1.27, `gopls` 0.24 (also used by Serena), `golangci-lint` v2, `staticcheck`, `govulncheck`, `dlv`, `callgraph`, `goda`.

## Before finishing a Go change (only checks the task permits; report the rest as not run)
```
gofmt -l . && go vet ./... && go test -race -count=1 ./...
golangci-lint run ./...        # if .golangci.yml exists, otherwise staticcheck ./...
```
`-race` needs cgo + gcc (build-essential is installed, CGO_ENABLED=1). If a machine lacks gcc, `go-race <module-dir> [args]` runs the same tests in the golang Docker image.
Run inside each affected module (multi-module repos use `go.work`; `go test ./...` at the workspace root does not recurse into modules — iterate over `go work edit -json | jq -r '.Use[].DiskPath'`).

## Tests by risk
- Parsers, decoders, money and protocol code: a fuzz target with seed inputs and a property to hold
  (round trip, invariant), one target per run: `go test -run '^$' -fuzz '^FuzzX$' -fuzztime 30s ./pkg`.
  Keep failing inputs in `testdata/fuzz/` as regression cases.
- Concurrency: `-race` sees only code that runs, so drive the concurrent paths (`t.Parallel`, many
  goroutines, `-count`). Test cancellation, timeouts and goroutine exit.
- Golden files in `testdata/` for large stable output, updated behind a `-update` flag. Read the diff;
  never update them just to make a test pass.

## Performance
Measure before and after, same machine, `-count=10 -benchmem`; compare with `benchstat` if installed.
Watch `allocs/op` as well as time. Profile before optimizing.
(Test guidance partly adapted from ECC `skills/golang-testing`, MIT, © 2026 Affaan Mustafa.)

## Benchmarks / profiling
`go test -run '^$' -bench . -benchmem ./pkg/...`; `go test -cpuprofile cpu.out -bench X` then `go tool pprof -top cpu.out`.

## Idioms to apply
- `context.Context` first param; propagate and honor cancellation; never store in structs.
- Wrap errors with `%w`; sentinel errors for expected conditions; check with `errors.Is/As`.
- Goroutines: every goroutine has an owner and an exit path; use `errgroup`/`sync.WaitGroup`; guard shared state with mutexes or channels; run `-race`.
- Resource lifecycle: `defer Close()` right after acquisition; `http.Server` with timeouts; graceful shutdown on SIGTERM.
- DB transactions: `BeginTx(ctx)`, `defer tx.Rollback()`, commit last; keep transactions short; idempotent handlers for Kafka at-least-once delivery.
- Kafka: consumer groups per service; commit offsets after successful processing; decode into versioned event structs; dead-letter on poison messages.
- API contracts: keep JSON field names stable; additive changes only without a version bump.
- Prefer small interfaces defined at the consumer; accept interfaces, return structs.
Use concurrency only when it buys measurable throughput or latency; otherwise keep it sequential.
