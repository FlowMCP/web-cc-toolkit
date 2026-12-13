// A stand-in for a DuckDB connection: records every SQL statement and answers
// reads from a list of [ pattern, rows ] rules (first matching pattern wins).

const createFakeConnection = ( { rules = [], failOn = null } = {} ) => {
    const statements = []
    const answer = ( { sql } ) => {
        const rule = rules.find( ( [ pattern ] ) => pattern.test( sql ) )
        const rows = rule === undefined ? [] : ( typeof rule[ 1 ] === 'function' ? rule[ 1 ]( { sql } ) : rule[ 1 ] )

        return { getRowObjectsJson: () => rows }
    }
    const guard = ( { sql } ) => {
        if( failOn !== null && failOn.test( sql ) ) {
            throw new Error( `fake failure for: ${sql.slice( 0, 40 )}` )
        }
    }
    const connection = {
        statements,
        run: async ( sql ) => {
            statements.push( { sql, values: undefined } )
            guard( { sql } )
        },
        runAndReadAll: async ( sql, values ) => {
            statements.push( { sql, values } )
            guard( { sql } )

            return answer( { sql } )
        }
    }

    return connection
}


// Rows in the shape the domains table returns them.
const domainRow = ( { id, rev, hosts = 1, hcPos = null, hcVal = null, prPos = null, prVal = null, out = 0, inDegree = 0, extra = {} } ) => {
    const row = Object.assign( {
        id, rev, hosts, hc_pos: hcPos, hc_val: hcVal, pr_pos: prPos, pr_val: prVal, out_degree: out, in_degree: inDegree
    }, extra )

    return row
}


export { createFakeConnection, domainRow }
