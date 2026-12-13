// A tiny domain graph in the Common Crawl file formats, shared by the unit and
// integration tests. Ids follow the order of the reversed names, as in a release.
//
//   0 alpha.com   1 beta.com   2 gamma.com   3 durst.de
//   4 flasche.de  5 getraenke.de  6 wiki.org  7 shop.co.uk
//
// wiki.org links to everybody; durst.de and flasche.de share most sources.

const vertices = [
    [ 0, 'com.alpha', 3 ],
    [ 1, 'com.beta', 1 ],
    [ 2, 'com.gamma', 2 ],
    [ 3, 'de.durst', 1 ],
    [ 4, 'de.flasche', 4 ],
    [ 5, 'de.getraenke', 1 ],
    [ 6, 'org.wiki', 10 ],
    [ 7, 'uk.co.shop', 1 ]
]

const edges = [
    [ 0, 3 ], [ 0, 4 ], [ 0, 6 ],
    [ 1, 3 ], [ 1, 4 ],
    [ 2, 4 ], [ 2, 7 ],
    [ 5, 3 ], [ 5, 4 ],
    [ 6, 0 ], [ 6, 1 ], [ 6, 2 ], [ 6, 3 ], [ 6, 4 ], [ 6, 5 ], [ 6, 7 ],
    [ 7, 6 ]
]

// harmonic position, harmonic value, pagerank position, pagerank value, reversed name, hosts
const ranks = [
    [ 1, 7.5, 3, 0.2, 'org.wiki', 10 ],
    [ 2, 6.5, 1, 0.3, 'de.flasche', 4 ],
    [ 3, 5.5, 2, 0.25, 'de.durst', 1 ],
    [ 4, 4.5, 5, 0.08, 'com.alpha', 3 ],
    [ 5, 3.5, 4, 0.1, 'uk.co.shop', 1 ],
    [ 6, 2.5, 7, 0.02, 'com.beta', 1 ],
    [ 7, 1.5, 6, 0.04, 'com.gamma', 2 ],
    [ 8, 0.5, 8, 0.01, 'de.getraenke', 1 ]
]

const toText = ( { rows } ) => rows
    .map( ( row ) => row.join( '\t' ) )
    .join( '\n' )
    .concat( '\n' )

const graphFixture = {
    release: 'cc-test-release',
    dataDate: '2026-11-25',
    vertices,
    edges,
    ranks,
    verticesText: toText( { rows: vertices } ),
    edgesText: toText( { rows: edges } ),
    ranksText: '#harmonicc_pos\t#harmonicc_val\t#pr_pos\t#pr_val\t#host_rev\t#n_hosts\n'.concat( toText( { rows: ranks } ) )
}

export { graphFixture }
