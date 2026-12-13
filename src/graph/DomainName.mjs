//
// DomainName
// ----------
// Common Crawl stores every domain reversed ("example.com" -> "com.example"),
// which keeps all domains of one ending next to each other in sorted order.
// This class turns user input (a domain, a host or a full URL) into the
// reversed names to look up, and reversed names back into readable ones.
//

const TLD_PATTERN = /^[a-z0-9-]{1,63}$/
const WORD_PATTERN = /^[a-z0-9-]{2,63}$/
const MAX_INPUT_LENGTH = 2048
const IP_PATTERN = /^[0-9.]+$/


export class DomainName {
    static parse( { input } ) {
        if( typeof input !== 'string' || input.trim().length === 0 ) {
            throw new Error( 'CC-DOMAIN-001: domain must be a non-empty string (a domain, a host or a URL)' )
        }
        if( input.length > MAX_INPUT_LENGTH ) {
            throw new Error( `CC-DOMAIN-002: domain is longer than ${MAX_INPUT_LENGTH} characters` )
        }

        const { host } = DomainName.#toHost( { input: input.trim() } )
        const labels = host.split( '.' )
        const hasEmptyLabel = labels.some( ( label ) => label.length === 0 )
        if( labels.length < 2 || hasEmptyLabel || IP_PATTERN.test( host ) ) {
            throw new Error( `CC-DOMAIN-003: "${input}" holds no domain name (expected e.g. "example.com")` )
        }

        // Longest name first: www.shop.example.co.uk, shop.example.co.uk, example.co.uk, co.uk
        const candidates = labels
            .slice( 0, labels.length - 1 )
            .map( ( label, index ) => {
                const domain = labels.slice( index ).join( '.' )
                const { rev } = DomainName.toRev( { domain } )

                return { domain, rev }
            } )

        return { host, candidates }
    }


    static toRev( { domain } ) {
        const rev = domain
            .split( '.' )
            .reverse()
            .join( '.' )

        return { rev }
    }


    static fromRev( { rev } ) {
        const domain = rev
            .split( '.' )
            .reverse()
            .join( '.' )

        return { domain }
    }


    // All reversed names of one ending start with "<tld>." and sort below "<tld>/"
    // ('/' is the character right after '.'), so one range covers the ending.
    static tldRange( { tld } ) {
        if( typeof tld !== 'string' ) {
            throw new Error( 'CC-DOMAIN-005: tld must be a string such as "de" or "com"' )
        }
        const clean = tld.trim().toLowerCase().replace( /^\./, '' )
        if( !TLD_PATTERN.test( clean ) ) {
            throw new Error( `CC-DOMAIN-005: tld "${tld}" is not a domain ending such as "de", "com" or "xn--p1ai"` )
        }

        return { tld: clean, lower: `${clean}.`, upper: `${clean}/` }
    }


    static checkWord( { word } ) {
        if( typeof word !== 'string' ) {
            throw new Error( 'CC-DOMAIN-006: contains must be a string of 2..63 letters, digits or hyphens' )
        }
        const clean = word.trim().toLowerCase()
        if( !WORD_PATTERN.test( clean ) ) {
            throw new Error( `CC-DOMAIN-006: contains "${word}" must be 2..63 letters, digits or hyphens (no dots, no spaces)` )
        }

        return { word: clean }
    }


    static #toHost( { input } ) {
        const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test( input ) ? input : `http://${input}`
        const parsed = ( () => {
            try {
                return { url: new URL( withScheme ) }
            } catch( error ) {
                return { failure: error.message }
            }
        } )()
        if( parsed.failure !== undefined ) {
            throw new Error( `CC-DOMAIN-004: "${input}" is not a domain, host or URL (${parsed.failure})` )
        }
        // URL lower-cases the host and turns international names into punycode,
        // which is the form Common Crawl stores.
        const host = parsed.url.hostname.replace( /\.$/, '' )

        return { host }
    }
}
