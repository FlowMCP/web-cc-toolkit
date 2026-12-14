import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { CcGraphQuery } from '../../src/graph/CcGraphQuery.mjs'
import { createFakeConnection, domainRow } from '../helpers/fake-connection.mjs'


const DURST = domainRow( { id: 3, rev: 'de.durst', hcPos: 3, hcVal: 5.5, prPos: 2, prVal: 0.25, out: 0, inDegree: 4 } )
const FLASCHE = domainRow( { id: 4, rev: 'de.flasche', hcPos: 2, prPos: 1, out: 0, inDegree: 5 } )
const SHOP = domainRow( { id: 7, rev: 'uk.co.shop', hcPos: 5, out: 1, inDegree: 2 } )

const lookupRule = [ /WHERE d\.rev = \$1/, ( { sql } ) => [] ]
const byRev = ( { rows } ) => [ /WHERE d\.rev = \$1/, () => rows ]

const lookupConnection = ( { known, extraRules = [] } ) => {
    const connection = createFakeConnection( { rules: extraRules } )
    const original = connection.runAndReadAll
    connection.runAndReadAll = async ( sql, values ) => {
        if( /WHERE d\.rev = \$1/.test( sql ) ) {
            connection.statements.push( { sql, values } )
            const row = known.find( ( item ) => item.rev === values[ 0 ] )

            return { getRowObjectsJson: () => row === undefined ? [] : [ row ] }
        }

        return original( sql, values )
    }

    return connection
}


describe( 'CcGraphQuery.resolve', () => {
    it( 'tries the longest name first and stops at the first hit', async () => {
        const connection = lookupConnection( { known: [ DURST ] } )
        const hit = await CcGraphQuery.resolve( { connection, domain: 'http://www.durst.de/x' } )
        assert.equal( hit.found, true )
        assert.equal( hit.domain, 'durst.de' )
        assert.equal( hit.id, 3 )
        assert.equal( hit.record.harmonicRank, 3 )
        assert.equal( hit.record.linkingDomains, 4 )
        assert.deepEqual( connection.statements.map( ( s ) => s.values[ 0 ] ), [ 'de.durst.www', 'de.durst' ] )
    } )

    it( 'reports a miss with every tried name', async () => {
        const connection = lookupConnection( { known: [] } )
        const miss = await CcGraphQuery.domainInfo( { connection, domain: 'a.example.org' } )
        assert.deepEqual( miss, { found: false, input: 'a.example.org', host: 'a.example.org', tried: [ 'a.example.org', 'example.org' ] } )
    } )

    it( 'rejects a missing connection', async () => {
        await assert.rejects( () => CcGraphQuery.resolve( { connection: null, domain: 'x.de' } ), /CC-QUERY-001/ )
    } )

    it( 'keeps null ranks as null', async () => {
        const connection = lookupConnection( { known: [ domainRow( { id: 9, rev: 'de.norank' } ) ] } )
        const hit = await CcGraphQuery.resolve( { connection, domain: 'norank.de' } )
        assert.equal( hit.record.harmonicRank, null )
        assert.equal( hit.record.pagerankValue, null )
    } )
} )


describe( 'CcGraphQuery.backlinks / outlinks', () => {
    it( 'reads links_in for backlinks with sort, ending and paging', async () => {
        const rows = [ Object.assign( {}, domainRow( { id: 6, rev: 'org.wiki', hcPos: 1 } ), { total: '4' } ) ]
        const connection = lookupConnection( { known: [ DURST ], extraRules: [ [ /FROM links_in WHERE to_id = 3/, rows ] ] } )
        const result = await CcGraphQuery.backlinks( { connection, domain: 'durst.de', tld: 'org', sortBy: 'pagerank', limit: 5, offset: 10 } )
        assert.equal( result.total, 4 )
        assert.equal( result.direction, 'in' )
        assert.deepEqual( result.results.map( ( r ) => r.domain ), [ 'wiki.org' ] )
        const sql = connection.statements.at( -1 ).sql
        assert.match( sql, /d\.rev >= 'org\.' AND d\.rev < 'org\/'/ )
        assert.match( sql, /ORDER BY d\.pr_pos ASC NULLS LAST/ )
        assert.match( sql, /LIMIT 5 OFFSET 10/ )
    } )

    it( 'reads links for outlinks; an empty page without filter reports the degree', async () => {
        const connection = lookupConnection( { known: [ SHOP ], extraRules: [ [ /FROM links WHERE from_id = 7/, [] ] ] } )
        const result = await CcGraphQuery.outlinks( { connection, domain: 'shop.co.uk', sortBy: 'name', limit: 1, offset: 5 } )
        assert.equal( result.direction, 'out' )
        assert.equal( result.total, 1 )
        assert.deepEqual( result.results, [] )
    } )

    it( 'an empty page with a filter reports zero', async () => {
        const connection = lookupConnection( { known: [ DURST ] } )
        const result = await CcGraphQuery.backlinks( { connection, domain: 'durst.de', tld: 'fr', sortBy: 'name', limit: 1, offset: 0 } )
        assert.equal( result.total, 0 )
    } )

    it( 'passes a miss through', async () => {
        const connection = lookupConnection( { known: [] } )
        const result = await CcGraphQuery.backlinks( { connection, domain: 'none.de', sortBy: 'harmonic', limit: 1, offset: 0 } )
        assert.equal( result.found, false )
        assert.deepEqual( result.results, [] )
    } )

    it( 'validates sort and paging', async () => {
        const connection = lookupConnection( { known: [ DURST ] } )
        await assert.rejects( () => CcGraphQuery.backlinks( { connection, domain: 'durst.de', sortBy: 'size', limit: 1, offset: 0 } ), /CC-QUERY-002/ )
        await assert.rejects( () => CcGraphQuery.backlinks( { connection, domain: 'durst.de', sortBy: 'name', limit: 0, offset: 0 } ), /CC-QUERY-003/ )
        await assert.rejects( () => CcGraphQuery.backlinks( { connection, domain: 'durst.de', sortBy: 'name', limit: 1, offset: -1 } ), /CC-QUERY-003/ )
    } )
} )


