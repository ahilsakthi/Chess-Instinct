import { readFileSync, writeFileSync } from 'node:fs';
import { Chess } from 'chessops/chess';
import { parseFen, makeFen } from 'chessops/fen';
import { parseSan } from 'chessops/san';
import { makeSquare } from 'chessops/util';
import { Board } from 'chessops/board';
import { SquareSet } from 'chessops/squareSet';
const START='rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
function uciOf(pos,move){let to=move.to;const piece=pos.board.get(move.from),target=pos.board.get(move.to);if(piece.role==='king'&&target?.role==='rook'&&target.color===piece.color)to=(move.from&56)+(move.to>move.from?6:2);return makeSquare(move.from)+makeSquare(to)+(move.promotion?{queen:'q',rook:'r',bishop:'b',knight:'n'}[move.promotion]:'');}
const specs=[
['Pawn steps','Pawns move forward and take pieces across a corner.','e4 e5 d4'],
['Knight jumps','A knight jumps two squares one way and one square sideways.','Nf3 Nc6 Nc3'],
['Bishop paths','A bishop slides across squares that touch at a corner.','e4 e5 Bc4'],
['Rook paths','A rook slides along a row or a column.','h4 h5 Rh3'],
['Queen paths','A queen can slide along a row, a column or across corners.','e4 e5 Qh5'],
['King steps','A king takes one step and must stay out of danger.','e4 e5 Ke2'],
['Take a pawn','Land on an enemy piece to take it off the board.','e4 d5 exd5'],
['Take with a knight','A knight can jump over pieces to take a target.','e4 e5 Nf3 Nc6 Nxe5'],
['Get out of check','When the king is attacked, make it safe on this move.','e4 e5 Qh5 Nc6 Qxf7+ Kxf7'],
['Guard a pawn','A piece is guarded when another piece could take back.','e4 e5 d3 Nc6 Nd2'],
['Bring a friend','Two pieces can work together to guard a square.','d4 d5 Nf3 Nf6 e3'],
['Choose a fair trade','Before taking a piece, check what can take yours back.','e4 d5 exd5 Qxd5 Nc3'],
['Two targets at once','A fork is one piece attacking two targets at once.','e4 e5 Nf3 Nc6 Bc4 Nf6 Ng5'],
['A piece cannot move away','A pin ties a piece to a more important piece behind it.','d4 d5 c4 e6 Nc3 Nf6 Bg5'],
['Open a line','Move a piece so the piece behind it gets a clear path.','e4 e5 Nf3 Nc6 Bb5 a6 Ba4'],
['Look for a finishing check','Checkmate means a checked king has no safe answer.','e4 e5 Bc4 Nc6 Qh5 Nf6 Qxf7#'],
['Keep a way out','Your king sometimes needs an empty square to escape.','e4 e5 Nf3 Nc6 Bc4 Nf6 d3 Bc5 h3'],
['Keep the king safe','Get the king away from the open middle of the board.','e4 e5 Nf3 Nc6 Bc4 Bc5 O-O'],
['Build your team','Bring your knights and bishops out before launching an attack.','d4 d5 Nf3 Nf6 Bf4'],
['Hold the middle','Pawns in the middle give your pieces more space.','d4 d5 c4 e6 Nc3'],
['Make room for a rook','Castling moves your king and rook together to safer squares.','e4 e5 Nf3 Nc6 Bc4 Bc5 O-O'],
['A rook on an open path','A column with no pawns gives a rook room to work.','e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1'],
['Help a knight stay put','A pawn can guard a square for a knight.','d4 d5 c4 e6 Nc3 Nf6 Nf3 Be7 e3'],
['Wait, then strike','Before moving, look at what the other side wants to do.','e4 e5 Nf3 Nc6 Bc4 Nf6 d3 Bc5 h3'],
];
const advanced=[
['Queen and king team','Keep your queen guarded as you bring the other king to the edge.','content/endgames/curriculum.json','eg-kq-v-k'],
['Rook and king team','Use your king and rook together to make the board smaller.','content/endgames/curriculum.json','ROOK_MATE'],
['Help your pawn','Your king must help your pawn reach the last row.','content/endgames/curriculum.json','eg-key-squares'],
['A bridge for the king','In the Lucena ending, use your rook to block the checks.','content/endgames/curriculum.json','eg-lucena'],
['Hold the rook ending','In the Philidor ending, keep the other king out before checking.','content/endgames/curriculum.json','eg-philidor-third-rank'],
['Check your plan','Name the threat before you choose your answer.','content/middlegame/prophylaxis.json',''],
];
const names=['Meet your pieces','Move the big pieces','Make safe captures','Guard your team','Find two threats','Keep kings safe','Build an opening','Make a plan','Finish the game','Use what you know'];
const lessons=[];
function step(fen,san,idea){const pos=Chess.fromSetup(parseFen(fen).unwrap()).unwrap();const move=parseSan(pos,san);if(!move)throw new Error(`bad lesson move ${san}: ${fen}`);const from=makeSquare(move.from),to=makeSquare(move.to),role=pos.board.get(move.from).role;const uci=uciOf(pos,move);return {fen,playerColor:pos.turn==='white'?'WHITE':'BLACK',instruction:`${pos.turn==='white'?'White':'Black'}: move the ${role} to ${to}. ${idea}`,acceptedUci:[uci],hint:`Find the ${role} on ${from}, then look at ${to}.`,wrongMove:`That move does not practise this idea. Move the ${role} from ${from} to ${to}.`};}
for(const [i,spec] of specs.entries()){let pos=Chess.fromSetup(parseFen(START).unwrap()).unwrap();const sans=spec[2].split(' '),steps=[];for(let n=0;n<sans.length;n++){const fen=makeFen(pos.toSetup()),mv=parseSan(pos,sans[n]);if(!mv)throw new Error(`${spec[0]} ${sans[n]}`);if(n===0||n===Math.floor(sans.length/2)||n===sans.length-1)steps.push(step(fen,sans[n],spec[1]));pos.play(mv);}lessons.push({id:`lesson-${String(i+1).padStart(2,'0')}`,level:Math.floor(i/3)+1,title:spec[0],purpose:spec[1],minutes:3,summary:spec[1],steps});}
for(const [j,spec] of advanced.entries()) {
 const items=JSON.parse(readFileSync(spec[2],'utf8')).items;
 const item=spec[3]==='ROOK_MATE'?{positions:[{fen:'7k/5K2/R7/8/8/8/8/8 w - - 0 1',best_move:'Rh6#'}]}:spec[3]?items.find(x=>x.id===spec[3]):items[0];
 if(!item)throw new Error(`No exact source for ${spec[0]}`);
 const original=item.positions[0],originalFen=original.solve_fen||original.fen;
 const steps=[step(originalFen,original.best_move,spec[1])];
 // The same technique from the other edge and the other colour: no unrelated lesson fallback.
 for(const transform of ['mirror','swap']) {
  const setup=parseFen(originalFen).unwrap(),board=Board.empty();
  const map=square=>transform==='mirror'?(square^7):(square^56);
  for(const [square,piece] of setup.board)board.set(map(square),{...piece,color:transform==='swap'?(piece.color==='white'?'black':'white'):piece.color});
  const changed=Chess.fromSetup({...setup,board,turn:transform==='swap'?(setup.turn==='white'?'black':'white'):setup.turn,castlingRights:SquareSet.empty(),epSquare:undefined}).unwrap();
  const p=Chess.fromSetup(parseFen(originalFen).unwrap()).unwrap(),move=parseSan(p,original.best_move);
  const fen=makeFen(changed.toSetup()),from=makeSquare(map(move.from)),to=makeSquare(map(move.to));
  const role=changed.board.get(map(move.from)).role,uci=from+to+(move.promotion?{queen:'q',rook:'r',bishop:'b',knight:'n'}[move.promotion]:'');
  steps.push({fen,playerColor:changed.turn==='white'?'WHITE':'BLACK',instruction:`${changed.turn==='white'?'White':'Black'}: move the ${role} to ${to}. ${spec[1]}`,acceptedUci:[uci],hint:`Find the ${role} on ${from}, then look at ${to}.`,wrongMove:`That move does not practise this idea. Move the ${role} from ${from} to ${to}.`});
 }
 const i=24+j;lessons.push({id:`lesson-${String(i+1).padStart(2,'0')}`,level:Math.floor(i/3)+1,title:spec[0],purpose:spec[1],minutes:4,summary:spec[1],steps});
}

