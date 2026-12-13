//
// CcGraphConverter
// ----------------
// Builds the local domain graph `cc-domain.duckdb` from the three files of a
// Common Crawl web graph release (domain level):
//
//   <release>-domain-vertices.txt.gz   id <TAB> reversed domain <TAB> number of hosts
//   <release>-domain-edges.txt.gz      from id <TAB> to id   (sorted by from id)
//   <release>-domain-ranks.txt.gz      harmonic centrality + PageRank per domain
//
// Tables of the finished database:
//
//   domains   one row per domain, stored in id order (= sorted by reversed name,
//             so a lookup by name or by ending prunes by zonemap), with both
//             ranks and the number of linking / linked domains
//   links     from_id -> to_id, sorted by from_id   (outgoing links of a domain)
//   links_in  to_id <- from_id, sorted by to_id     (incoming links, backlinks)
//   meta      release, data date, build date, counts, source, terms
//
// Memory stays bounded on a small machine: the raw text is staged once into a
// separate stage database, and every large join or sort runs per id range
// ("chunk"). Every step is recorded in `build_steps`; a build that stops is
// resumed by running it again, and a chunk runs in one transaction, so it is
// either complete or absent.
//

const MAX_CHUNKS = 1024
const IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/
const RELEASE_PATTERN = /^[a-z0-9-]+$/
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const RANKS_HEADER = '#harmonicc_pos'
const SOURCE_BASE = 'https://data.commoncrawl.org/projects/hyperlinkgraph'
const TERMS = 'https://commoncrawl.org/terms-of-use'
const CSV_OPTIONS = "delim = '\\t', header = false, quote = '', escape = '', auto_detect = false"


export class CcGraphConverter {
    static async build( { connection, stageCatalog, files, release, dataDate, domainChunks, linkChunks, onStep } ) {
        CcGraphConverter.#assertBuildInput( { connection, stageCatalog, files, release, dataDate, domainChunks, linkChunks, onStep } )

        const { done } = await CcGraphConverter.#prepare( { connection, release, domainChunks, linkChunks } )
        const runStep = CcGraphConverter.#stepRunner( { connection, done, onStep } )

        await runStep( { label: 'stage-vertices', sqls: [ CcGraphConverter.stageVerticesSql( { stageCatalog, file: files.vertices } ).sql ] } )
        if( !done.has( 'stage-ranks' ) ) {
            await CcGraphConverter.#checkRanksHeader( { connection, file: files.ranks } )
        }
        await runStep( { label: 'stage-ranks', sqls: [ CcGraphConverter.stageRanksSql( { stageCatalog, file: files.ranks } ).sql ] } )
        await runStep( { label: 'links', sqls: CcGraphConverter.linksSql( { file: files.edges } ).sqls } )

        const { idMin, idMax, vertexCount } = await CcGraphConverter.#vertexBounds( { connection, stageCatalog } )

        const { ranges: linkRanges } = CcGraphConverter.chunkRanges( { idMin, idMax, chunks: linkChunks } )
        await connection.run( 'CREATE TABLE IF NOT EXISTS links_in ( to_id UINTEGER, from_id UINTEGER )' )
        await linkRanges
            .reduce( ( promise, range ) => promise.then( async () => {
                const { label, sql } = CcGraphConverter.linksInChunkSql( { range } )
                await runStep( { label, sqls: [ sql ], transaction: true } )
            } ), Promise.resolve() )

        const { ranges: domainRanges } = CcGraphConverter.chunkRanges( { idMin, idMax, chunks: domainChunks } )
        await connection.run( CcGraphConverter.domainsTableSql().sql )
        const pendingDomainRanges = domainRanges
            .filter( ( range ) => !done.has( CcGraphConverter.chunkLabel( { prefix: 'domains', index: range.index } ).label ) )
        const { bounds } = pendingDomainRanges.length === 0
            ? { bounds: {} }
            : await CcGraphConverter.#revBounds( { connection, stageCatalog, idMin, ranges: domainRanges } )
        await domainRanges
            .reduce( ( promise, range ) => promise.then( async () => {
                const { label } = CcGraphConverter.chunkLabel( { prefix: 'domains', index: range.index } )
                if( done.has( label ) ) {
                    await runStep( { label, sqls: [] } )
                    return
                }
                const { lo, hi } = bounds[ range.index ]
                const { sql } = CcGraphConverter.domainsChunkSql( { stageCatalog, range, lo, hi } )
                await runStep( { label, sqls: [ sql ], transaction: true } )
            } ), Promise.resolve() )

        const { summary } = await CcGraphConverter.#verify( { connection, stageCatalog, vertexCount } )
        const { sqls: finishSqls } = CcGraphConverter.finishSql( { release, dataDate, summary } )
        await runStep( { label: 'finish', sqls: finishSqls } )
        await connection.run( 'CHECKPOINT' )

        return { summary }
    }


