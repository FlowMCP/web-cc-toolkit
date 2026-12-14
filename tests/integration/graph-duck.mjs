// Integration test against the real DuckDB driver: builds a tiny graph from
// gzip fixtures in <repo>/.test-home/, runs the build twice (the second run
// must skip every step) and checks every query method plus the health check.
//
//   CC_DUCK_MODULE=/path/node_modules/@duckdb/node-api/lib/index.js node tests/integration/graph-duck.mjs
//
// Exit codes: 0 all checks pass, 1 a check failed or the driver is missing.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { strict as assert } from 'node:assert'
import { CcGraphConverter, CcGraphQuery, CcHealth } from '../../src/index.mjs'
import { graphFixture } from '../helpers/graph-fixture.mjs'


const modulePath = process.env[ 'CC_DUCK_MODULE' ]
if( modulePath === undefined || modulePath.length === 0 ) {
    console.error( 'CC_DUCK_MODULE is required (path to @duckdb/node-api lib/index.js)' )
    process.exit( 1 )
}

const { DuckDBInstance } = await import( modulePath )
const home = join( import.meta.dirname, '..', '..', '.test-home', 'graph' )
rmSync( home, { recursive: true, force: true } )
mkdirSync( home, { recursive: true } )

const release = graphFixture.release
const files = {
    vertices: join( home, `${release}-domain-vertices.txt.gz` ),
    edges: join( home, `${release}-domain-edges.txt.gz` ),
    ranks: join( home, `${release}-domain-ranks.txt.gz` )
}
writeFileSync( files.vertices, gzipSync( graphFixture.verticesText ) )
writeFileSync( files.edges, gzipSync( graphFixture.edgesText ) )
writeFileSync( files.ranks, gzipSync( graphFixture.ranksText ) )

const dbFile = join( home, 'cc-domain.duckdb' )
const checks = []
const check = async ( { name, run } ) => {
    const outcome = await run()
        .then( () => ( { ok: true } ) )
        .catch( ( error ) => ( { ok: false, error } ) )
    checks.push( { name, ok: outcome.ok } )
    console.log( `${outcome.ok ? 'PASS' : 'FAIL'} ${name}${outcome.ok ? '' : ` — ${outcome.error.message}`}` )
}

const buildOnce = async () => {
    const instance = await DuckDBInstance.create( dbFile )
    const connection = await instance.connect()
    await connection.run( "SET memory_limit = '512MB'; SET threads = 1; SET preserve_insertion_order = true" )
    await connection.run( `ATTACH '${join( home, 'stage.duckdb' )}' AS stage` )
    const steps = []
    const { summary } = await CcGraphConverter.build( {
        connection, stageCatalog: 'stage', files, release, dataDate: graphFixture.dataDate,
        domainChunks: 3, linkChunks: 3, onStep: ( step ) => steps.push( step )
    } )
    await connection.run( 'DETACH stage' )
    connection.closeSync()
    instance.closeSync()

    return { summary, steps }
}

await check( { name: 'build adds up and records every step', run: async () => {
    const { summary, steps } = await buildOnce()
    assert.equal( summary.domains, 8 )
    assert.equal( summary.links, 17 )
    assert.equal( summary.ranked, 8 )
    assert.ok( steps.every( ( step ) => step.skipped === false ) )
    assert.equal( steps.length, 1 + 1 + 1 + 3 + 3 + 1 )
} } )

await check( { name: 'second build skips every step', run: async () => {
    const { steps } = await buildOnce()
    assert.ok( steps.length > 0 && steps.every( ( step ) => step.skipped === true ) )
} } )

const instance = await DuckDBInstance.create( dbFile, { access_mode: 'READ_ONLY' } )
const connection = await instance.connect()
const names = ( { results } ) => results.map( ( result ) => result.domain )

await check( { name: 'resolve a URL to its registered domain', run: async () => {
    const hit = await CcGraphQuery.resolve( { connection, domain: 'https://www.durst.de/shop?x=1' } )
    assert.equal( hit.found, true )
    assert.equal( hit.domain, 'durst.de' )
    assert.equal( hit.host, 'www.durst.de' )
    assert.equal( hit.record.linkingDomains, 4 )
    assert.equal( hit.record.linkedDomains, 0 )
    assert.equal( hit.record.harmonicRank, 3 )
    assert.equal( hit.record.pagerankRank, 2 )
} } )

await check( { name: 'unknown domain is not found, not guessed', run: async () => {
    const miss = await CcGraphQuery.domainInfo( { connection, domain: 'nowhere.example' } )
    assert.equal( miss.found, false )
    assert.deepEqual( miss.tried, [ 'nowhere.example' ] )
} } )

await check( { name: 'backlinks sorted by harmonic rank', run: async () => {
    const result = await CcGraphQuery.backlinks( { connection, domain: 'durst.de', sortBy: 'harmonic', limit: 10, offset: 0 } )
    assert.deepEqual( names( result ), [ 'wiki.org', 'alpha.com', 'beta.com', 'getraenke.de' ] )
    assert.equal( result.total, 4 )
} } )

