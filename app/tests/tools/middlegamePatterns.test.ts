import {expect,it} from 'vitest';
import {eligibleCandidates,toContentItem,type PatternCandidate} from '../../../tools/build_middlegame_patterns';
import {playLine} from '../../../tools/lib/chess';

const sample:PatternCandidate={id:'lichess-example',theme:'fork',fen:'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',rating:2100,moves:['e2e4','e7e5','g1f3','b8c6','f1c4'],tags:['middlegame','fork','long'],sourceGame:'https://lichess.org/example'};
it('excludes bank/earlier FENs and IDs without changing genuine source ratings',()=>{
 expect(eligibleCandidates([sample],new Set([sample.fen.split(' ').slice(0,4).join(' ')]),new Set())).toHaveLength(0);
 expect(eligibleCandidates([sample],new Set(),new Set([sample.id]))).toHaveLength(0);
 expect(eligibleCandidates([sample,{...sample,id:'other'}],new Set(),new Set())).toHaveLength(1);
 expect(eligibleCandidates([sample],new Set(),new Set())[0]!.rating).toBe(2100);
 expect(eligibleCandidates([{...sample,tags:['endgame','fork']}],new Set(),new Set())).toHaveLength(0);
});
it('makes genuine five-ply visualisation and keeps source attribution and SAN line legal',()=>{
 const item=toContentItem(sample,{engine:'measured-test-engine',depth:14,verifiedPlayerPlies:3,sourceHash:'abc'},true);
 expect(item.pillar).toBe('BLIND_VISUALISATION');expect(item.calc_depth_plies).toBe(5);
 const p=item.positions[0]!;expect(p.prelude).toHaveLength(4);expect(p.line).toHaveLength(1);
 expect(playLine(p.fen,[...p.prelude!,...p.line!]).ok).toBe(true);
 expect(item.difficulty_rating).toBe(2100);expect(item.license).toBe('CC0-1.0');expect(item.source).toContain('lichess.org/example');
 expect(toContentItem({...sample,tags:['middlegame','fork']},{engine:'measured-test-engine',depth:14,verifiedPlayerPlies:3,sourceHash:'abc'},false).pillar).toBe('ADVANTAGE_CONVERSION');
});
