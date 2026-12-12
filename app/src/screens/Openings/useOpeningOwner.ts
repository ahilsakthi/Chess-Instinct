import {useCallback,useEffect,useRef,useState} from 'react';
import type {AppServices} from '../../ui/services';
import {errorText} from '../../ui/hooks';

type Identity={ownerId:string|null|undefined;ready:boolean;pending:boolean;error:string|null};
type Waiter={expected?:string;resolve(id:string):void;reject(error:Error):void};
/** Account status is local/native. A cloud notification suspends recall only until identity is checked. */
export function useOpeningOwner(account:AppServices['account'],onChanged:()=>void){
  const initial:Identity={ownerId:account?undefined:'LOCAL',ready:!account,pending:!!account,error:null};
  const identity=useRef(initial),generation=useRef(0),alive=useRef(true),changed=useRef(onChanged),waiters=useRef(new Set<Waiter>());
  changed.current=onChanged;
  const [view,setView]=useState(initial);
  const settle=useCallback((ownerId:string|null|undefined,error?:string)=>{
    for(const waiter of waiters.current){
      if(ownerId&&(!waiter.expected||waiter.expected===ownerId))waiter.resolve(ownerId);
      else waiter.reject(new Error(error??'The account changed. Reopen this opening.'));
    }
    waiters.current.clear();
  },[]);
  const verify=useCallback(async()=>{
    const epoch=++generation.current,previous=identity.current.ownerId;
    // Ref changes synchronously: even a callback from the preceding DOM cannot bypass this handoff.
    identity.current={...identity.current,ready:false,pending:true,error:null};setView(identity.current);
    try{
      const ownerId=account?(await account.status()).player?.playerId??null:'LOCAL';
      if(!alive.current||epoch!==generation.current)return;
      if(previous!==undefined&&previous!==ownerId)changed.current();
      identity.current={ownerId,ready:ownerId!==null,pending:false,error:ownerId===null?'Sign in to practise openings.':null};
      setView(identity.current);settle(ownerId,identity.current.error??undefined);
    }catch(error){
      if(!alive.current||epoch!==generation.current)return;
      const message=errorText(error);identity.current={...identity.current,ready:false,pending:false,error:message};setView(identity.current);settle(null,message);
    }
  },[account,settle]);
  useEffect(()=>{
    alive.current=true;const unsubscribe=account?.subscribe(()=>{void verify();});void verify();
    return()=>{alive.current=false;generation.current++;unsubscribe?.();settle(null,'This opening practice closed.');};
  },[account,verify,settle]);
  const waitFor=(expected?:string):Promise<string>=>{
    const current=identity.current;
    if(!alive.current)return Promise.reject(new Error('This opening practice closed.'));
    if(current.pending)return new Promise((resolve,reject)=>waiters.current.add({expected,resolve,reject}));
    if(current.ready&&current.ownerId&&(!expected||expected===current.ownerId))return Promise.resolve(current.ownerId);
    return Promise.reject(new Error(current.error??'The account changed. Reopen this opening.'));
  };
  return{...view,retry:()=>{void verify();},enter:()=>waitFor(identity.current.ownerId??undefined),check:(expected:string)=>waitFor(expected).then(()=>undefined)};
}