    static stageVerticesSql( { stageCatalog, file } ) {
        const sql = `CREATE OR REPLACE TABLE ${stageCatalog}.vertices AS
SELECT id, rev, hosts
FROM read_csv( ${CcGraphConverter.#quote( { value: file } )}, ${CSV_OPTIONS},
    columns = { 'id': 'UINTEGER', 'rev': 'VARCHAR', 'hosts': 'UINTEGER' } )`

        return { sql }
    }


    static stageRanksSql( { stageCatalog, file } ) {
        const sql = `CREATE OR REPLACE TABLE ${stageCatalog}.ranks AS
SELECT rev, hc_pos, hc_val, pr_pos, pr_val
FROM read_csv( ${CcGraphConverter.#quote( { value: file } )}, ${CSV_OPTIONS}, skip = 1,
    columns = { 'hc_pos': 'UINTEGER', 'hc_val': 'DOUBLE', 'pr_pos': 'UINTEGER', 'pr_val': 'DOUBLE', 'rev': 'VARCHAR', 'hosts': 'UINTEGER' } )`

        return { sql }
    }


    static linksSql( { file } ) {
        const sqls = [
            'CREATE OR REPLACE TABLE links ( from_id UINTEGER, to_id UINTEGER )',
            `INSERT INTO links
SELECT from_id, to_id
FROM read_csv( ${CcGraphConverter.#quote( { value: file } )}, ${CSV_OPTIONS},
    columns = { 'from_id': 'UINTEGER', 'to_id': 'UINTEGER' } )`
        ]

        return { sqls }
    }


    static linksInChunkSql( { range } ) {
        const { index, from, to } = range
        const { label } = CcGraphConverter.chunkLabel( { prefix: 'links-in', index } )
        const sql = `INSERT INTO links_in
SELECT to_id, from_id FROM links
WHERE to_id >= ${from} AND to_id < ${to}
ORDER BY to_id, from_id`

        return { label, sql }
    }


    static domainsTableSql() {
        const sql = `CREATE TABLE IF NOT EXISTS domains (
    id UINTEGER, rev VARCHAR, hosts UINTEGER,
    hc_pos UINTEGER, hc_val DOUBLE, pr_pos UINTEGER, pr_val DOUBLE,
    out_degree UINTEGER, in_degree UINTEGER
)`

        return { sql }
    }


    // lo/hi are the smallest and largest reversed name of the chunk. Every rank
    // row of a domain in the chunk lies inside [lo, hi], so the join is complete
    // whatever the file order; the range only keeps the hash table small.
    static domainsChunkSql( { stageCatalog, range, lo, hi } ) {
        const { from, to } = range
        const loText = CcGraphConverter.#quote( { value: lo } )
        const hiText = CcGraphConverter.#quote( { value: hi } )
        const sql = `INSERT INTO domains
SELECT v.id, v.rev, v.hosts, r.hc_pos, r.hc_val, r.pr_pos, r.pr_val,
    coalesce( o.n, 0 )::UINTEGER AS out_degree, coalesce( i.n, 0 )::UINTEGER AS in_degree
FROM ( SELECT id, rev, hosts FROM ${stageCatalog}.vertices WHERE id >= ${from} AND id < ${to} ) v
LEFT JOIN ( SELECT rev, hc_pos, hc_val, pr_pos, pr_val FROM ${stageCatalog}.ranks WHERE rev >= ${loText} AND rev <= ${hiText} ) r ON r.rev = v.rev
LEFT JOIN ( SELECT from_id AS id, count( * ) AS n FROM links WHERE from_id >= ${from} AND from_id < ${to} GROUP BY from_id ) o ON o.id = v.id
LEFT JOIN ( SELECT to_id AS id, count( * ) AS n FROM links_in WHERE to_id >= ${from} AND to_id < ${to} GROUP BY to_id ) i ON i.id = v.id
ORDER BY v.id`

        return { sql }
    }


