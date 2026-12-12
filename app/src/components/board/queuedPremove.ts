import {useCallback,useEffect,useRef,useState} from 'react';
import {parseUci} from 'chessops';
import type {Color} from '../../shared/types';
import {applyUci,position,toCg,turnOf} from '../../ui/chess';

export interface PremoveSession {
  enabled:boolean;
  gameId:string;
  authoritativeFen:string;
  authoritativeMoves:number;
  resetKey:number;
}
interface Candidate {uci:string;gameId:string;token:number;expectedPly:number;expectedMoves:number}
function ply(fen:string):number|null{const fields=fen.split(' '),full=Number(fields[5]);return Number.isSafeInteger(full)&&full>=1?(full-1)*2+(fields[1]==='b'?1:0):null;}

/** UI intent only. Execution waits for one authoritative opponent reply and reuses the normal move callback. */
export function useQueuedPremove({session,allowed,fen,playerColor,ready,onMove}:{session?:PremoveSession;allowed:boolean;fen:string;playerColor:Color;ready:boolean;onMove?:(uci:string)=>void}){
  const enabled=allowed && !!session?.enabled,canQueue=enabled && turnOf(fen)!==playerColor;
  const [queued,setQueued]=useState<Candidate|null>(null),[token,setToken]=useState(0),[notice,setNotice]=useState<string|null>(null);
  const generation=useRef(0),current=useRef<Candidate|null>(null),move=useRef(onMove);move.current=onMove;
  const previous=useRef({gameId:session?.gameId,resetKey:session?.resetKey,enabled});
  const cancel=useCallback((message?:string)=>{current.current=null;setQueued(null);setNotice(message??null);generation.current+=1;setToken(generation.current);return generation.current;},[]);
  // A widget replacement emits unset then set in one gesture. Drop old intent without rejecting its paired set.
  const clearCandidate=useCallback(()=>{current.current=null;setQueued(null);setNotice(null);},[]);
  const isCurrent=useCallback((value:number)=>value===generation.current,[]);
  useEffect(()=>{
    const before=previous.current;
    if(before.gameId!==session?.gameId || before.resetKey!==session?.resetKey || before.enabled!==enabled)cancel();
    previous.current={gameId:session?.gameId,resetKey:session?.resetKey,enabled};
  },[session?.gameId,session?.resetKey,enabled,cancel]);
  const queue=(uci:string,eventToken:number)=>{
    if(!canQueue || !session || !isCurrent(eventToken) || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci))return;
    const board=position(fen),candidate=parseUci(uci),basePly=ply(fen);
    if(!board || !candidate || !('from' in candidate) || basePly===null || candidate.from===candidate.to)return;
    const piece=board.board.get(candidate.from);
    if(!piece || piece.color!==toCg(playerColor))return;
    // No implicit queen: the board's promotion chooser must provide the requested piece.
    if(piece.role==='pawn' && (uci[3]==='1'||uci[3]==='8') && !candidate.promotion)return;
    const entry:Candidate={uci,gameId:session.gameId,token:eventToken,expectedPly:basePly+1,expectedMoves:session.authoritativeMoves+(turnOf(fen)===turnOf(session.authoritativeFen)?1:2)};
    current.current=entry;setQueued(entry);setNotice(null);
  };
  useEffect(()=>{
    const candidate=current.current;
    if(!candidate || !enabled || !session || !ready || turnOf(session.authoritativeFen)!==playerColor)return;
    if(candidate.gameId!==session.gameId || !isCurrent(candidate.token)){cancel();return;}
    if(ply(session.authoritativeFen)!==candidate.expectedPly || session.authoritativeMoves!==candidate.expectedMoves){cancel();return;}
    if(!applyUci(session.authoritativeFen,candidate.uci)){cancel('That queued move is no longer legal.');return;}
    // Consume before invoking a callback/effect again, including StrictMode and service re-renders.
    cancel();move.current?.(candidate.uci);
  },[queued,enabled,session?.gameId,session?.authoritativeFen,session?.authoritativeMoves,ready,playerColor,cancel,isCurrent]);
  return{canQueue,queued,token,notice,queue,cancel,clearCandidate,isCurrent};
}
