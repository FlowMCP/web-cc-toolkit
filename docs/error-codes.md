# Error Codes

Every error thrown by the toolkit starts with its code. Health problems are never
thrown: `CcHealth.check` returns a red report with a `situation` instead.

## Domain input — `CC-DOMAIN-*` (`DomainName`)

| Code | Meaning |
|------|---------|
| CC-DOMAIN-001 | domain is not a non-empty string |
| CC-DOMAIN-002 | input longer than 2048 characters |
| CC-DOMAIN-003 | input holds no domain name (single label or an IP address) |
| CC-DOMAIN-004 | input is not a domain, host or URL |
| CC-DOMAIN-005 | tld is not a domain ending such as `de`, `com`, `xn--p1ai` |
| CC-DOMAIN-006 | search word is not 2..63 letters, digits or hyphens |

## Queries — `CC-QUERY-*` (`CcGraphQuery`)

| Code | Meaning |
|------|---------|
| CC-QUERY-001 | connection is not an open DuckDB connection |
| CC-QUERY-002 | sortBy is not `harmonic`, `pagerank` or `name` |
| CC-QUERY-003 | limit outside 1..1000 or offset outside 0..1000000 |
| CC-QUERY-004 | sharedBacklinks needs a list of 2..10 domains |
| CC-QUERY-005 | minShared out of range |
| CC-QUERY-006 | maxSourceOutDegree is not an integer >= 1 |
| CC-QUERY-007 | maxSources outside 1..10000 |
| CC-QUERY-008 | maxCandidateLinkingDomains is not an integer >= 1 |

A domain that is not in the graph is not an error: the methods return
`{ found: false, tried: [...] }` (and `missing: [...]` for lists).

## Build — `CC-BUILD-*` (`CcGraphConverter`)

| Code | Meaning |
|------|---------|
| CC-BUILD-001 | connection is not an open DuckDB connection |
| CC-BUILD-002 | stageCatalog is not the alias of an attached database |
| CC-BUILD-003 | files must name the vertices, edges and ranks paths |
| CC-BUILD-004 | release or dataDate has the wrong form |
| CC-BUILD-005 | domainChunks / linkChunks outside 1..1024 |
| CC-BUILD-006 | id range empty or invalid |
| CC-BUILD-007 | ranks file has an unexpected header (format changed) |
| CC-BUILD-008 | an unfinished build of another release or chunking exists |
| CC-BUILD-009 | vertices file produced no rows |
| CC-BUILD-010 | built tables do not add up (counts and degree sums are compared) |
| CC-BUILD-011 | onStep is not a function |

## Build script — `CC-SCRIPT-*` (`scripts/build-graph.mjs`)

| Code | Meaning |
|------|---------|
| CC-SCRIPT-001 | required environment variable missing |
| CC-SCRIPT-002 | raw files missing (download first) |
| CC-SCRIPT-004 | not enough free space next to the target file |
| CC-SCRIPT-005 | a stopped copy (`<target>.building`) is in the way |

## Download script — `CC-DOWNLOAD-*` (`scripts/download-release.sh`)

| Code | Meaning |
|------|---------|
| CC-DOWNLOAD-001 | required environment variable missing |
| CC-DOWNLOAD-002 | server sent no content-length |
| CC-DOWNLOAD-003 | downloaded size differs from the server size |

## Health — `CcHealth` situations

| situation | Meaning |
|-----------|---------|
| `directoryMissing` | the folder of the file does not exist (resources link missing, drive not mounted) |
| `fileMissing` | the file does not exist |
| `unreadable` | DuckDB cannot open the file |
| `incomplete` | `meta` or `domains` missing, or meta lacks a key |
| warning `stale` | the release is older than `staleAfterDays` |