describe( 'CcGraphQuery.sharedBacklinks', () => {
    const hitRows = [
        Object.assign( {}, domainRow( { id: 6, rev: 'org.wiki', hcPos: 1 } ), { shared: '2', linked: [ 3, 4 ], total: '1' } )
    ]

    it( 'unions the targets, excludes linkers of excludeDomain and names linksTo', async () => {
        const connection = lookupConnection( { known: [ DURST, FLASCHE, SHOP ], extraRules: [ [ /WITH hits AS/, hitRows ] ] } )
        const result = await CcGraphQuery.sharedBacklinks( { connection, domains: [ 'durst.de', 'flasche.de' ], excludeDomain: 'shop.co.uk', minShared: 2, tld: 'org', limit: 10, offset: 0 } )
        assert.equal( result.found, true )
        assert.deepEqual( result.targets, [ 'durst.de', 'flasche.de' ] )
        assert.equal( result.excluded, 'shop.co.uk' )
        assert.equal( result.total, 1 )
        assert.deepEqual( result.results[ 0 ].linksTo, [ 'durst.de', 'flasche.de' ] )
        assert.equal( result.results[ 0 ].shared, 2 )
        const sql = connection.statements.at( -1 ).sql
        assert.match( sql, /to_id = 3\n    UNION ALL\n    SELECT from_id, to_id FROM links_in WHERE to_id = 4/ )
        assert.match( sql, /x\.to_id = 7/ )
        assert.match( sql, /HAVING count\( \* \) >= 2/ )
    } )

    it( 'works without exclusion and with an empty answer', async () => {
        const connection = lookupConnection( { known: [ DURST, FLASCHE ] } )
        const result = await CcGraphQuery.sharedBacklinks( { connection, domains: [ 'durst.de', 'flasche.de' ], excludeDomain: '', minShared: 1, limit: 10, offset: 0 } )
        assert.equal( result.excluded, null )
        assert.equal( result.total, 0 )
        assert.doesNotMatch( connection.statements.at( -1 ).sql, /NOT EXISTS/ )
    } )

    it( 'reports unknown targets and an unknown exclusion', async () => {
        const connection = lookupConnection( { known: [ DURST ] } )
        const missing = await CcGraphQuery.sharedBacklinks( { connection, domains: [ 'durst.de', 'none.de' ], minShared: 1, limit: 10, offset: 0 } )
        assert.deepEqual( missing.missing, [ 'none.de' ] )
        const connection2 = lookupConnection( { known: [ DURST, FLASCHE ] } )
        const badExclude = await CcGraphQuery.sharedBacklinks( { connection: connection2, domains: [ 'durst.de', 'flasche.de' ], excludeDomain: 'none.de', minShared: 1, limit: 10, offset: 0 } )
        assert.deepEqual( badExclude.missing, [ 'none.de' ] )
    } )

    it( 'validates the domain list and minShared', async () => {
        const connection = lookupConnection( { known: [] } )
        await assert.rejects( () => CcGraphQuery.sharedBacklinks( { connection, domains: [ 'a.de' ], minShared: 1, limit: 1, offset: 0 } ), /CC-QUERY-004/ )
        await assert.rejects( () => CcGraphQuery.sharedBacklinks( { connection, domains: 'a.de', minShared: 1, limit: 1, offset: 0 } ), /CC-QUERY-004/ )
        await assert.rejects( () => CcGraphQuery.sharedBacklinks( { connection, domains: [ 'a.de', 'b.de' ], minShared: 3, limit: 1, offset: 0 } ), /CC-QUERY-005/ )
    } )
} )


