// Places files without overwriting anything.
// placeBuild: an existing target is kept under a free name
// <target>.previous-<NNN>-<UTC time> (hard link, fails if the name is taken);
// then the build is linked to the now empty target. linkExclusive: a file gets
// a second name only where nothing exists yet. Only names are dropped after
// the data is reachable under its new name; no data is removed.

import { existsSync, linkSync, readdirSync, unlinkSync } from 'node:fs'
import { basename, dirname } from 'node:path'


const previousName = ( { target } ) => {
    const prefix = `${basename( target )}.previous-`
    const numbers = readdirSync( dirname( target ) )
        .filter( ( name ) => name.startsWith( prefix ) )
        .map( ( name ) => name.slice( prefix.length ).match( /^(\d+)-/ ) )
        .filter( ( match ) => match !== null )
        .map( ( match ) => Number( match[ 1 ] ) )
    const next = numbers.reduce( ( highest, number ) => Math.max( highest, number ), 0 ) + 1
    const stamp = new Date().toISOString().replace( /\.\d{3}Z$/, 'Z' ).replaceAll( ':', '-' )

    return { previous: `${target}.previous-${String( next ).padStart( 3, '0' )}-${stamp}` }
}


const moveExclusive = ( { from, to } ) => {
    try {
        linkSync( from, to )
    } catch( error ) {
        if( error.code === 'EEXIST' ) { throw new Error( `CC-PLACE-003: ${to} already exists and is kept; ${from} stays where it is` ) }
        throw error
    }
    unlinkSync( from )

    return { to }
}


const placeBuild = ( { building, target } ) => {
    if( !existsSync( building ) ) { throw new Error( `CC-PLACE-001: build file missing: ${building}` ) }
    const sidecars = [ `${target}.wal`, `${building}.wal` ]
        .filter( ( path ) => existsSync( path ) )
    if( sidecars.length > 0 ) { throw new Error( `CC-PLACE-002: write-ahead file present, nothing was moved: ${sidecars.join( ', ' )}` ) }
    const kept = existsSync( target ) ? previousName( { target } ).previous : null
    if( kept !== null ) { moveExclusive( { from: target, to: kept } ) }
    moveExclusive( { from: building, to: target } )

    return { target, kept }
}


export { moveExclusive, placeBuild }
