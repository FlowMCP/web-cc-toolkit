import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { DomainName } from '../../src/graph/DomainName.mjs'


describe( 'DomainName.parse', () => {
    it( 'turns a URL into its host and the candidates, longest first', () => {
        const { host, candidates } = DomainName.parse( { input: 'https://www.Shop.Example.co.uk:8080/path?q=1#x' } )
        assert.equal( host, 'www.shop.example.co.uk' )
        assert.deepEqual( candidates.map( ( c ) => c.domain ), [ 'www.shop.example.co.uk', 'shop.example.co.uk', 'example.co.uk', 'co.uk' ] )
        assert.equal( candidates[ 2 ].rev, 'uk.co.example' )
    } )

    it( 'accepts a bare domain and a trailing dot', () => {
        const { host, candidates } = DomainName.parse( { input: ' example.com. ' } )
        assert.equal( host, 'example.com' )
        assert.deepEqual( candidates, [ { domain: 'example.com', rev: 'com.example' } ] )
    } )

    it( 'converts international names to punycode', () => {
        const { host } = DomainName.parse( { input: 'müller.de' } )
        assert.equal( host, 'xn--mller-kva.de' )
    } )

    it( 'rejects empty, too long, single-label and IP input', () => {
        assert.throws( () => DomainName.parse( { input: '' } ), /CC-DOMAIN-001/ )
        assert.throws( () => DomainName.parse( { input: 42 } ), /CC-DOMAIN-001/ )
        assert.throws( () => DomainName.parse( { input: 'a'.repeat( 3000 ) } ), /CC-DOMAIN-002/ )
        assert.throws( () => DomainName.parse( { input: 'localhost' } ), /CC-DOMAIN-003/ )
        assert.throws( () => DomainName.parse( { input: '192.168.1.1' } ), /CC-DOMAIN-003/ )
        assert.throws( () => DomainName.parse( { input: 'http://exa mple.com' } ), /CC-DOMAIN-004/ )
    } )
} )


describe( 'DomainName.toRev / fromRev', () => {
    it( 'reverses in both directions', () => {
        assert.deepEqual( DomainName.toRev( { domain: 'a.b.c' } ), { rev: 'c.b.a' } )
        assert.deepEqual( DomainName.fromRev( { rev: 'de.durstexpress' } ), { domain: 'durstexpress.de' } )
    } )
} )


describe( 'DomainName.tldRange', () => {
    it( 'builds the range of one ending', () => {
        assert.deepEqual( DomainName.tldRange( { tld: '.DE' } ), { tld: 'de', lower: 'de.', upper: 'de/' } )
        assert.deepEqual( DomainName.tldRange( { tld: 'xn--p1ai' } ).lower, 'xn--p1ai.' )
    } )

    it( 'rejects a non-ending', () => {
        assert.throws( () => DomainName.tldRange( { tld: 7 } ), /CC-DOMAIN-005/ )
        assert.throws( () => DomainName.tldRange( { tld: 'co.uk' } ), /CC-DOMAIN-005/ )
    } )
} )


describe( 'DomainName.checkWord', () => {
    it( 'lower-cases a valid word', () => {
        assert.deepEqual( DomainName.checkWord( { word: ' Getraenke ' } ), { word: 'getraenke' } )
    } )

    it( 'rejects dots, spaces, too short and non-strings', () => {
        assert.throws( () => DomainName.checkWord( { word: 'a.b' } ), /CC-DOMAIN-006/ )
        assert.throws( () => DomainName.checkWord( { word: 'a' } ), /CC-DOMAIN-006/ )
        assert.throws( () => DomainName.checkWord( { word: null } ), /CC-DOMAIN-006/ )
    } )
} )
