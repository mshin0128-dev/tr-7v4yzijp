/* sync.js — 端末間の学習記録の同期（純粋関数 + REST クライアント）。UMD（ブラウザ / Node 両対応）。
 *
 * データ形式 D（PROGRESS.md 参照）:
 *   { v:1, floor, history:[], review:{}, reviewDel:{}, vocab:{}, vocabDel:{},
 *     laps:{}, seen:[], settings:{}, practice:null|session, exam:null|session }
 *
 * マージ規則の要約（詳しくは PROGRESS.md「マージ規則（決定版）」）:
 *   - floor: リセット時刻。大きい方を採用。floor より前のものは各所で捨てる。
 *   - history: id の和集合。同じ id は JSON.stringify の辞書順で小さい方。date 昇順（不正は末尾）、同じなら id 順。
 *   - review（キー=模試ID:番号, {wrong,flag,unsure,t}）/ reviewDel（キー→消した時刻）:
 *     同じキーは t が新しい方が生き残る。印の t > 墓石の時刻 なら生存、そうでなければ消滅して墓石だけ残す。
 *   - vocab（id→記録, at=ISO）/ vocabDel（id→消した時刻）:
 *     同じ id は at が早い方の記録を残す。両側の at の最大値 > 墓石の時刻 なら生存。
 *   - laps（'模試ID:パート'→{t,v}）: t が新しい方。片側に t が無ければ進み具合（r の数の合計）が大きい方、
 *     同じなら t のある方。t も同じ（両方とも定義）なら JSON.stringify の辞書順で小さい方。
 *   - seen: 文字列化して和集合（重複なし・ソート）。
 *   - settings（キー→{t,v}）: t が新しい方、同じなら辞書順。
 *   - practice / exam: pickSession() で doneIds（履歴にある id）を除外し、勝ったセッションだけを merge の結果に入れる。
 *   - すべて可換・冪等・結合的になるよう、同値の場合のタイブレークは常に a/b の立場ではなく値そのもの
 *     （JSON.stringify の辞書順など）で決める。
 */