    static finishSql( { release, dataDate, summary } ) {
        const rows = [
            [ 'release', release ],
            [ 'dataDate', dataDate ],
            [ 'domains', String( summary.domains ) ],
            [ 'rankedDomains', String( summary.ranked ) ],
            [ 'links', String( summary.links ) ],
            [ 'source', `${SOURCE_BASE}/${release}/domain/` ],
            [ 'terms', TERMS ],
            [ 'note', 'domain names are stored reversed (com.example); use domain_name( rev ) and domain_rev( name )' ]
        ]
        const values = rows
            .map( ( [ key, value ] ) => {
                const row = `( ${CcGraphConverter.#quote( { value: key } )}, ${CcGraphConverter.#quote( { value } )} )`

                return row
            } )
            .join( ',\n    ' )
        const sqls = [
            'CREATE OR REPLACE TABLE meta ( key VARCHAR, value VARCHAR )',
            `INSERT INTO meta VALUES\n    ${values},\n    ( 'buildDate', strftime( current_date, '%Y-%m-%d' ) )`,
            "CREATE OR REPLACE MACRO domain_name( rev ) AS array_to_string( list_reverse( string_split( rev, '.' ) ), '.' )",
            "CREATE OR REPLACE MACRO domain_rev( name ) AS array_to_string( list_reverse( string_split( lower( name ), '.' ) ), '.' )"
        ]

        return { sqls }
    }


    static chunkRanges( { idMin, idMax, chunks } ) {
        if( !Number.isInteger( idMin ) || !Number.isInteger( idMax ) || idMax < idMin ) {
            throw new Error( `CC-BUILD-006: id range is empty or invalid (min ${idMin}, max ${idMax})` )
        }
        const size = Math.ceil( ( idMax - idMin + 1 ) / chunks )
        const ranges = Array
            .from( { length: chunks }, ( _, index ) => {
                const from = idMin + index * size
                const to = Math.min( idMin + ( index + 1 ) * size, idMax + 1 )

                return { index, from, to }
            } )
            .filter( ( range ) => range.from < range.to )

        return { ranges, size }
    }


    static chunkLabel( { prefix, index } ) {
        const label = `${prefix}-${String( index ).padStart( 4, '0' )}`

        return { label }
    }


    static async #prepare( { connection, release, domainChunks, linkChunks } ) {
        await connection.run( 'CREATE TABLE IF NOT EXISTS build_info ( release VARCHAR, domain_chunks INTEGER, link_chunks INTEGER )' )
        await connection.run( 'CREATE TABLE IF NOT EXISTS build_steps ( label VARCHAR, seconds INTEGER, finished_at TIMESTAMP )' )
        const { rows: infos } = await CcGraphConverter.#read( { connection, sql: 'SELECT release, domain_chunks, link_chunks FROM build_info' } )
        if( infos.length === 0 ) {
            await connection.run( `INSERT INTO build_info VALUES ( ${CcGraphConverter.#quote( { value: release } )}, ${domainChunks}, ${linkChunks} )` )
        } else {
            const [ info ] = infos
            const same = info.release === release && Number( info.domain_chunks ) === domainChunks && Number( info.link_chunks ) === linkChunks
            if( !same ) {
                throw new Error( `CC-BUILD-008: this unfinished build belongs to release ${info.release} with ${info.domain_chunks}/${info.link_chunks} chunks, not ${release} with ${domainChunks}/${linkChunks}; continue with the same values or move the .building file away` )
            }
        }
        const { rows: steps } = await CcGraphConverter.#read( { connection, sql: 'SELECT label FROM build_steps' } )
        const done = new Set( steps.map( ( step ) => step.label ) )

