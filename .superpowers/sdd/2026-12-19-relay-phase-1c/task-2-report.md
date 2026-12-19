# Task 2 report
What: fake search/image/video adapters (adapters/tool/fake), NewToolRegistry in builtin, ToolPrice catalog ("tools" section in catalog.json, as_of 2025-09, model knowledge not fetched), FakeSpec.PollScript (+ regenerated spec/config.schema.json).
Tests: fake_test.go, catalog ToolPrice tests, builtin registry test; gofmt, vet, golangci-lint (0 issues), go test -race, e2e all pass.
Deviations: "tools" catalog key is parsed separately from provider-type keys; "*" entry is the model fallback (fake, search types). Real prices are from model knowledge, not fetched; verify. VideoAdapter also exposes Polls(); fake adapters expose Calls().
Concerns: none.
