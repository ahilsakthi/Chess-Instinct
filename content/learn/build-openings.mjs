import { writeFileSync } from 'node:fs';
import { Chess } from 'chessops/chess';
import { parseFen, makeFen } from 'chessops/fen';
import { parseSan } from 'chessops/san';
import { makeSquare } from 'chessops/util';
const START='rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
function uciOf(pos,move){let to=move.to;const piece=pos.board.get(move.from),target=pos.board.get(move.to);if(piece.role==='king'&&target?.role==='rook'&&target.color===piece.color)to=(move.from&56)+(move.to>move.from?6:2);return makeSquare(move.from)+makeSquare(to)+(move.promotion?{queen:'q',rook:'r',bishop:'b',knight:'n'}[move.promotion]:'');}
const courses=[
 ['italian','Italian Game','WHITE',[
  ['Both bishops come out','e4 e5 Nf3 Nc6 Bc4 Bc5 d3 Nf6 O-O d6'],
  ['Two knights defend','e4 e5 Nf3 Nc6 Bc4 Nf6 d3 Bc5 O-O d6'],
  ['A quiet pawn reply','e4 e5 Nf3 Nc6 Bc4 d6 d3 Nf6 O-O Be7'],
  ['Black develops the bishop quietly','e4 e5 Nf3 Nc6 Bc4 Be7 d3 Nf6 O-O O-O'],
  ['A pawn tries to gain space','e4 e5 Nf3 Nc6 Bc4 h6 d3 Nf6 O-O Bc5'],
 ]],
 ['london','London System','WHITE',[
  ['Black guards the middle','d4 d5 Nf3 Nf6 Bf4 e6 e3 Bd6 Bg3 O-O'],
  ['Black challenges the middle','d4 d5 Nf3 Nf6 Bf4 c5 e3 Nc6 c3 e6'],
  ['Black puts the bishop on g7','d4 Nf6 Nf3 g6 Bf4 Bg7 e3 O-O Be2 d6'],
  ['Black plays quietly','d4 d5 Nf3 e6 Bf4 Bd6 Bg3 Nf6 e3 O-O'],
  ['Black brings a knight forward','d4 d5 Nf3 Nc6 Bf4 Nf6 e3 e6 Bd3 Bd6'],
 ]],
 ['caro','Caro-Kann Defence','BLACK',[
  ['White pushes the pawn forward','e4 c6 d4 d5 e5 Bf5 Nf3 e6 Be2 c5'],
  ['White exchanges the middle pawns','e4 c6 d4 d5 exd5 cxd5 Nf3 Nc6 Bd3 Nf6'],
  ['White protects the pawn with a knight','e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5 Ng3 Bg6'],
  ['White develops first','e4 c6 Nf3 d5 Nc3 Bg4 h3 Bxf3 Qxf3 e6'],
  ['White builds slowly','e4 c6 d3 d5 Nd2 e5 Ngf3 Bd6 Be2 Nf6'],
 ]],
 ['queens-gambit','Queen’s Gambit Defence','BLACK',[
  ['White brings out the queen-side knight','d4 d5 c4 e6 Nc3 Nf6 Bg5 Be7 e3 O-O'],
  ['White exchanges the middle pawns','d4 d5 c4 e6 Nc3 Nf6 cxd5 exd5 Bg5 Be7'],
  ['White develops the king-side knight','d4 d5 c4 e6 Nf3 Nf6 e3 Be7 Bd3 O-O'],
  ['White puts a bishop outside the pawns','d4 d5 c4 e6 Nf3 Nf6 Bf4 Be7 e3 O-O'],
  ['White puts a bishop on g2','d4 d5 c4 e6 Nf3 Nf6 g3 Be7 Bg2 O-O'],
 ]],
];
const roleName={pawn:'pawn',knight:'knight',bishop:'bishop',rook:'rook',queen:'queen',king:'king'};
const out=courses.map(([id,name,playerColor,lines])=>({id,name,playerColor,lines:lines.map(([title,text],index)=>{
 let pos=Chess.fromSetup(parseFen(START).unwrap()).unwrap();const plies=[];
 for(const san of text.split(' ')){
  const fen=makeFen(pos.toSetup()),move=parseSan(pos,san);if(!move)throw new Error(`${name}: ${san}`);
  const role=roleName[pos.board.get(move.from).role],to=makeSquare(move.to),uci=uciOf(pos,move);
  let reason=role==='pawn'?`The pawn helps control the middle or makes room for your pieces.`:role==='king'?`The king moves to safety and the rook joins the game.`:`The ${role} joins the game and helps guard useful squares.`;
  if(san.includes('x'))reason=`Take back in the middle so your pieces keep working together.`;
  if(san==='Bg3'||san==='Bg6')reason=`Keep the bishop safe while it watches the middle.`;
  plies.push({fen,uci,san,reason,playerColor:pos.turn==='white'?'WHITE':'BLACK'});pos.play(move);
 }
 const skip=playerColor==='BLACK'?1:0;
 return{id:`${id}-${index+1}`,name:title,fen:plies[skip].fen,playerColor,plies:plies.slice(skip)};
})}));
writeFileSync('content/learn/openings.json',JSON.stringify({source:'Original Chess Instinct beginner move-order practice; every listed move replayed with chessops',courses:out},null,2)+'\n');
console.log(`Authored ${out.length} opening courses with five lines each; all moves legal.`);
