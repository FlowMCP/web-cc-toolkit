import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { CcGraphConverter } from '../../src/graph/CcGraphConverter.mjs'
import { createFakeConnection } from '../helpers/fake-connection.mjs'


const FILES = { vertices: '/raw/v.txt.gz', edges: '/raw/e.txt.gz', ranks: "/raw/it's-ranks.txt.gz" }
const SUMMARY = { domains: 8, ranked: 8, ranks: 8, links: 17, links_in: 17, out_sum: 17, in_sum: 17 }

const baseRules = ( { info = [], steps = [], summary = SUMMARY, header = '#harmonicc_pos' } = {} ) => [
    [ /FROM build_info/, info ],
    [ /SELECT label FROM build_steps/, steps ],
    [ /SELECT c0 FROM read_csv/, [ { c0: header } ] ],
    [ /count\( \* \) AS n, min\( id \)/, [ { n: '8', lo: 0, hi: 7 } ] ],
    [ /AS chunk, min\( rev \)/, [ { chunk: '0', lo: 'com.alpha', hi: 'com.gamma' }, { chunk: '1', lo: 'de.durst', hi: 'de.getraenke' }, { chunk: '2', lo: 'org.wiki', hi: 'uk.co.shop' } ] ],
    [ /AS links_in,/, [ summary ] ]
]

const buildInput = ( { connection, steps } ) => ( {
    connection, stageCatalog: 'stage', files: FILES, release: 'cc-test', dataDate: '2026-11-25',
    domainChunks: 3, linkChunks: 3, onStep: ( step ) => steps.push( step )
} )


describe( 'CcGraphConverter.build', () => {
    it( 'runs every step once, chunks in transactions, and writes meta', async () => {
        const connection = createFakeConnection( { rules: baseRules() } )
        const steps = []
        const { summary } = await CcGraphConverter.build( buildInput( { connection, steps } ) )
        assert.equal( summary.links, 17 )
        assert.deepEqual( steps.map( ( s ) => s.label ), [
            'stage-vertices', 'stage-ranks', 'links',
            'links-in-0000', 'links-in-0001', 'links-in-0002',
            'domains-0000', 'domains-0001', 'domains-0002', 'finish'
        ] )
        const sqls = connection.statements.map( ( s ) => s.sql )
        assert.equal( sqls.filter( ( sql ) => sql === 'BEGIN TRANSACTION' ).length, 6 )
        assert.ok( sqls.some( ( sql ) => sql.includes( "'/raw/it''s-ranks.txt.gz'" ) ) )
        assert.ok( sqls.some( ( sql ) => /rev >= 'de\.durst' AND rev <= 'de\.getraenke'/.test( sql ) ) )
        assert.ok( sqls.some( ( sql ) => /WHERE to_id >= 3 AND to_id < 6/.test( sql ) ) )
        assert.ok( sqls.some( ( sql ) => sql.includes( "( 'release', 'cc-test' )" ) ) )
        assert.equal( sqls.at( -1 ), 'CHECKPOINT' )
    } )

    it( 'skips finished steps on a resumed build', async () => {
        const labels = [ 'stage-vertices', 'stage-ranks', 'links', 'links-in-0000', 'links-in-0001', 'links-in-0002', 'domains-0000', 'domains-0001', 'domains-0002', 'finish' ]
        const connection = createFakeConnection( { rules: baseRules( {
            info: [ { release: 'cc-test', domain_chunks: 3, link_chunks: 3 } ],
            steps: labels.map( ( label ) => ( { label } ) )
        } ) } )
        const steps = []
        await CcGraphConverter.build( buildInput( { connection, steps } ) )
        assert.ok( steps.every( ( s ) => s.skipped === true ) )
        const sqls = connection.statements.map( ( s ) => s.sql )
        assert.ok( !sqls.some( ( sql ) => /AS chunk, min\( rev \)/.test( sql ) ) )
        assert.ok( !sqls.some( ( sql ) => /SELECT c0 FROM read_csv/.test( sql ) ) )
    } )

    it( 'refuses to continue a build of another release or chunking', async () => {
        const connection = createFakeConnection( { rules: baseRules( { info: [ { release: 'other', domain_chunks: 3, link_chunks: 3 } ] } ) } )
        await assert.rejects( () => CcGraphConverter.build( buildInput( { connection, steps: [] } ) ), /CC-BUILD-008/ )
    } )

    it( 'fails loud on a changed ranks header', async () => {
        const connection = createFakeConnection( { rules: baseRules( { header: 'rank' } ) } )
        await assert.rejects( () => CcGraphConverter.build( buildInput( { connection, steps: [] } ) ), /CC-BUILD-007/ )
    } )

    it( 'fails loud when the tables do not add up', async () => {
        const broken = Object.assign( {}, SUMMARY, { ranked: 7, in_sum: 16 } )
        const connection = createFakeConnection( { rules: baseRules( { summary: broken } ) } )
        await assert.rejects( () => CcGraphConverter.build( buildInput( { connection, steps: [] } ) ), /CC-BUILD-010: .*ranked domains 7 != rank rows 8.*sum of in_degree 16/ )
    } )

    it( 'rolls a failed chunk back and stops', async () => {
        const connection = createFakeConnection( { rules: baseRules(), failOn: /WHERE to_id >= 3 AND to_id < 6/ } )
        await assert.rejects( () => CcGraphConverter.build( buildInput( { connection, steps: [] } ) ), /fake failure/ )
        const sqls = connection.statements.map( ( s ) => s.sql )
        assert.equal( sqls.at( -1 ), 'ROLLBACK' )
    } )

    it( 'fails loud on an empty vertices file', async () => {
        const rules = baseRules()
        rules.unshift( [ /count\( \* \) AS n, min\( id \)/, [ { n: '0', lo: null, hi: null } ] ] )
        const connection = createFakeConnection( { rules } )
        await assert.rejects( () => CcGraphConverter.build( buildInput( { connection, steps: [] } ) ), /CC-BUILD-009/ )
    } )

    it( 'validates its input', async () => {
        const steps = []
        const valid = buildInput( { connection: createFakeConnection(), steps } )
        const cases = [
            [ { connection: {} }, /CC-BUILD-001/ ],
            [ { stageCatalog: 'Stage-1' }, /CC-BUILD-002/ ],
            [ { files: { vertices: 'a' } }, /CC-BUILD-003/ ],
            [ { release: 'CC Main' }, /CC-BUILD-004/ ],
            [ { dataDate: '25.11.2026' }, /CC-BUILD-004/ ],
            [ { linkChunks: 0 }, /CC-BUILD-005/ ],
            [ { onStep: null }, /CC-BUILD-011/ ]
        ]
        await cases
            .reduce( ( promise, [ change, pattern ] ) => promise.then( async () => {
                const input = Object.assign( {}, valid, change )
                await assert.rejects( () => CcGraphConverter.build( input ), pattern )
            } ), Promise.resolve() )
    } )
} )