(function(root){
'use strict';

const ALPHABET='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LEN=28;
const MAX_DOC_BYTES=900000;

/* ---------- 小さな道具 ---------- */
function isObj(x){return !!x&&typeof x==='object'&&!Array.isArray(x);}
function numOr0(x){return (typeof x==='number'&&isFinite(x))?x:0;}
function parseAtOr0(at){const t=Date.parse(at);return isNaN(t)?0:t;}
/* 2つの値のうち JSON.stringify が辞書順で小さい方を決定的に選ぶ（a/b の立場に依らない） */
function pickDet(x,y){
  const sx=JSON.stringify(x),sy=JSON.stringify(y);
  return sx<=sy?x:y;
}

function emptyD(){
  return {v:1,floor:0,history:[],review:{},reviewDel:{},vocab:{},vocabDel:{},laps:{},seen:[],settings:{},practice:null,exam:null};
}
function normD(x){
  const d=x||{};
  return {
    v:1,
    floor:(typeof d.floor==='number'&&isFinite(d.floor))?d.floor:0,
    history:Array.isArray(d.history)?d.history:[],
    review:isObj(d.review)?d.review:{},
    reviewDel:isObj(d.reviewDel)?d.reviewDel:{},
    vocab:isObj(d.vocab)?d.vocab:{},
    vocabDel:isObj(d.vocabDel)?d.vocabDel:{},
    laps:isObj(d.laps)?d.laps:{},
    seen:Array.isArray(d.seen)?d.seen:[],
    settings:isObj(d.settings)?d.settings:{},
    practice:d.practice||null,
    exam:d.exam||null
  };
}

/* ---------- history ---------- */
/* 同じ id の記録は、答えの数が多い（より完全な）方。同数なら辞書順（入れ替えても同じ結果） */
function pickRec(x,y){
  const n=r=>isObj(r.answers)?Object.keys(r.answers).length:0;
  const nx=n(x),ny=n(y);
  if(nx!==ny)return nx>ny?x:y;
  return pickDet(x,y);
}
function mergeHistory(Ah,Bh,floor){
  function keepRec(r){
    if(!isObj(r))return false;
    const t=Date.parse(r.date);
    if(!isNaN(t)&&t<floor)return false;
    return true;
  }
  const byId={};
  function absorb(list){
    list.filter(keepRec).forEach(r=>{
      byId[r.id]=(r.id in byId)?pickRec(byId[r.id],r):r;
    });
  }
  absorb(Ah);absorb(Bh);
  const list=Object.keys(byId).map(k=>byId[k]);
  list.sort((x,y)=>{
    const tx=Date.parse(x.date),ty=Date.parse(y.date);
    const vx=isNaN(tx)?Infinity:tx,vy=isNaN(ty)?Infinity:ty;
    if(vx!==vy)return vx-vy;
    if(x.id<y.id)return -1;
    if(x.id>y.id)return 1;
    return 0;
  });
  return list;
}

/* ---------- review / reviewDel ---------- */
function filterEntriesByFloor(map,floor){
  const out={};
  Object.keys(map).forEach(k=>{
    const e=map[k];
    if(!isObj(e))return;
    if(numOr0(e.t)>=floor)out[k]=e;
  });
  return out;
}
function filterTombByFloor(map,floor){
  const out={};
  Object.keys(map).forEach(k=>{
    const t=numOr0(map[k]);
    if(t>=floor)out[k]=t;
  });
  return out;
}
function mergeReview(Ar,Br,Ad,Bd,floor){
  const ra=filterEntriesByFloor(Ar,floor),rb=filterEntriesByFloor(Br,floor);
  const da=filterTombByFloor(Ad,floor),db=filterTombByFloor(Bd,floor);
  const keys=new Set(Object.keys(ra).concat(Object.keys(rb),Object.keys(da),Object.keys(db)));
  const review={},reviewDel={};
  keys.forEach(k=>{
    const ea=ra[k],eb=rb[k];
    let winner=null;
    if(ea&&eb){
      const ta=numOr0(ea.t),tb=numOr0(eb.t);
      winner=(ta>tb)?ea:(tb>ta)?eb:pickDet(ea,eb);
    }else winner=ea||eb||null;
    const revT=winner?numOr0(winner.t):-Infinity;
    const hasA=Object.prototype.hasOwnProperty.call(da,k),hasB=Object.prototype.hasOwnProperty.call(db,k);
    let delT=-Infinity;
    if(hasA&&hasB)delT=Math.max(da[k],db[k]);
    else if(hasA)delT=da[k];
    else if(hasB)delT=db[k];
    if(winner&&revT>delT){
      review[k]=winner;
    }else if(delT>-Infinity){
      reviewDel[k]=delT;
    }
  });
  return {review,reviewDel};
}

/* ---------- vocab / vocabDel ---------- */
function filterVocabByFloor(map,floor){
  const out={};
  Object.keys(map).forEach(k=>{
    const e=map[k];
    if(!isObj(e))return;
    if(parseAtOr0(e.at)>=floor)out[k]=e;
  });
  return out;
}
function laOf(e){return typeof e.la==='number'&&isFinite(e.la)?e.la:0;}
function mergeVocab(Av,Bv,Ad,Bd,floor){
  const va=filterVocabByFloor(Av,floor),vb=filterVocabByFloor(Bv,floor);
  const da=filterTombByFloor(Ad,floor),db=filterTombByFloor(Bd,floor);
  const keys=new Set(Object.keys(va).concat(Object.keys(vb),Object.keys(da),Object.keys(db)));
  const vocab={},vocabDel={};
  keys.forEach(id=>{
    const ea=va[id],eb=vb[id];
    let atMax=-Infinity,winner=null;
    if(ea&&eb){
      const ta=parseAtOr0(ea.at),tb=parseAtOr0(eb.at);
      atMax=Math.max(ta,tb,laOf(ea),laOf(eb));
      winner=(ta<tb)?ea:(tb<ta)?eb:pickDet(ea,eb);
    }else if(ea){atMax=Math.max(parseAtOr0(ea.at),laOf(ea));winner=ea;}
    else if(eb){atMax=Math.max(parseAtOr0(eb.at),laOf(eb));winner=eb;}
    const hasA=Object.prototype.hasOwnProperty.call(da,id),hasB=Object.prototype.hasOwnProperty.call(db,id);
    let delT=-Infinity;
    if(hasA&&hasB)delT=Math.max(da[id],db[id]);
    else if(hasA)delT=da[id];
    else if(hasB)delT=db[id];
    if(winner&&atMax>delT){
      /* la = 最後に記録した時刻(ms)。at（最古）とは別に持ち、墓石との比較に使う（結合的にするため） */
      const w=Object.assign({},winner);delete w.la;
      if(atMax>parseAtOr0(w.at))w.la=atMax;
      vocab[id]=w;
    }else if(delT>-Infinity){
      vocabDel[id]=delT;
    }
  });
  return {vocab,vocabDel};
}

/* ---------- laps ---------- */
function lapProgress(entry){
  if(!entry||!Array.isArray(entry.v))return 0;
  let n=0;
  entry.v.forEach(lap=>{if(isObj(lap)&&isObj(lap.r))n+=Object.keys(lap.r).length;});
  return n;
}
function filterLapsByFloor(map,floor){
  const out={};
  Object.keys(map).forEach(k=>{
    const e=map[k];
    if(!isObj(e))return;
    /* t が無い（0）ものも、リセット（floor>0）より前のものとして捨てる */
    if(floor>0&&!(typeof e.t==='number'&&e.t>=floor))return;
    out[k]=e;
  });
  return out;
}
function mergeLaps(Al,Bl,floor){
  const la=filterLapsByFloor(Al,floor),lb=filterLapsByFloor(Bl,floor);
  const keys=new Set(Object.keys(la).concat(Object.keys(lb)));
  const laps={};
  keys.forEach(k=>{
    const ea=la[k],eb=lb[k];
    if(ea&&eb){
      /* t が 0 / 無し = まだ時刻を付けていない（同期を始める前から持っていた）もの */
      const ta=(typeof ea.t==='number'&&ea.t>0)?ea.t:null;
      const tb=(typeof eb.t==='number'&&eb.t>0)?eb.t:null;
      let winner;
      if(ta!=null&&tb!=null){
        winner=(ta>tb)?ea:(tb>ta)?eb:pickDet(ea,eb);
      }else if(ta!=null&&tb==null){
        const pa=lapProgress(ea),pb=lapProgress(eb);
        winner=(pb>pa)?eb:ea; /* 同じなら t のある方 = ea */
      }else if(tb!=null&&ta==null){
        const pa=lapProgress(ea),pb=lapProgress(eb);
        winner=(pa>pb)?ea:eb; /* 同じなら t のある方 = eb */
      }else{
        const pa=lapProgress(ea),pb=lapProgress(eb);
        winner=(pa>pb)?ea:(pb>pa)?eb:pickDet(ea,eb);
      }
      laps[k]=winner;
    }else{
      laps[k]=ea||eb;
    }
  });
  return laps;
}

/* ---------- seen ---------- */
function mergeSeen(As,Bs){
  const set=new Set();
  (As||[]).forEach(x=>{if(x!=null)set.add(String(x));});
  (Bs||[]).forEach(x=>{if(x!=null)set.add(String(x));});
  return Array.from(set).sort();
}

/* ---------- settings ---------- */
function mergeSettings(As,Bs){
  const keys=new Set(Object.keys(As).concat(Object.keys(Bs)));
  const settings={};
  keys.forEach(k=>{
    const ea=As[k],eb=Bs[k];
    if(ea&&eb){
      const ta=numOr0(ea.t),tb=numOr0(eb.t);
      settings[k]=(ta>tb)?ea:(tb>ta)?eb:pickDet(ea,eb);
    }else settings[k]=ea||eb;
  });
  return settings;
}

/* ---------- practice / exam ---------- */
/* a, b はセッション or null。doneIds は履歴にある id の Set。
 * 戻り値 {win, lose}: doneIds にある方は無かったことにする。u が大きい方が win、同じなら id の辞書順で小さい方。
 * もう一方が lose（同じ id なら lose は null）。 */
function pickSession(a,b,doneIds){
  const ds=doneIds||new Set();
  const A=(a&&!ds.has(a.id))?a:null;
  const B=(b&&!ds.has(b.id))?b:null;
  if(!A&&!B)return {win:null,lose:null};
  if(!A)return {win:B,lose:null};
  if(!B)return {win:A,lose:null};
  if(A.id===B.id)return {win:pickDet(A,B),lose:null};
  const uA=numOr0(A.u),uB=numOr0(B.u);
  if(uA>uB)return {win:A,lose:B};
  if(uB>uA)return {win:B,lose:A};
  if(A.id<B.id)return {win:A,lose:B};
  return {win:B,lose:A};
}

/* ---------- merge ---------- */
function merge(a,b){
  const A=normD(a),B=normD(b);
  const floor=Math.max(A.floor,B.floor);
  const history=mergeHistory(A.history,B.history,floor);
  const doneIds=new Set(history.map(r=>r.id));
  const rv=mergeReview(A.review,B.review,A.reviewDel,B.reviewDel,floor);
  const vv=mergeVocab(A.vocab,B.vocab,A.vocabDel,B.vocabDel,floor);
  const laps=mergeLaps(A.laps,B.laps,floor);
  const seen=mergeSeen(A.seen,B.seen);
  const settings=mergeSettings(A.settings,B.settings);
  const practicePick=pickSession(A.practice,B.practice,doneIds);
  const examPick=pickSession(A.exam,B.exam,doneIds);
  return {
    v:1,
    floor:floor,
    history:history,
    review:rv.review,
    reviewDel:rv.reviewDel,
    vocab:vv.vocab,
    vocabDel:vv.vocabDel,
    laps:laps,
    seen:seen,
    settings:settings,
    practice:practicePick.win,
    exam:examPick.win
  };
}

/* ---------- same ---------- */
function canon(x){
  if(Array.isArray(x))return '['+x.map(canon).join(',')+']';
  if(x&&typeof x==='object'){
    const keys=Object.keys(x).sort();
    return '{'+keys.map(k=>JSON.stringify(k)+':'+canon(x[k])).join(',')+'}';
  }
  return JSON.stringify(x);
}
function same(a,b){
  return canon(normD(a))===canon(normD(b));
}

/* ---------- base64（チャンク分割。巨大でもコールスタックを溢れさせない） ---------- */
function bytesToBase64(bytes){
  let binary='';
  const chunk=0x8000;
  for(let i=0;i<bytes.length;i+=chunk){
    binary+=String.fromCharCode.apply(null,bytes.subarray(i,i+chunk));
  }
  return btoa(binary);
}
function base64ToBytes(b64){
  const binary=atob(b64);
  const len=binary.length;
  const bytes=new Uint8Array(len);
  for(let i=0;i<len;i++)bytes[i]=binary.charCodeAt(i);
  return bytes;
}
async function streamToBytes(readable){
  const reader=readable.getReader();
  const chunks=[];let total=0;
  for(;;){
    const {value,done}=await reader.read();
    if(done)break;
    if(value){chunks.push(value);total+=value.length;}
  }
  const out=new Uint8Array(total);let off=0;
  for(const c of chunks){out.set(c,off);off+=c.length;}
  return out;
}
async function gzip(bytes){
  const cs=new CompressionStream('gzip');
  const writer=cs.writable.getWriter();
  writer.write(bytes);
  writer.close();
  return streamToBytes(cs.readable);
}
async function gunzip(bytes){
  const ds=new DecompressionStream('gzip');
  const writer=ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  return streamToBytes(ds.readable);
}
function canCompress(){
  return typeof CompressionStream!=='undefined'&&typeof btoa==='function';
}

/* ---------- encode / decode ---------- */
async function encode(D){
  const json=JSON.stringify(normD(D));
  if(canCompress()){
    try{
      const bytes=new TextEncoder().encode(json);
      const gz=await gzip(bytes);
      return {enc:'gz64',data:bytesToBase64(gz)};
    }catch(e){/* 圧縮に失敗したら平文にフォールバック */}
  }
  return {enc:'json',data:json};
}
async function decode(obj){
  if(!obj)throw new Error('decode: empty');
  if(obj.enc==='json'){
    return JSON.parse(obj.data);
  }
  if(obj.enc==='gz64'){
    const bytes=base64ToBytes(obj.data);
    const gz=await gunzip(bytes);
    const json=new TextDecoder().decode(gz);
    return JSON.parse(json);
  }
  throw new Error('decode: unknown enc '+obj.enc);
}

/* ---------- コード（匿名の合言葉） ---------- */
function randIndex(n){
  const range=256-(256%n);
  let x;
  do{
    x=crypto.getRandomValues(new Uint8Array(1))[0];
  }while(x>=range);
  return x%n;
}
function makeCode(){
  let s='';
  for(let i=0;i<CODE_LEN;i++)s+=ALPHABET[randIndex(ALPHABET.length)];
  return s;
}
function groupCode(code){
  const s=String(code);
  const parts=[];
  for(let i=0;i<s.length;i+=4)parts.push(s.slice(i,i+4));
  return parts.join('-');
}
function toHalfWidth(s){
  return s.replace(/[！-～]/g,ch=>String.fromCharCode(ch.charCodeAt(0)-0xFEE0));
}
function normCode(s){
  let t=toHalfWidth(String(s==null?'':s));
  t=t.toUpperCase();
  t=t.replace(/[^A-Z0-9]/g,'');
  return t;
}
function isValidCode(s){
  const n=normCode(s);
  if(n.length!==CODE_LEN)return false;
  for(let i=0;i<n.length;i++){
    if(ALPHABET.indexOf(n[i])<0)return false;
  }
  return true;
}

/* ---------- REST クライアント ---------- */
function utf8ByteLength(str){
  return new TextEncoder().encode(str).length;
}
async function safeJson(res){
  try{return await res.json();}catch(e){return null;}
}

function createClient(cfg,store){
  const apiKey=cfg&&cfg.apiKey;
  const projectId=cfg&&cfg.projectId;
  const mem={idToken:null,expiresAt:0};
  let pending=null;

  function docUrl(code){
    return 'https://firestore.googleapis.com/v1/projects/'+encodeURIComponent(projectId)+
      '/databases/(default)/documents/sync/'+encodeURIComponent(code);
  }

  async function signUp(){
    const res=await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signUp?key='+encodeURIComponent(apiKey),{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({returnSecureToken:true})
    });
    if(!res.ok){const e=new Error('signUp failed');e.status=res.status;throw e;}
    const j=await res.json();
    store.set({rt:j.refreshToken,uid:j.localId});
    mem.idToken=j.idToken;
    mem.expiresAt=Date.now()+Number(j.expiresIn)*1000-60000;
    return mem.idToken;
  }
  async function refreshToken(rt){
    const res=await fetch('https://securetoken.googleapis.com/v1/token?key='+encodeURIComponent(apiKey),{
      method:'POST',
      headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body:'grant_type=refresh_token&refresh_token='+encodeURIComponent(rt)
    });
    if(!res.ok){
      if(res.status===400)return null;
      const e=new Error('refresh failed');e.status=res.status;throw e;
    }
    const j=await res.json();
    store.set({rt:j.refresh_token,uid:j.user_id});
    mem.idToken=j.id_token;
    mem.expiresAt=Date.now()+Number(j.expires_in)*1000-60000;
    return mem.idToken;
  }
  async function doAuth(){
    const s=store.get();
    if(s&&s.rt){
      const tok=await refreshToken(s.rt);
      if(tok)return tok;
    }
    return signUp();
  }
  function token(){
    if(mem.idToken&&Date.now()<mem.expiresAt)return Promise.resolve(mem.idToken);
    if(!pending){
      pending=doAuth().then(
        t=>{pending=null;return t;},
        e=>{pending=null;throw e;}
      );
    }
    return pending;
  }

  async function authedFetch(url,opts){
    const o=opts||{};
    const tok1=await token();
    const headers1=Object.assign({},o.headers,{Authorization:'Bearer '+tok1});
    let res;
    try{
      res=await fetch(url,Object.assign({},o,{headers:headers1}));
    }catch(err){const e=new Error('network error');e.status=0;throw e;}
    if(res.status===401){
      mem.idToken=null;mem.expiresAt=0;
      const tok2=await token();
      const headers2=Object.assign({},o.headers,{Authorization:'Bearer '+tok2});
      try{
        res=await fetch(url,Object.assign({},o,{headers:headers2}));
      }catch(err){const e=new Error('network error');e.status=0;throw e;}
    }
    return res;
  }

  async function getDoc(code){
    const res=await authedFetch(docUrl(code),{method:'GET'});
    if(res.status===404)return null;
    if(!res.ok){
      const b=await safeJson(res);
      const e=new Error((b&&b.error&&b.error.message)||('HTTP '+res.status));
      e.status=res.status;
      throw e;
    }
    const j=await res.json();
    const f=j.fields||{};
    return {
      enc:f.enc&&f.enc.stringValue,
      data:f.data&&f.data.stringValue,
      updatedAt:(f.updatedAt&&f.updatedAt.integerValue!=null)?Number(f.updatedAt.integerValue):0,
      updateTime:j.updateTime
    };
  }

  async function putDoc(code,payload,cond){
    const enc=payload&&payload.enc;
    const data=payload&&payload.data;
    if(utf8ByteLength(data)>MAX_DOC_BYTES){
      const e=new Error('data too big');e.tooBig=true;throw e;
    }
    let url=docUrl(code)+'?updateMask.fieldPaths=v&updateMask.fieldPaths=enc&updateMask.fieldPaths=data&updateMask.fieldPaths=updatedAt';
    if(cond){
      if(cond.exists===false)url+='&currentDocument.exists=false';
      else if(cond.updateTime)url+='&currentDocument.updateTime='+encodeURIComponent(cond.updateTime);
    }
    const body=JSON.stringify({fields:{
      v:{integerValue:'1'},
      enc:{stringValue:enc},
      data:{stringValue:data},
      updatedAt:{integerValue:String(Date.now())}
    }});
    const res=await authedFetch(url,{method:'PATCH',headers:{'Content-Type':'application/json'},body:body});
    if(!res.ok){
      const b=await safeJson(res);
      const status=b&&b.error&&b.error.status;
      if(res.status===409||res.status===412||status==='ABORTED'||status==='FAILED_PRECONDITION'||status==='ALREADY_EXISTS'){
        const e=new Error('conflict');e.conflict=true;e.status=res.status;throw e;
      }
      const e=new Error((b&&b.error&&b.error.message)||('HTTP '+res.status));
      e.status=res.status;
      throw e;
    }
    const j=await res.json();
    return {updateTime:j.updateTime};
  }

  async function deleteDoc(code){
    const res=await authedFetch(docUrl(code),{method:'DELETE'});
    if(!res.ok&&res.status!==404){
      const e=new Error('HTTP '+res.status);e.status=res.status;throw e;
    }
    return true;
  }

  return {token:token,getDoc:getDoc,putDoc:putDoc,deleteDoc:deleteDoc};
}

