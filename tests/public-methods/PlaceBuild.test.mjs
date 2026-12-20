import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { moveExclusive, placeBuild } from '../../scripts/place-build.mjs'


const folder = () => mkdtempSync( join( tmpdir(), 'cc-place-' ) )


describe( 'placeBuild — never overwrites a database', () => {
    it( 'keeps every older database under a numbered, stamped name', () => {
        const dir = folder()
        const target = join( dir, 'cc-domain.duckdb' )
        writeFileSync( target, 'first' )
        writeFileSync( `${target}.building`, 'second' )
        const one = placeBuild( { building: `${target}.building`, target } )
        writeFileSync( `${target}.building`, 'third' )
        const two = placeBuild( { building: `${target}.building`, target } )
        assert.match( one.kept, /\.previous-001-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/ )
        assert.ok( two.kept.includes( '.previous-002-' ) )
        assert.equal( readFileSync( one.kept, 'utf8' ), 'first' )
        assert.equal( readFileSync( two.kept, 'utf8' ), 'second' )
        assert.equal( readFileSync( target, 'utf8' ), 'third' )
    } )

    it( 'refuses while a write-ahead file is present (CC-PLACE-002)', () => {
        const dir = folder()
        const target = join( dir, 'cc-domain.duckdb' )
        writeFileSync( target, 'old' )
        writeFileSync( `${target}.wal`, 'pending' )
        writeFileSync( `${target}.building`, 'new' )
        assert.throws( () => placeBuild( { building: `${target}.building`, target } ), /CC-PLACE-002/ )
        assert.equal( readFileSync( target, 'utf8' ), 'old' )
    } )
} )


describe( 'moveExclusive — only to an empty place', () => {
    it( 'keeps an existing archive and leaves the source (CC-PLACE-003)', () => {
        const dir = folder()
        writeFileSync( join( dir, 'a' ), 'source' )
        writeFileSync( join( dir, 'b' ), 'archive' )
        assert.throws( () => moveExclusive( { from: join( dir, 'a' ), to: join( dir, 'b' ) } ), /CC-PLACE-003/ )
        assert.equal( readFileSync( join( dir, 'b' ), 'utf8' ), 'archive' )
        assert.ok( existsSync( join( dir, 'a' ) ) )
    } )
} )