describe( 'CcGraphQuery.similarDomains', () => {
    it( 'picks capped sources by rank and scores co-citation', async () => {
        const sources = [ { id: 5, total: '3' }, { id: 0, total: '3' }, { id: 1, total: '3' } ]
        const scored = [ Object.assign( {}, FLASCHE, { shared: '3', score: 2.1743402 } ) ]
        const connection = lookupConnection( { known: [ DURST ], extraRules: [ [ /s\.out_degree <= 5/, sources ], [ /WITH co AS/, scored ] ] } )
        const result = await CcGraphQuery.similarDomains( { connection, domain: 'durst.de', minShared: 2, maxSourceOutDegree: 5, maxCandidateLinkingDomains: 1000, maxSources: 100, tld: 'de', limit: 10 } )
        assert.equal( result.sourcesUsed, 3 )
        assert.equal( result.sourcesTotal, 3 )
        assert.deepEqual( result.results.map( ( r ) => [ r.domain, r.shared, r.score ] ), [ [ 'flasche.de', 3, 2.17434 ] ] )
        const sql = connection.statements.at( -1 ).sql
        assert.match( sql, /from_id IN \( 0, 1, 5 \)/ )
        assert.match( sql, /to_id <> 3/ )
        assert.match( sql, /pow\( greatest\( d\.in_degree, 1 \)::DOUBLE, 0\.2 \)/ )
        assert.match( sql, /d\.in_degree <= 1000/ )
    } )

    it( 'returns empty results without sources and passes a miss through', async () => {
        const connection = lookupConnection( { known: [ DURST ] } )
        const empty = await CcGraphQuery.similarDomains( { connection, domain: 'durst.de', minShared: 1, maxSourceOutDegree: 5, maxCandidateLinkingDomains: 10, maxSources: 10, limit: 10 } )
        assert.equal( empty.sourcesUsed, 0 )
        const miss = await CcGraphQuery.similarDomains( { connection, domain: 'none.de', minShared: 1, maxSourceOutDegree: 5, maxCandidateLinkingDomains: 10, maxSources: 10, limit: 10 } )
        assert.equal( miss.found, false )
    } )

    it( 'validates its numbers', async () => {
        const connection = lookupConnection( { known: [] } )
        await assert.rejects( () => CcGraphQuery.similarDomains( { connection, domain: 'x.de', minShared: 0, maxSourceOutDegree: 5, maxCandidateLinkingDomains: 1, maxSources: 1, limit: 1 } ), /CC-QUERY-005/ )
        await assert.rejects( () => CcGraphQuery.similarDomains( { connection, domain: 'x.de', minShared: 1, maxSourceOutDegree: 0, maxCandidateLinkingDomains: 1, maxSources: 1, limit: 1 } ), /CC-QUERY-006/ )
        await assert.rejects( () => CcGraphQuery.similarDomains( { connection, domain: 'x.de', minShared: 1, maxSourceOutDegree: 5, maxCandidateLinkingDomains: 0, maxSources: 1, limit: 1 } ), /CC-QUERY-008/ )
        await assert.rejects( () => CcGraphQuery.similarDomains( { connection, domain: 'x.de', minShared: 1, maxSourceOutDegree: 5, maxCandidateLinkingDomains: 1, maxSources: 0, limit: 1 } ), /CC-QUERY-007/ )
    } )
} )


describe( 'CcGraphQuery.topDomains / searchDomains / meta', () => {
    it( 'lists top domains of an ending', async () => {
        const connection = createFakeConnection( { rules: [ [ /FROM domains d\nWHERE true AND d\.rev >= 'de\.'/, [ FLASCHE, DURST ] ] ] } )
        const result = await CcGraphQuery.topDomains( { connection, tld: 'de', sortBy: 'harmonic', limit: 2, offset: 0 } )
        assert.equal( result.tld, 'de' )
        assert.deepEqual( result.results.map( ( r ) => r.domain ), [ 'flasche.de', 'durst.de' ] )
        const all = await CcGraphQuery.topDomains( { connection, sortBy: 'pagerank', limit: 2, offset: 0 } )
        assert.equal( all.tld, null )
    } )

    it( 'searches by a word with a bound value', async () => {
        const rows = [ Object.assign( {}, DURST, { total: '1' } ) ]
        const connection = createFakeConnection( { rules: [ [ /contains\( d\.rev, \$1 \)/, rows ] ] } )
        const result = await CcGraphQuery.searchDomains( { connection, contains: 'Durst', sortBy: 'harmonic', limit: 10, offset: 0 } )
        assert.equal( result.contains, 'durst' )
        assert.equal( result.total, 1 )
        assert.deepEqual( connection.statements.at( -1 ).values, [ 'durst' ] )
        const none = await CcGraphQuery.searchDomains( { connection: createFakeConnection(), contains: 'zz', sortBy: 'name', limit: 1, offset: 0 } )
        assert.equal( none.total, 0 )
    } )

    it( 'reads meta into a map', async () => {
        const connection = createFakeConnection( { rules: [ [ /FROM meta/, [ { key: 'release', value: 'r1' }, { key: 'links', value: '17' } ] ] ] } )
        const { meta } = await CcGraphQuery.meta( { connection } )
        assert.deepEqual( meta, { release: 'r1', links: '17' } )
    } )
} )
