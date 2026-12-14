import { DomainName } from './DomainName.mjs'


//
// CcGraphQuery
// ------------
// Read-only questions against the local domain graph (see CcGraphConverter).
// Every method takes an already open DuckDB connection (dependency injection),
// so the caller decides where the file lives and how much memory DuckDB gets.
//
// Lookups are fast because of the storage order: `domains` is sorted by the
// reversed name, `links` by from_id and `links_in` by to_id, so DuckDB skips
// every block outside the requested range (zonemaps) without an extra index.
//

const MAX_LIMIT = 1000
const MAX_OFFSET = 1000000
const MAX_TARGETS = 10
const MAX_SOURCES = 10000
// Measured on known competitor sets: shared / linking^0.2 keeps big real
// competitors in front of small sites from link networks (see README).
const SIMILARITY_EXPONENT = 0.2
const SORTS = {
    harmonic: 'd.hc_pos ASC NULLS LAST, d.id ASC',
    pagerank: 'd.pr_pos ASC NULLS LAST, d.id ASC',
    name: 'd.id ASC'
}
const DOMAIN_COLUMNS = 'd.id, d.rev, d.hosts, d.hc_pos, d.hc_val, d.pr_pos, d.pr_val, d.out_degree, d.in_degree'


export class CcGraphQuery {
    static async resolve( { connection, domain } ) {
        CcGraphQuery.#assertConnection( { connection } )
        const { host, candidates } = DomainName.parse( { input: domain } )

        const { hit } = await candidates
            .reduce( ( promise, candidate ) => promise.then( async ( found ) => {
                if( found.hit !== null ) { return found }
                const { rows } = await CcGraphQuery.#read( {
                    connection,
                    sql: `SELECT ${DOMAIN_COLUMNS} FROM domains d WHERE d.rev = $1`,
                    values: [ candidate.rev ]
                } )
                const next = rows.length === 0 ? found : { hit: rows[ 0 ] }

                return next
            } ), Promise.resolve( { hit: null } ) )

        if( hit === null ) {
            return { found: false, input: domain, host, tried: candidates.map( ( candidate ) => candidate.domain ) }
        }
        const { record } = CcGraphQuery.#toRecord( { row: hit } )

        return { found: true, input: domain, host, domain: record.domain, id: Number( hit.id ), record }
    }


    static async domainInfo( { connection, domain } ) {
        const resolved = await CcGraphQuery.resolve( { connection, domain } )

        return resolved
    }


    static async backlinks( { connection, domain, tld, sortBy, limit, offset } ) {
        const result = await CcGraphQuery.#neighbours( { connection, domain, tld, sortBy, limit, offset, direction: 'in' } )

        return result
    }


    static async outlinks( { connection, domain, tld, sortBy, limit, offset } ) {
        const result = await CcGraphQuery.#neighbours( { connection, domain, tld, sortBy, limit, offset, direction: 'out' } )

        return result
    }


    // Domains that link to at least `minShared` of the given domains, optionally
    // without those that already link to `excludeDomain` (the classic link gap:
    // who links to my competitors but not to me).
    static async sharedBacklinks( { connection, domains, excludeDomain, minShared, tld, limit, offset } ) {
        CcGraphQuery.#assertConnection( { connection } )
        if( !Array.isArray( domains ) || domains.length < 2 || domains.length > MAX_TARGETS ) {
            throw new Error( `CC-QUERY-004: domains must be a list of 2..${MAX_TARGETS} domains` )
        }
        if( !Number.isInteger( minShared ) || minShared < 1 || minShared > domains.length ) {
            throw new Error( `CC-QUERY-005: minShared must be an integer 1..${domains.length} (number of given domains)` )
        }
        CcGraphQuery.#assertPage( { limit, offset } )

        const resolvedTargets = await domains
            .reduce( ( promise, item ) => promise.then( async ( list ) => {
                const resolved = await CcGraphQuery.resolve( { connection, domain: item } )

                const next = list.concat( [ resolved ] )

                return next
            } ), Promise.resolve( [] ) )
        const missing = resolvedTargets
            .filter( ( target ) => target.found === false )
            .map( ( target ) => target.input )
        if( missing.length > 0 ) {
            return { found: false, missing, results: [], total: 0 }
        }
        const exclude = excludeDomain === undefined || excludeDomain === null || excludeDomain === ''
            ? null
            : await CcGraphQuery.resolve( { connection, domain: excludeDomain } )
        if( exclude !== null && exclude.found === false ) {
            return { found: false, missing: [ excludeDomain ], results: [], total: 0 }
        }

        const targetIds = Array.from( new Set( resolvedTargets.map( ( target ) => target.id ) ) )
        const { clause: tldClause } = CcGraphQuery.#tldClause( { tld, column: 'd.rev' } )
        const unions = targetIds
            .map( ( id ) => {
                const part = `SELECT from_id, to_id FROM links_in WHERE to_id = ${id}`

                return part
            } )
            .join( '\n    UNION ALL\n    ' )
        const excludeClause = exclude === null
            ? ''
            : `AND NOT EXISTS ( SELECT 1 FROM links_in x WHERE x.to_id = ${exclude.id} AND x.from_id = h.from_id ) AND h.from_id <> ${exclude.id}`
        const sql = `WITH hits AS (
    SELECT from_id, count( * ) AS shared, list( to_id ORDER BY to_id ) AS linked
    FROM ( ${unions} )
    GROUP BY from_id
    HAVING count( * ) >= ${minShared}
)
SELECT ${DOMAIN_COLUMNS}, h.shared, h.linked, count( * ) OVER () AS total
FROM hits h JOIN domains d ON d.id = h.from_id
WHERE true ${excludeClause} ${tldClause}
ORDER BY h.shared DESC, ${SORTS.harmonic}
LIMIT ${limit} OFFSET ${offset}`
        const { rows } = await CcGraphQuery.#read( { connection, sql, values: [] } )
        const nameById = resolvedTargets
            .reduce( ( map, target ) => {
                map[ target.id ] = target.domain

                return map
            }, {} )
        const results = rows
            .map( ( row ) => {
                const { record } = CcGraphQuery.#toRecord( { row } )
                const linkedTo = ( row.linked || [] ).map( ( id ) => nameById[ Number( id ) ] )

                const item = Object.assign( {}, record, { shared: Number( row.shared ), linksTo: linkedTo } )

                return item
            } )
        const total = rows.length === 0 ? 0 : Number( rows[ 0 ].total )

        return {
            found: true,
            targets: resolvedTargets.map( ( target ) => target.domain ),
            excluded: exclude === null ? null : exclude.domain,
            minShared,
            total,
            results
        }
    }


    // Co-citation: domains that are linked from the same sources as the given
    // domain. score = shared / ( linking domains of the candidate ^ 0.2 ): the
    // overlap counts most, a mild size penalty keeps pages linked from almost
    // everywhere from winning by size alone. Sources with more than
    // `maxSourceOutDegree` outgoing links (directories, link farms) are left out,
    // and so are candidates with more than `maxCandidateLinkingDomains` linking
    // domains (global platforms such as social networks and search engines).
    // At most `maxSources` sources are used, the highest ranked first.
    static async similarDomains( { connection, domain, minShared, maxSourceOutDegree, maxCandidateLinkingDomains, maxSources, tld, limit } ) {
        CcGraphQuery.#assertConnection( { connection } )
        if( !Number.isInteger( minShared ) || minShared < 1 ) {
            throw new Error( 'CC-QUERY-005: minShared must be an integer >= 1' )
        }
        if( !Number.isInteger( maxSourceOutDegree ) || maxSourceOutDegree < 1 ) {
            throw new Error( 'CC-QUERY-006: maxSourceOutDegree must be an integer >= 1' )
        }
        if( !Number.isInteger( maxCandidateLinkingDomains ) || maxCandidateLinkingDomains < 1 ) {
            throw new Error( 'CC-QUERY-008: maxCandidateLinkingDomains must be an integer >= 1' )
        }
        if( !Number.isInteger( maxSources ) || maxSources < 1 || maxSources > MAX_SOURCES ) {
            throw new Error( `CC-QUERY-007: maxSources must be an integer 1..${MAX_SOURCES}` )
        }
        CcGraphQuery.#assertPage( { limit, offset: 0 } )

        const target = await CcGraphQuery.resolve( { connection, domain } )
        if( target.found === false ) {
            return Object.assign( {}, target, { sourcesUsed: 0, sourcesTotal: 0, results: [] } )
        }
        const { clause: tldClause } = CcGraphQuery.#tldClause( { tld, column: 'd.rev' } )
        const sourcesSql = `SELECT l.from_id AS id, count( * ) OVER () AS total
FROM links_in l JOIN domains s ON s.id = l.from_id
WHERE l.to_id = ${target.id} AND s.out_degree <= ${maxSourceOutDegree}
ORDER BY s.hc_pos ASC NULLS LAST, s.id ASC
LIMIT ${maxSources}`
        const { rows: sourceRows } = await CcGraphQuery.#read( { connection, sql: sourcesSql, values: [] } )
        if( sourceRows.length === 0 ) {
            return { found: true, domain: target.domain, sourcesUsed: 0, sourcesTotal: 0, results: [] }
        }
        const sourceIds = sourceRows
            .map( ( row ) => Number( row.id ) )
            .sort( ( a, b ) => a - b )
        const sourcesTotal = Number( sourceRows[ 0 ].total )
        // links is sorted by from_id: an IN list of source ids reads only their blocks.
        const sql = `WITH co AS (
    SELECT to_id AS id, count( * ) AS shared
    FROM links
    WHERE from_id IN ( ${sourceIds.join( ', ' )} ) AND to_id <> ${target.id}
    GROUP BY to_id
    HAVING count( * ) >= ${minShared}
)
SELECT ${DOMAIN_COLUMNS}, co.shared,
    co.shared / pow( greatest( d.in_degree, 1 )::DOUBLE, ${SIMILARITY_EXPONENT} ) AS score
FROM co JOIN domains d ON d.id = co.id
WHERE d.in_degree <= ${maxCandidateLinkingDomains} ${tldClause}
ORDER BY score DESC, co.shared DESC, d.id ASC
LIMIT ${limit}`
        const { rows } = await CcGraphQuery.#read( { connection, sql, values: [] } )
        const results = rows
            .map( ( row ) => {
                const { record } = CcGraphQuery.#toRecord( { row } )
                const score = Number( Number( row.score ).toFixed( 6 ) )
                const item = Object.assign( {}, record, { shared: Number( row.shared ), score } )

                return item
            } )

        return { found: true, domain: target.domain, sourcesUsed: sourceIds.length, sourcesTotal, results }
    }


    static async topDomains( { connection, tld, sortBy, limit, offset } ) {
        CcGraphQuery.#assertConnection( { connection } )
        CcGraphQuery.#assertSort( { sortBy } )
        CcGraphQuery.#assertPage( { limit, offset } )
        const { clause: tldClause } = CcGraphQuery.#tldClause( { tld, column: 'd.rev' } )
        const sql = `SELECT ${DOMAIN_COLUMNS}
FROM domains d
WHERE true ${tldClause}
ORDER BY ${SORTS[ sortBy ]}
LIMIT ${limit} OFFSET ${offset}`
        const { rows } = await CcGraphQuery.#read( { connection, sql, values: [] } )
        const results = rows.map( ( row ) => CcGraphQuery.#toRecord( { row } ).record )

        return { tld: tld === undefined || tld === null || tld === '' ? null : tld, sortBy, results }
    }


    static async searchDomains( { connection, contains, tld, sortBy, limit, offset } ) {
        CcGraphQuery.#assertConnection( { connection } )
        CcGraphQuery.#assertSort( { sortBy } )
        CcGraphQuery.#assertPage( { limit, offset } )
        const { word } = DomainName.checkWord( { word: contains } )
        const { clause: tldClause } = CcGraphQuery.#tldClause( { tld, column: 'd.rev' } )
        const sql = `SELECT ${DOMAIN_COLUMNS}, count( * ) OVER () AS total
FROM domains d
WHERE contains( d.rev, $1 ) ${tldClause}
ORDER BY ${SORTS[ sortBy ]}
LIMIT ${limit} OFFSET ${offset}`
        const { rows } = await CcGraphQuery.#read( { connection, sql, values: [ word ] } )
        const results = rows.map( ( row ) => CcGraphQuery.#toRecord( { row } ).record )
        const total = rows.length === 0 ? 0 : Number( rows[ 0 ].total )

        return { contains: word, sortBy, total, results }
    }


    static async meta( { connection } ) {
        CcGraphQuery.#assertConnection( { connection } )
        const { rows } = await CcGraphQuery.#read( { connection, sql: 'SELECT key, value FROM meta ORDER BY key', values: [] } )
        const meta = rows
            .reduce( ( map, row ) => {
                map[ row.key ] = row.value

                return map
            }, {} )

        return { meta }
    }


    static async #neighbours( { connection, domain, tld, sortBy, limit, offset, direction } ) {
        CcGraphQuery.#assertConnection( { connection } )
        CcGraphQuery.#assertSort( { sortBy } )
        CcGraphQuery.#assertPage( { limit, offset } )
        const { clause: tldClause } = CcGraphQuery.#tldClause( { tld, column: 'd.rev' } )
        const target = await CcGraphQuery.resolve( { connection, domain } )
        if( target.found === false ) {
            return Object.assign( {}, target, { total: 0, results: [] } )
        }
        const { table, key, other } = direction === 'in'
            ? { table: 'links_in', key: 'to_id', other: 'from_id' }
            : { table: 'links', key: 'from_id', other: 'to_id' }
        const sql = `SELECT ${DOMAIN_COLUMNS}, count( * ) OVER () AS total
FROM ( SELECT ${other} AS id FROM ${table} WHERE ${key} = ${target.id} ) n
JOIN domains d ON d.id = n.id
WHERE true ${tldClause}
ORDER BY ${SORTS[ sortBy ]}
LIMIT ${limit} OFFSET ${offset}`
        const { rows } = await CcGraphQuery.#read( { connection, sql, values: [] } )
        const results = rows.map( ( row ) => CcGraphQuery.#toRecord( { row } ).record )
        const total = rows.length === 0
            ? ( tldClause === '' ? CcGraphQuery.#degree( { record: target.record, direction } ) : 0 )
            : Number( rows[ 0 ].total )

        return { found: true, domain: target.domain, direction, total, sortBy, results }
    }


    static #degree( { record, direction } ) {
        const degree = direction === 'in' ? record.linkingDomains : record.linkedDomains

        return degree
    }


    static #toRecord( { row } ) {
        const { domain } = DomainName.fromRev( { rev: row.rev } )
        const numberOrNull = ( value ) => value === null || value === undefined ? null : Number( value )
        const record = {
            domain,
            id: Number( row.id ),
            hosts: Number( row.hosts ),
            harmonicRank: numberOrNull( row.hc_pos ),
            harmonicValue: numberOrNull( row.hc_val ),
            pagerankRank: numberOrNull( row.pr_pos ),
            pagerankValue: numberOrNull( row.pr_val ),
            linkingDomains: Number( row.in_degree ),
            linkedDomains: Number( row.out_degree )
        }

        return { record }
    }


    static #tldClause( { tld, column } ) {
        if( tld === undefined || tld === null || tld === '' ) {
            return { clause: '' }
        }
        const { lower, upper } = DomainName.tldRange( { tld } )
        const clause = `AND ${column} >= '${lower}' AND ${column} < '${upper}'`

        return { clause }
    }


    static async #read( { connection, sql, values } ) {
        const reader = values !== undefined && values.length > 0
            ? await connection.runAndReadAll( sql, values )
            : await connection.runAndReadAll( sql )
        const rows = reader.getRowObjectsJson()

        return { rows }
    }


    static #assertSort( { sortBy } ) {
        if( SORTS[ sortBy ] === undefined ) {
            throw new Error( `CC-QUERY-002: sortBy must be one of ${Object.keys( SORTS ).join( ', ' )}` )
        }
    }


    static #assertPage( { limit, offset } ) {
        if( !Number.isInteger( limit ) || limit < 1 || limit > MAX_LIMIT ) {
            throw new Error( `CC-QUERY-003: limit must be an integer 1..${MAX_LIMIT}` )
        }
        if( !Number.isInteger( offset ) || offset < 0 || offset > MAX_OFFSET ) {
            throw new Error( `CC-QUERY-003: offset must be an integer 0..${MAX_OFFSET}` )
        }
    }


    static #assertConnection( { connection } ) {
        if( connection === undefined || connection === null || typeof connection.runAndReadAll !== 'function' ) {
            throw new Error( 'CC-QUERY-001: connection must be an open DuckDB connection (runAndReadAll)' )
        }
    }
}
