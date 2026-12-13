import { describe, it, before } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CcHealth } from '../../src/graph/CcHealth.mjs'


const home = join( import.meta.dirname, '..', '..', '.test-home', 'health' )
const file = join( home, 'cc-domain.duckdb' )
const NOW = Date.parse( '2026-12-13' )
const META = [
    { key: 'release', value: 'cc-test' }, { key: 'dataDate', value: '2026-11-25' }, { key: 'buildDate', value: '2026-12-13' },
    { key: 'domains', value: '8' }, { key: 'links', value: '17' }
]

const fakeDuck = ( { meta = META, openError = null, readError = null, closeError = false } = {} ) => ( {
    create: async () => {
        if( openError !== null ) { throw new Error( openError ) }
        const connection = {
            runAndReadAll: async ( sql ) => {
                if( readError !== null ) { throw new Error( readError ) }
                const rows = /FROM meta/.test( sql ) ? meta : [ { id: 0 } ]

                return { getRowObjectsJson: () => rows }
            },
            closeSync: () => { if( closeError ) { throw new Error( 'close' ) } }
        }

        return { connect: async () => connection, closeSync: () => {} }
    }
} )


describe( 'CcHealth.check', () => {
    before( () => {
        mkdirSync( home, { recursive: true } )
        writeFileSync( file, 'placeholder' )
    } )

    it( 'is green with release and data age', async () => {
        const report = await CcHealth.check( { DuckDBInstance: fakeDuck(), file, staleAfterDays: 120, nowMs: NOW } )
        assert.equal( report.status, 'green' )
        assert.equal( report.file, 'cc-domain.duckdb' )
        assert.equal( report.dataAgeDays, 18 )
        assert.equal( report.links, 17 )
        assert.deepEqual( report.warnings, [] )
    } )

    it( 'warns when the release is older than the threshold', async () => {
        const report = await CcHealth.check( { DuckDBInstance: fakeDuck( { closeError: true } ), file, staleAfterDays: 10, nowMs: NOW } )
        assert.deepEqual( report.warnings, [ 'stale' ] )
    } )

    it( 'reports a missing folder and a missing file by name only', async () => {
        const noDir = await CcHealth.check( { DuckDBInstance: fakeDuck(), file: join( home, 'gone', 'x.duckdb' ), staleAfterDays: 10, nowMs: NOW } )
        assert.equal( noDir.situation, 'directoryMissing' )
        assert.equal( noDir.file, 'x.duckdb' )
        const noFile = await CcHealth.check( { DuckDBInstance: fakeDuck(), file: join( home, 'absent.duckdb' ), staleAfterDays: 10, nowMs: NOW } )
        assert.equal( noFile.situation, 'fileMissing' )
        assert.equal( noFile.status, 'red' )
    } )

    it( 'reports unreadable and incomplete files', async () => {
        const unreadable = await CcHealth.check( { DuckDBInstance: fakeDuck( { openError: 'not a duckdb file' } ), file, staleAfterDays: 10, nowMs: NOW } )
        assert.equal( unreadable.situation, 'unreadable' )
        assert.equal( unreadable.detail, 'not a duckdb file' )
        const noTable = await CcHealth.check( { DuckDBInstance: fakeDuck( { readError: 'Table meta does not exist' } ), file, staleAfterDays: 10, nowMs: NOW } )
        assert.equal( noTable.situation, 'incomplete' )
        const noMeta = await CcHealth.check( { DuckDBInstance: fakeDuck( { meta: [ { key: 'release', value: 'x' } ] } ), file, staleAfterDays: 10, nowMs: NOW } )
        assert.match( noMeta.detail, /meta lacks dataDate/ )
    } )

    it( 'keeps an unparsable data date as unknown age', async () => {
        const meta = META.map( ( row ) => row.key === 'dataDate' ? { key: 'dataDate', value: 'soon' } : row )
        const report = await CcHealth.check( { DuckDBInstance: fakeDuck( { meta } ), file, staleAfterDays: 10, nowMs: NOW } )
        assert.equal( report.dataAgeDays, null )
        assert.deepEqual( report.warnings, [] )
    } )

    it( 'validates its input', async () => {
        await assert.rejects( () => CcHealth.check( { DuckDBInstance: {}, file, staleAfterDays: 1, nowMs: NOW } ), /CC-HEALTH-001/ )
        await assert.rejects( () => CcHealth.check( { DuckDBInstance: fakeDuck(), file: '', staleAfterDays: 1, nowMs: NOW } ), /CC-HEALTH-002/ )
        await assert.rejects( () => CcHealth.check( { DuckDBInstance: fakeDuck(), file, staleAfterDays: 0, nowMs: NOW } ), /CC-HEALTH-003/ )
        await assert.rejects( () => CcHealth.check( { DuckDBInstance: fakeDuck(), file, staleAfterDays: 1, nowMs: 'now' } ), /CC-HEALTH-004/ )
    } )
} )