describe( 'CcGraphConverter helpers', () => {
    it( 'splits an id range into chunks', () => {
        const { ranges, size } = CcGraphConverter.chunkRanges( { idMin: 0, idMax: 9, chunks: 4 } )
        assert.equal( size, 3 )
        assert.deepEqual( ranges, [ { index: 0, from: 0, to: 3 }, { index: 1, from: 3, to: 6 }, { index: 2, from: 6, to: 9 }, { index: 3, from: 9, to: 10 } ] )
        const { ranges: few } = CcGraphConverter.chunkRanges( { idMin: 0, idMax: 1, chunks: 4 } )
        assert.equal( few.length, 2 )
        assert.throws( () => CcGraphConverter.chunkRanges( { idMin: 5, idMax: 1, chunks: 2 } ), /CC-BUILD-006/ )
    } )

    it( 'pads chunk labels', () => {
        assert.deepEqual( CcGraphConverter.chunkLabel( { prefix: 'domains', index: 7 } ), { label: 'domains-0007' } )
    } )

    it( 'stages vertices and ranks with explicit columns', () => {
        assert.match( CcGraphConverter.stageVerticesSql( { stageCatalog: 'stage', file: '/v' } ).sql, /'rev': 'VARCHAR'/ )
        assert.match( CcGraphConverter.stageRanksSql( { stageCatalog: 'stage', file: '/r' } ).sql, /skip = 1/ )
        assert.equal( CcGraphConverter.linksSql( { file: '/e' } ).sqls.length, 2 )
        assert.match( CcGraphConverter.domainsTableSql().sql, /in_degree UINTEGER/ )
    } )
} )
