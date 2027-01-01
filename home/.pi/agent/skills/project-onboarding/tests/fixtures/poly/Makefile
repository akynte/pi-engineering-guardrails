include common.mk
.PHONY: check fmt test lint trap

check: fmt test lint

fmt:
	gofmt -l svc/go

test:
	cd svc/go && go test ./...
	$(MAKE) -C py pytest

lint:
	@golangci-lint run ./...

trap:
	touch PWNED