        return { done }
    }


    static #stepRunner( { connection, done, onStep } ) {
        const runStep = async ( { label, sqls, transaction = false } ) => {
            if( done.has( label ) ) {
                onStep( { label, skipped: true, seconds: 0 } )
                return
            }
            const started = Date.now()
            const record = `INSERT INTO build_steps VALUES ( '${label}', {seconds}, current_timestamp )`
            const runAll = async () => {
                await sqls
                    .reduce( ( promise, sql ) => promise.then( () => connection.run( sql ) ), Promise.resolve() )
                const seconds = Math.round( ( Date.now() - started ) / 1000 )
                await connection.run( record.replace( '{seconds}', String( seconds ) ) )

                return { seconds }
            }
            if( transaction === false ) {
                const { seconds } = await runAll()
                done.add( label )
                onStep( { label, skipped: false, seconds } )
                return
            }
            await connection.run( 'BEGIN TRANSACTION' )
            const outcome = await runAll()
                .then( ( result ) => ( { result } ) )
                .catch( ( error ) => ( { error } ) )
            if( outcome.error !== undefined ) {
                await connection.run( 'ROLLBACK' )
                throw outcome.error
            }
            await connection.run( 'COMMIT' )
            done.add( label )
            onStep( { label, skipped: false, seconds: outcome.result.seconds } )
        }

        return runStep
    }


    static async #checkRanksHeader( { connection, file } ) {
        const sql = `SELECT c0 FROM read_csv( ${CcGraphConverter.#quote( { value: file } )}, ${CSV_OPTIONS},
    columns = { 'c0': 'VARCHAR', 'c1': 'VARCHAR', 'c2': 'VARCHAR', 'c3': 'VARCHAR', 'c4': 'VARCHAR', 'c5': 'VARCHAR' } ) LIMIT 1`
        const { rows } = await CcGraphConverter.#read( { connection, sql } )
        const first = rows.length === 0 ? '' : String( rows[ 0 ].c0 )
        if( !first.startsWith( RANKS_HEADER ) ) {
            throw new Error( `CC-BUILD-007: ranks file does not start with the header "${RANKS_HEADER} ..." (found "${first.slice( 0, 40 )}"); the file format changed` )
        }
    }


    static async #vertexBounds( { connection, stageCatalog } ) {
        const sql = `SELECT count( * ) AS n, min( id ) AS lo, max( id ) AS hi FROM ${stageCatalog}.vertices`
        const { rows } = await CcGraphConverter.#read( { connection, sql } )
        const [ row ] = rows
        const vertexCount = Number( row.n )
        if( vertexCount === 0 ) {
            throw new Error( 'CC-BUILD-009: the vertices file produced no rows' )
        }

        return { idMin: Number( row.lo ), idMax: Number( row.hi ), vertexCount }
    }


    static async #revBounds( { connection, stageCatalog, idMin, ranges } ) {
        const [ first ] = ranges
        const size = first.to - first.from
        const sql = `SELECT ( id - ${idMin} ) // ${size} AS chunk, min( rev ) AS lo, max( rev ) AS hi
FROM ${stageCatalog}.vertices GROUP BY 1 ORDER BY 1`
        const { rows } = await CcGraphConverter.#read( { connection, sql } )
        const bounds = rows
            .reduce( ( map, row ) => {
                map[ Number( row.chunk ) ] = { lo: row.lo, hi: row.hi }

                return map
            }, {} )

        return { bounds }
    }


    static async #verify( { connection, stageCatalog, vertexCount } ) {
        const sql = `SELECT
    ( SELECT count( * ) FROM domains ) AS domains,
    ( SELECT count( * ) FROM domains WHERE hc_pos IS NOT NULL ) AS ranked,
    ( SELECT count( * ) FROM ${stageCatalog}.ranks ) AS ranks,
    ( SELECT count( * ) FROM links ) AS links,
    ( SELECT count( * ) FROM links_in ) AS links_in,
    ( SELECT sum( out_degree ) FROM domains ) AS out_sum,
    ( SELECT sum( in_degree ) FROM domains ) AS in_sum`
        const { rows } = await CcGraphConverter.#read( { connection, sql } )
        const [ row ] = rows
        const summary = Object
            .entries( row )
            .reduce( ( map, [ key, value ] ) => {
                map[ key ] = Number( value )

                return map
            }, {} )
        const problems = [
            [ summary.domains === vertexCount, `domains ${summary.domains} != vertices ${vertexCount}` ],
            [ summary.ranked === summary.ranks, `ranked domains ${summary.ranked} != rank rows ${summary.ranks}` ],
            [ summary.links_in === summary.links, `links_in ${summary.links_in} != links ${summary.links}` ],
            [ summary.out_sum === summary.links, `sum of out_degree ${summary.out_sum} != links ${summary.links}` ],
            [ summary.in_sum === summary.links, `sum of in_degree ${summary.in_sum} != links ${summary.links}` ]
        ]
            .filter( ( [ ok ] ) => ok === false )
            .map( ( [ , text ] ) => text )
        if( problems.length > 0 ) {
            throw new Error( `CC-BUILD-010: the built tables do not add up: ${problems.join( '; ' )}` )
        }

        return { summary }
    }


    static async #read( { connection, sql } ) {
        const reader = await connection.runAndReadAll( sql )
        const rows = reader.getRowObjectsJson()

        return { rows }
    }


    static #quote( { value } ) {
        const text = `'${String( value ).replaceAll( "'", "''" )}'`

        return text
    }


    static #assertBuildInput( { connection, stageCatalog, files, release, dataDate, domainChunks, linkChunks, onStep } ) {
        if( connection === undefined || connection === null || typeof connection.run !== 'function' || typeof connection.runAndReadAll !== 'function' ) {
            throw new Error( 'CC-BUILD-001: connection must be an open DuckDB connection (run, runAndReadAll)' )
        }
        if( typeof stageCatalog !== 'string' || !IDENTIFIER_PATTERN.test( stageCatalog ) ) {
            throw new Error( 'CC-BUILD-002: stageCatalog must be the alias of an attached stage database, e.g. "stage"' )
        }
        const fileNames = [ 'vertices', 'edges', 'ranks' ]
        const filesValid = files !== null && typeof files === 'object' && fileNames
            .every( ( name ) => typeof files[ name ] === 'string' && files[ name ].length > 0 )
        if( !filesValid ) {
            throw new Error( `CC-BUILD-003: files must name the ${fileNames.join( ', ' )} file paths` )
        }
        if( typeof release !== 'string' || !RELEASE_PATTERN.test( release ) ) {
            throw new Error( 'CC-BUILD-004: release must be a release name such as "cc-main-2026-sep-oct-nov"' )
        }
        if( typeof dataDate !== 'string' || !DATE_PATTERN.test( dataDate ) ) {
            throw new Error( 'CC-BUILD-004: dataDate must be a date YYYY-MM-DD (when Common Crawl published the files)' )
        }
        const chunksValid = [ domainChunks, linkChunks ]
            .every( ( value ) => Number.isInteger( value ) && value >= 1 && value <= MAX_CHUNKS )
        if( !chunksValid ) {
            throw new Error( `CC-BUILD-005: domainChunks and linkChunks must be integers 1..${MAX_CHUNKS} (e.g. 32 for a full release)` )
        }
        if( typeof onStep !== 'function' ) {
            throw new Error( 'CC-BUILD-011: onStep must be a function ( { label, skipped, seconds } ) => {} (progress report)' )
        }
    }
}
