// Build the local Common Crawl domain graph (see src/graph/CcGraphConverter.mjs).
//
// Usage (every value comes from the environment and is required):
//   CC_DUCK_MODULE    absolute path to the @duckdb/node-api entry file (lib/index.js)
//   CC_RELEASE        release name, e.g. cc-main-2026-sep-oct-nov
//   CC_DATA_DATE      publication date of the files, YYYY-MM-DD
//   CC_RAW_DIR        folder with <release>-domain-{vertices,edges,ranks}.txt.gz
//   CC_WORK_DIR       folder for the build and stage databases (external drive)
//   CC_TEMP           DuckDB spill folder (external drive)
//   CC_MEMORY_LIMIT   DuckDB memory_limit, e.g. 3GB
//   CC_THREADS        DuckDB threads, e.g. 2
//   CC_DOMAIN_CHUNKS  id ranges for the domain join, e.g. 32
//   CC_LINK_CHUNKS    id ranges for sorting the backlinks, e.g. 32
//   CC_DB             target file, e.g. ~/.flowmcp/data/cc/cc-domain.duckdb
//
//   taskpolicy -c background nice -n 19 node scripts/build-graph.mjs
//
// The build runs in CC_WORK_DIR/<name>.duckdb.building (<name> = file name of CC_DB) and is resumable:
// run the same command again after a stop and finished steps are skipped. When
// all steps pass their checks, the file is copied to CC_DB (an existing CC_DB is
// kept as CC_DB.previous-<NNN>-<UTC time>, never deleted or overwritten) and the
// build file gets the name <name>.<release>.duckdb in CC_WORK_DIR (stops with
// CC-PLACE-003 if that name is taken). See scripts/place-build.mjs.
//
// Exit codes: 0 READY, 1 error (the message starts with a CC-SCRIPT- or CC-BUILD- code).

import { constants, copyFileSync, existsSync, mkdirSync, statSync, statfsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { CcGraphConverter } from '../src/graph/CcGraphConverter.mjs'
import { moveExclusive, placeBuild } from './place-build.mjs'


const SPACE_MARGIN_BYTES = 5 * 1024 * 1024 * 1024


const requireEnv = ( { name } ) => {
    const value = process.env[ name ]
    if( value === undefined || value.length === 0 ) {
        throw new Error( `CC-SCRIPT-001: environment variable ${name} is required` )
    }

    return { value }
}


const log = ( { text } ) => {
    console.log( `${new Date().toISOString()} ${text}` )
}


const readSettings = () => {
    const names = [
        'CC_DUCK_MODULE', 'CC_RELEASE', 'CC_DATA_DATE', 'CC_RAW_DIR', 'CC_WORK_DIR', 'CC_TEMP',
        'CC_MEMORY_LIMIT', 'CC_THREADS', 'CC_DOMAIN_CHUNKS', 'CC_LINK_CHUNKS', 'CC_DB'
    ]
    const settings = names
        .reduce( ( map, name ) => {
            map[ name ] = requireEnv( { name } ).value

            return map
        }, {} )

    return { settings }
}


const main = async () => {
    const { settings } = readSettings()
    const release = settings[ 'CC_RELEASE' ]
    const rawDir = settings[ 'CC_RAW_DIR' ]
    const files = {
        vertices: join( rawDir, `${release}-domain-vertices.txt.gz` ),
        edges: join( rawDir, `${release}-domain-edges.txt.gz` ),
        ranks: join( rawDir, `${release}-domain-ranks.txt.gz` )
    }
    const missing = Object.values( files ).filter( ( file ) => !existsSync( file ) )
    if( missing.length > 0 ) {
        throw new Error( `CC-SCRIPT-002: raw files missing (run scripts/download-release.sh first): ${missing.join( ', ' )}` )
    }

    const workDir = settings[ 'CC_WORK_DIR' ]
    const temp = settings[ 'CC_TEMP' ]
    const target = settings[ 'CC_DB' ]
    const folders = [ workDir, temp, dirname( target ) ]
    folders
        .filter( ( dir ) => !existsSync( dir ) )
        .forEach( ( dir ) => mkdirSync( dir, { recursive: true } ) )

    // Build files carry the name of the target, e.g. cc-domain.duckdb.building.
    const baseName = basename( target, '.duckdb' )
    const building = join( workDir, `${baseName}.duckdb.building` )
    const stageFile = join( workDir, `${baseName}.stage.duckdb` )
    log( { text: `START release ${release}, build file ${building}${existsSync( building ) ? ' (resuming)' : ''}` } )

    const { DuckDBInstance } = await import( settings[ 'CC_DUCK_MODULE' ] )
    const instance = await DuckDBInstance.create( building )
    const connection = await instance.connect()
    await connection.run( `SET memory_limit = '${settings[ 'CC_MEMORY_LIMIT' ]}'` )
    await connection.run( `SET threads = ${Number( settings[ 'CC_THREADS' ] )}` )
    await connection.run( `SET temp_directory = '${temp.replaceAll( "'", "''" )}'` )
    await connection.run( 'SET preserve_insertion_order = true' )
    await connection.run( `ATTACH '${stageFile.replaceAll( "'", "''" )}' AS stage` )

    const onStep = ( { label, skipped, seconds } ) => log( { text: skipped ? `SKIP ${label} (done before)` : `STEP ${label} ${seconds}s` } )
    const { summary } = await CcGraphConverter.build( {
        connection,
        stageCatalog: 'stage',
        files,
        release,
        dataDate: settings[ 'CC_DATA_DATE' ],
        domainChunks: Number( settings[ 'CC_DOMAIN_CHUNKS' ] ),
        linkChunks: Number( settings[ 'CC_LINK_CHUNKS' ] ),
        onStep
    } )
    log( { text: `SUMMARY ${JSON.stringify( summary )}` } )
    await connection.run( 'DETACH stage' )
    connection.closeSync()
    instance.closeSync()

    const size = statSync( building ).size
    const { bavail, bsize } = statfsSync( dirname( target ) )
    const free = bavail * bsize
    if( free < size + SPACE_MARGIN_BYTES ) {
        throw new Error( `CC-SCRIPT-004: not enough space next to ${target}: ${Math.round( free / 1e9 )} GB free, ${Math.round( size / 1e9 )} GB needed plus 5 GB margin` )
    }
    const incoming = `${target}.building`
    if( existsSync( incoming ) ) {
        throw new Error( `CC-SCRIPT-005: ${incoming} exists (an earlier copy stopped), move it away first` )
    }
    log( { text: `COPY ${Math.round( size / 1e9 )} GB to ${incoming}` } )
    copyFileSync( building, incoming, constants.COPYFILE_EXCL )
    const { kept } = placeBuild( { building: incoming, target } )
    if( kept !== null ) { log( { text: `KEPT previous DB at ${kept}` } ) }
    moveExclusive( { from: building, to: join( workDir, `${baseName}.${release}.duckdb` ) } )
    log( { text: `READY ${target}` } )
}


await main()
    .catch( ( error ) => {
        log( { text: `FAILED ${error.message}` } )
        process.exitCode = 1
    } )