await check( { name: 'backlinks filtered by ending', run: async () => {
    const result = await CcGraphQuery.backlinks( { connection, domain: 'durst.de', tld: '.com', sortBy: 'harmonic', limit: 10, offset: 0 } )
    assert.deepEqual( names( result ), [ 'alpha.com', 'beta.com' ] )
    assert.equal( result.total, 2 )
} } )

await check( { name: 'outlinks in name order with paging', run: async () => {
    const result = await CcGraphQuery.outlinks( { connection, domain: 'wiki.org', sortBy: 'name', limit: 3, offset: 1 } )
    assert.deepEqual( names( result ), [ 'beta.com', 'gamma.com', 'durst.de' ] )
    assert.equal( result.total, 7 )
} } )

await check( { name: 'shared backlinks with link gap', run: async () => {
    const all = await CcGraphQuery.sharedBacklinks( { connection, domains: [ 'durst.de', 'flasche.de' ], minShared: 2, limit: 10, offset: 0 } )
    assert.deepEqual( names( all ), [ 'wiki.org', 'alpha.com', 'beta.com', 'getraenke.de' ] )
    assert.deepEqual( all.results[ 0 ].linksTo, [ 'durst.de', 'flasche.de' ] )
    const gap = await CcGraphQuery.sharedBacklinks( { connection, domains: [ 'durst.de', 'flasche.de' ], excludeDomain: 'shop.co.uk', minShared: 2, limit: 10, offset: 0 } )
    assert.deepEqual( names( gap ), [ 'alpha.com', 'beta.com', 'getraenke.de' ] )
    assert.equal( gap.excluded, 'shop.co.uk' )
} } )

await check( { name: 'similar domains by co-citation', run: async () => {
    const result = await CcGraphQuery.similarDomains( { connection, domain: 'durst.de', minShared: 2, maxSourceOutDegree: 5, maxCandidateLinkingDomains: 1000, maxSources: 100, limit: 10 } )
    assert.equal( result.sourcesUsed, 3 )
    assert.deepEqual( names( result ), [ 'flasche.de' ] )
    assert.equal( result.results[ 0 ].shared, 3 )
    assert.equal( result.results[ 0 ].score, 2.174339 )
} } )

await check( { name: 'top domains of an ending and overall', run: async () => {
    const de = await CcGraphQuery.topDomains( { connection, tld: 'de', sortBy: 'harmonic', limit: 10, offset: 0 } )
    assert.deepEqual( names( de ), [ 'flasche.de', 'durst.de', 'getraenke.de' ] )
    const top = await CcGraphQuery.topDomains( { connection, sortBy: 'pagerank', limit: 3, offset: 0 } )
    assert.deepEqual( names( top ), [ 'flasche.de', 'durst.de', 'wiki.org' ] )
} } )

await check( { name: 'search domains by a word', run: async () => {
    const result = await CcGraphQuery.searchDomains( { connection, contains: 'RA', sortBy: 'harmonic', limit: 10, offset: 0 } )
    assert.deepEqual( names( result ), [ 'getraenke.de' ] )
    assert.equal( result.total, 1 )
} } )

await check( { name: 'meta and stored macros', run: async () => {
    const { meta } = await CcGraphQuery.meta( { connection } )
    assert.equal( meta.release, release )
    assert.equal( meta.domains, '8' )
    assert.equal( meta.links, '17' )
    const reader = await connection.runAndReadAll( "SELECT domain_name( 'uk.co.shop' ) AS a, domain_rev( 'Shop.Co.UK' ) AS b" )
    assert.deepEqual( reader.getRowObjectsJson()[ 0 ], { a: 'shop.co.uk', b: 'uk.co.shop' } )
} } )

connection.closeSync()
instance.closeSync()

await check( { name: 'health green with data age, red when missing', run: async () => {
    const nowMs = Date.parse( '2026-12-31' )
    const green = await CcHealth.check( { DuckDBInstance, file: dbFile, staleAfterDays: 120, nowMs } )
    assert.equal( green.status, 'green' )
    assert.equal( green.file, 'cc-domain.duckdb' )
    assert.equal( green.domains, 8 )
    assert.deepEqual( green.warnings, [] )
    const stale = await CcHealth.check( { DuckDBInstance, file: dbFile, staleAfterDays: 10, nowMs } )
    assert.deepEqual( stale.warnings, [ 'stale' ] )
    const missing = await CcHealth.check( { DuckDBInstance, file: join( home, 'absent.duckdb' ), staleAfterDays: 10, nowMs } )
    assert.equal( missing.situation, 'fileMissing' )
    const noDir = await CcHealth.check( { DuckDBInstance, file: join( home, 'no-dir', 'x.duckdb' ), staleAfterDays: 10, nowMs } )
    assert.equal( noDir.situation, 'directoryMissing' )
} } )

const failed = checks.filter( ( item ) => item.ok === false )
console.log( `${checks.length - failed.length}/${checks.length} checks passed` )
process.exitCode = failed.length === 0 ? 0 : 1