// Exact teaching positions for skills that a generic opening sequence cannot demonstrate honestly.
const techniqueOverrides=[
 [5,'4k3/7p/8/8/8/8/P7/4K3 w - - 0 1','Kf2'],
 [12,'r1bq1rnk/6b1/3p2p1/PRpP1pp1/P1P1p2N/6P1/3BBP1P/3QR1K1 w - - 0 22','Nxg6+'],
 [13,'4b1k1/7p/4qpp1/p3P1r1/1p4P1/4Q2P/P4P1K/3B4 w - - 0 34','Bb3'],
 [14,'4q3/4k3/8/8/8/8/8/R5K1 w - - 0 1','Re1+'],
 [21,'4k3/2p5/8/8/8/8/2P5/R3K3 w - - 0 1','Rd1'],
 [22,'6k1/5ppp/8/8/2P2N2/8/5PPP/6K1 w - - 0 1','Nd5'],
 [23,'4r1k1/5ppp/8/8/8/N7/5PPP/6K1 w - - 0 1','h3'],
];
lessons[14].title='Move the front piece, win the one behind';lessons[14].purpose='A skewer checks the front piece so you can take the piece behind it.';lessons[14].summary=lessons[14].purpose;
for(const [index,fen,san] of techniqueOverrides){
 const lesson=lessons[index],steps=[step(fen,san,lesson.purpose)],setup=parseFen(fen).unwrap(),original=Chess.fromSetup(setup).unwrap(),mv=parseSan(original,san);
 for(const transform of ['mirror','swap']){
  const board=Board.empty(),map=square=>transform==='mirror'?(square^7):(square^56);
  for(const [square,piece] of setup.board)board.set(map(square),{...piece,color:transform==='swap'?(piece.color==='white'?'black':'white'):piece.color});
  const pos=Chess.fromSetup({...setup,board,turn:transform==='swap'?(setup.turn==='white'?'black':'white'):setup.turn,castlingRights:SquareSet.empty(),epSquare:undefined}).unwrap();
  const from=makeSquare(map(mv.from)),to=makeSquare(map(mv.to)),role=pos.board.get(map(mv.from)).role;
  steps.push({fen:makeFen(pos.toSetup()),playerColor:pos.turn==='white'?'WHITE':'BLACK',instruction:`${pos.turn==='white'?'White':'Black'}: move the ${role} to ${to}. ${lesson.purpose}`,acceptedUci:[from+to],hint:`Find the ${role} on ${from}, then look at ${to}.`,wrongMove:`Move the ${role} from ${from} to ${to} to practise this idea.`});
 }
 lesson.steps=steps;
}
writeFileSync('content/learn/curriculum.json',JSON.stringify({source:'Original Chess Instinct beginner lessons; chess positions adapted from repository OWN-WORK content; legal moves replayed with chessops',levels:names.map((name,i)=>({number:i+1,name,goal:lessons[i*3+2].purpose,lessonIds:lessons.slice(i*3,i*3+3).map(x=>x.id)})),lessons},null,2)+'\n');
console.log(`Authored ${lessons.length} lessons; ${lessons.reduce((n,x)=>n+x.steps.length,0)} legal interactive steps`);
