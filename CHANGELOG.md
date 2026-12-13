# Changelog

All notable changes to this project are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-13

Initial release.

### Added
- `CcGraphConverter` — builds `cc-domain.duckdb` from the three domain-level
  files of a Common Crawl web graph release (vertices, edges, ranks): tables
  `domains` (with harmonic centrality, PageRank and link counts), `links`
  (sorted by source), `links_in` (sorted by target) and `meta`, plus the macros
  `domain_name( rev )` and `domain_rev( name )`. Memory-bounded per id range,
  resumable step by step, checked by counts and degree sums.
- `CcGraphQuery` — `resolve` / `domainInfo`, `backlinks`, `outlinks`,
  `sharedBacklinks` (link gap with `excludeDomain`), `similarDomains`
  (co-citation), `topDomains`, `searchDomains`, `meta`.
- `CcHealth` — preflight of the local file that never throws for its state.
- `DomainName` — URL / host / domain input to Common Crawl's reversed names.
- `scripts/download-release.sh` (size-checked, resumable, rate-limited) and
  `scripts/build-graph.mjs` (environment-driven, copies the finished file into
  place and keeps the old one as `.previous`).
- Unit tests with `node --test` (no dependencies) and an integration test
  against the real DuckDB driver.
