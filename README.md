# web-cc-toolkit

[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

**Version:** 0.2.0

FlowMCP add-on for the **Common Crawl web graph** at domain level: who links to
whom on the web, for about 146 million domains and 1.7 billion links, with
harmonic centrality and PageRank per domain. The graph is built once into a
single local DuckDB file and queried offline, without a server and without rate
limits. There is no online path: Common Crawl publishes the graph as files only.

## Runtime category

**Local file** (like the local backend of `geo-osm-toolkit`). The toolkit never
imports the DuckDB driver; the caller opens the file and passes the connection
in. In FlowMCP the schema declares `requiredLibraries: [ '@duckdb/node-api',
'web-cc-toolkit' ]` and the CLI injects both.

## Install

```bash
npm install github:FlowMCP/web-cc-toolkit
```

`@duckdb/node-api` is an optional peer dependency: only the caller that opens a
database needs it. The toolkit itself has no dependencies.

## Data layout

| Place | Content |
|-------|---------|
| raw folder (an external drive) | `<release>-domain-vertices.txt.gz`, `-edges.txt.gz`, `-ranks.txt.gz`, `.stats` |
| work folder (same drive) | build and stage databases, DuckDB spill files |
| `~/.flowmcp/data/cc/cc-domain.duckdb` | the finished database the tools read |

Tables of the finished database:

| Table | Rows | Order | Use |
|-------|------|-------|-----|
| `domains` | one per domain: `id, rev, hosts, hc_pos, hc_val, pr_pos, pr_val, out_degree, in_degree` | id (= reversed name) | lookups by name or ending |
| `links` | `from_id, to_id` | from_id | outgoing links |
| `links_in` | `to_id, from_id` | to_id | incoming links (backlinks) |
| `meta` | `key, value` | — | release, dataDate, buildDate, counts, source, terms |

Domain names are stored **reversed** (`com.example`), as Common Crawl ships them:
all domains of one ending sit next to each other. The stored macros
`domain_name( rev )` and `domain_rev( name )` convert in SQL. Because every table
is stored in the order it is searched by, DuckDB skips all blocks outside the
requested range (zonemaps), so no extra index is needed.

## Download

```bash
CC_RELEASE=cc-main-2026-sep-oct-nov \
CC_RAW_DIR=/Volumes/<drive>/data/cc/cc-main-2026-sep-oct-nov/domain \
CC_RATE=4M \
taskpolicy -c background nice -n 19 bash scripts/download-release.sh
```

Complete files are skipped, partial ones resumed; every size is checked against
the server. About 11 GB for a release (edges 7.1 GB, ranks 2.7 GB, vertices 1.1 GB).

## Build

```bash
CC_DUCK_MODULE=/path/node_modules/@duckdb/node-api/lib/index.js \
CC_RELEASE=cc-main-2026-sep-oct-nov CC_DATA_DATE=2026-11-25 \
CC_RAW_DIR=/Volumes/<drive>/data/cc/cc-main-2026-sep-oct-nov/domain \
CC_WORK_DIR=/Volumes/<drive>/data/cc/build \
CC_TEMP=/Volumes/<drive>/data/cc/scratch \
CC_MEMORY_LIMIT=3GB CC_THREADS=2 CC_DOMAIN_CHUNKS=32 CC_LINK_CHUNKS=32 \
CC_DB=$HOME/.flowmcp/data/cc/cc-domain.duckdb \
taskpolicy -c background nice -n 19 node scripts/build-graph.mjs
```

Steps: stage vertices and ranks into a stage database → load all links → sort
the backlinks per id range → join domains, ranks and link counts per id range →
check that counts and degree sums add up → write `meta` → copy into place (an
existing file is kept as `.previous-<NNN>-<UTC time>`; nothing is deleted or
overwritten, see `scripts/place-build.mjs`). Every step is logged and recorded; after
a stop, the same command continues where it stopped. Memory stays within
`CC_MEMORY_LIMIT` because every large join and sort runs per id range.

## Query

Every method takes an open connection (dependency injection):

```js
import { CcGraphQuery } from 'web-cc-toolkit'

await CcGraphQuery.domainInfo( { connection, domain: 'https://www.example.com/page' } )
await CcGraphQuery.backlinks( { connection, domain: 'example.com', tld: 'de', sortBy: 'harmonic', limit: 50, offset: 0 } )
await CcGraphQuery.outlinks( { connection, domain: 'example.com', sortBy: 'name', limit: 50, offset: 0 } )
await CcGraphQuery.sharedBacklinks( { connection, domains: [ 'a.com', 'b.com' ], excludeDomain: 'me.com', minShared: 2, limit: 50, offset: 0 } )
await CcGraphQuery.similarDomains( { connection, domain: 'example.com', minShared: 2, maxSourceOutDegree: 300, maxCandidateLinkingDomains: 1000000, maxSources: 2000, limit: 50 } )
await CcGraphQuery.topDomains( { connection, tld: 'de', sortBy: 'pagerank', limit: 50, offset: 0 } )
await CcGraphQuery.searchDomains( { connection, contains: 'getraenke', tld: 'de', sortBy: 'harmonic', limit: 50, offset: 0 } )
```

| Method | Answers |
|--------|---------|
| `resolve` / `domainInfo` | one domain: hosts, ranks, number of linking and linked domains; a URL or host is reduced to the longest name in the graph |
| `backlinks` / `outlinks` | linking / linked domains with ranks, sortable, filterable by ending, paged, with the total |
| `sharedBacklinks` | domains linking to several given domains; `excludeDomain` gives the link gap |
| `similarDomains` | co-citation: domains linked from the same sources, scored `shared / linking^0.2` (see below) |
| `topDomains` | highest ranked domains overall or per ending |
| `searchDomains` | domains whose name contains a word |
| `meta` | release, data date, counts |

A domain that is not in the graph is never guessed: the answer is
`{ found: false, tried: [...] }`.

### Similar domains: how the score was chosen

`similarDomains` counts the sources that link to both the given domain and a
candidate (`shared`). Two filters remove what says nothing about similarity:
sources with more than `maxSourceOutDegree` outgoing links (directories, link
farms) and candidates with more than `maxCandidateLinkingDomains` linking domains
(social networks, search engines). The score is `shared / linking^0.2`.

The exponent was measured against a hand-made list of 22 competitors of German
beverage and grocery delivery services, for flaschenpost.de, durstexpress.de and
picnic.app. Dividing by the square root of the linking domains (cosine) put small
sites of local link networks on top and found none of the competitors in the
first 50; `shared / linking^0.2` with sources up to 300 outgoing links found 8
of them for flaschenpost.de (rewe.de, picnic.app, edeka.de, amazon.de,
bringmeister.de, …) and the Dutch grocery delivery services for picnic.app. A
small domain with few sources (`sourcesUsed` under about 30) does better with
`maxSourceOutDegree: 1000`.

## Health

```js
import { CcHealth } from 'web-cc-toolkit'

const report = await CcHealth.check( { DuckDBInstance, file, staleAfterDays: 120, nowMs: Date.now() } )
// { status: 'green' | 'red', situation, warnings: [ 'stale' ]?, file, release, dataDate, dataAgeDays, domains, links }
```

It never throws for the state of the file and names the file, never the full
path. Common Crawl publishes a new graph about every three months; refreshing
means downloading the new release and building again.

## Scope

Domain level only (pay-level domains such as `example.com`, `example.co.uk`).
The host-level graph (subdomains) and page-level links are not part of this
add-on. Links are counted once per domain pair; there are no anchor texts, no
link dates and no nofollow flags in the graph.

## Data policy & attribution

Web graph data © Common Crawl Foundation, used under the
[Common Crawl Terms of Use](https://commoncrawl.org/terms-of-use). Source:
`https://data.commoncrawl.org/projects/hyperlinkgraph/<release>/domain/`.

## Error codes

See [docs/error-codes.md](./docs/error-codes.md): `CC-DOMAIN-*`, `CC-QUERY-*`,
`CC-BUILD-*`, `CC-SCRIPT-*`, `CC-DOWNLOAD-*`.

## Tests

```bash
npm test                   # unit tests, node --test, no dependencies
npm run test:coverage:src  # with coverage (>= 80 % enforced)
CC_DUCK_MODULE=/path/node_modules/@duckdb/node-api/lib/index.js npm run test:graph   # real DuckDB, tiny graph
```

## License

MIT
