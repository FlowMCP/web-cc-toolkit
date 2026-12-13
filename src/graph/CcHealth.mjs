import { statSync } from 'node:fs'
import { basename, dirname } from 'node:path'


//
// CcHealth
// --------
// Preflight for the local domain graph: is the file there, can DuckDB open it,
// is it complete and how old are the data? It never throws for the state of
// the file; a missing file is a successful red report with a `situation` the
// caller turns into its own message. Reports carry the file name only, never
// the full path (it would hand the directory layout to the caller).
//
// situation: null | 'directoryMissing' | 'fileMissing' | 'unreadable' | 'incomplete'
// warnings:  [] | [ 'stale' ]
//

const DAY_MS = 86400000
const REQUIRED_META = [ 'release', 'dataDate', 'buildDate', 'domains', 'links' ]


export class CcHealth {
    static async check( { DuckDBInstance, file, staleAfterDays, nowMs } ) {
        if( DuckDBInstance === undefined || DuckDBInstance === null || typeof DuckDBInstance.create !== 'function' ) {
            throw new Error( 'CC-HEALTH-001: DuckDBInstance must be the DuckDBInstance class of @duckdb/node-api' )
        }
        if( typeof file !== 'string' || file.length === 0 ) {
            throw new Error( 'CC-HEALTH-002: file must be the path of the domain graph database' )
        }
        if( !Number.isInteger( staleAfterDays ) || staleAfterDays < 1 ) {
            throw new Error( 'CC-HEALTH-003: staleAfterDays must be an integer >= 1' )
        }
        if( typeof nowMs !== 'number' || !Number.isFinite( nowMs ) ) {
            throw new Error( 'CC-HEALTH-004: nowMs must be a timestamp in milliseconds' )
        }

        const name = basename( file )
        if( !CcHealth.#exists( { path: dirname( file ) } ) ) {
            return CcHealth.#red( { name, situation: 'directoryMissing', detail: null } )
        }
        if( !CcHealth.#exists( { path: file } ) ) {
            return CcHealth.#red( { name, situation: 'fileMissing', detail: null } )
        }

        const opened = await DuckDBInstance.create( file, { access_mode: 'READ_ONLY' } )
            .then( async ( instance ) => {
                const connection = await instance.connect()

                return { instance, connection }
            } )
            .catch( ( error ) => ( { openError: error.message } ) )
        if( opened.openError !== undefined ) {
            return CcHealth.#red( { name, situation: 'unreadable', detail: opened.openError } )
        }

        const read = await CcHealth.#readMeta( { connection: opened.connection } )
            .catch( ( error ) => ( { readError: error.message } ) )
        CcHealth.#close( { opened } )
        if( read.readError !== undefined ) {
            return CcHealth.#red( { name, situation: 'incomplete', detail: read.readError } )
        }
        const { meta } = read
        const missing = REQUIRED_META.filter( ( key ) => meta[ key ] === undefined )
        if( missing.length > 0 ) {
            return CcHealth.#red( { name, situation: 'incomplete', detail: `meta lacks ${missing.join( ', ' )}` } )
        }

        const dataMs = Date.parse( meta.dataDate )
        const dataAgeDays = Number.isNaN( dataMs ) ? null : Math.floor( ( nowMs - dataMs ) / DAY_MS )
        const warnings = dataAgeDays !== null && dataAgeDays > staleAfterDays ? [ 'stale' ] : []

        return {
            status: 'green',
            situation: null,
            warnings,
            file: name,
            release: meta.release,
            dataDate: meta.dataDate,
            buildDate: meta.buildDate,
            dataAgeDays,
            staleAfterDays,
            domains: Number( meta.domains ),
            links: Number( meta.links ),
            detail: null
        }
    }


    static async #readMeta( { connection } ) {
        const reader = await connection.runAndReadAll( 'SELECT key, value FROM meta' )
        const meta = reader
            .getRowObjectsJson()
            .reduce( ( map, row ) => {
                map[ row.key ] = row.value

                return map
            }, {} )
        await connection.runAndReadAll( 'SELECT id FROM domains LIMIT 1' )

        return { meta }
    }


    static #close( { opened } ) {
        try {
            opened.connection.closeSync()
            opened.instance.closeSync()
        } catch( error ) {
            // Closing a read-only handle cannot lose data; the report stays valid.
        }
    }


    static #red( { name, situation, detail } ) {
        const report = {
            status: 'red',
            situation,
            warnings: [],
            file: name,
            release: null,
            dataDate: null,
            buildDate: null,
            dataAgeDays: null,
            staleAfterDays: null,
            domains: null,
            links: null,
            detail
        }

        return report
    }


    static #exists( { path } ) {
        try {
            statSync( path )
            return true
        } catch( error ) {
            return false
        }
    }
}