/* ---------- 同期 1 回分 ---------- */
async function cycle(client,code,local,mode){
  let retries=0;
  for(;;){
    const remoteDoc=await client.getDoc(code);
    if(mode==='start'&&remoteDoc){const e=new Error('doc exists');e.exists=true;throw e;}
    if(mode==='connect'&&!remoteDoc){const e=new Error('doc not found');e.notFound=true;throw e;}
    const remote=remoteDoc?await decode(remoteDoc):emptyD();
    const merged=merge(local,remote);
    if(same(remote,merged)){
      return {merged:merged,pushed:false};
    }
    const enc=await encode(merged);
    const cond=remoteDoc?{updateTime:remoteDoc.updateTime}:{exists:false};
    try{
      await client.putDoc(code,enc,cond);
      return {merged:merged,pushed:true};
    }catch(e){
      if(e&&e.conflict){
        retries++;
        if(retries>4)throw e;
        continue;
      }
      throw e;
    }
  }
}

const API={
  merge:merge,
  emptyD:emptyD,
  same:same,
  encode:encode,
  decode:decode,
  makeCode:makeCode,
  groupCode:groupCode,
  normCode:normCode,
  isValidCode:isValidCode,
  pickSession:pickSession,
  createClient:createClient,
  cycle:cycle
};
if(typeof module!=='undefined'&&module.exports){
  module.exports=API;
}else{
  root.TRSync=API;
}

})(typeof self!=='undefined'?self:this);
