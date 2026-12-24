(()=>{
const $=id=>document.getElementById(id);
const API=window.OLIVE_API_URL||'';
const SKEY='olive_att_session_v2',EKEY='olive_att_empid';
const SIMPLE=!!window.OLIVE_SIMPLE,SITE=window.OLIVE_SIMPLE_SITE||'本部';
let S=null,month=null,amonth=null,st=null,shift=SIMPLE?'通常':'日勤',decReq=null,editRec=null;
const store={get(k){try{return localStorage.getItem(k)}catch(e){return null}},set(k,v){try{localStorage.setItem(k,v)}catch(e){}},del(k){try{localStorage.removeItem(k)}catch(e){}}};

const jst=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(new Date());
const hm=s=>s?String(s).slice(5,16).replace('-','/'):'未打刻';
const dur=m=>m===''||m==null?'':Math.floor(m/60)+'時間'+String(m%60).padStart(2,'0')+'分';
const shiftMonth=(m,d)=>{let[y,mo]=m.split('-').map(Number);mo+=d;if(mo<1){mo=12;y--}if(mo>12){mo=1;y++}return y+'-'+String(mo).padStart(2,'0')};
function el(tag,props,...kids){const e=document.createElement(tag);Object.assign(e,props||{});kids.flat().forEach(k=>e.append(k));return e}
function say(id,text,cls){const n=$(id);n.textContent=text||'';n.className='notice'+(cls?' '+cls:'')}
function show(view){['login','main'].forEach(v=>$(v).classList.toggle('hidden',v!==view))}

async function api(action,data){
  if(!API)throw new Error('config.js にAPIのURLが設定されていません');
  let res;const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),data&&data.timeoutMs||45000);
  try{res=await fetch(API,{method:'POST',signal:ctl.signal,body:JSON.stringify({action,token:S&&S.token,...data})})}
  catch(e){const err=new Error(e&&e.name==='AbortError'?'時間がかかっています':'通信できません。電波の良い場所でもう一度お試しください');err.network=true;throw err}
  finally{clearTimeout(timer)}
  let j;try{j=await res.json()}catch(e){throw new Error('サーバーの応答が不正です')}
  if(!j.ok){if(j.code==='AUTH'){logout(j.error)}const err=new Error(j.error);err.handled=j.code==='AUTH';throw err}
  return j;
}
function busy(btns,on){btns.forEach(b=>b.disabled=on)}

/* ---- ログイン ---- */
function logout(msg){S=null;memoHide=false;store.del(SKEY);show('login');$('pin').value='';$('empId').value='';say('loginMsg',msg||'','err')}
$('loginBtn').onclick=async()=>{
  const b=$('loginBtn');busy([b],true);say('loginMsg','');
  try{
    const empId=$('empId').value.trim();
    const j=await api('login',{empId,pin:$('pin').value});
    S={token:j.token,user:j.user,conf:j.conf};store.set(SKEY,JSON.stringify(S));$('pin').value='';
    start();
  }catch(e){if(!e.handled)say('loginMsg',e.message,'err')}finally{busy([b],false)}
};
$('pin').addEventListener('keydown',e=>{if(e.key==='Enter')$('loginBtn').click()});
$('logoutTop').onclick=()=>{if(confirm('ログアウトしますか？'))logout()};
$('logout').onclick=()=>{$('menuDlg').dataset.force='';$('menuDlg').close();logout()};

function start(){
  show('main');$('who').textContent=S.user.name;
  $('tabs').classList.toggle('hidden',!S.user.admin);
  $('site').replaceChildren(...S.conf.sites.map(s=>el('option',{value:s,textContent:s})));
  const last=store.get('olive_att_site_'+S.user.id);if(last&&S.conf.sites.includes(last))$('site').value=last;
  const shiftList=SIMPLE?['通常']:S.conf.shifts.filter(s=>s!=='通常');
  $('pickRow').classList.toggle('hidden',SIMPLE);$('rqShiftRow').classList.toggle('hidden',SIMPLE);
  $('rqShift').replaceChildren(...shiftList.map(s=>el('option',{value:s,textContent:s})));
  $('shiftSeg').replaceChildren(...shiftList.map(s=>el('button',{type:'button',textContent:s,onclick:()=>{shift=s;paintShift()}})));
  paintShift();month=jst().slice(0,7);amonth=month;showTab('punch');
  if(S.user.mustChange)openMenu(true);
}
function paintShift(){[...$('shiftSeg').children].forEach(b=>b.classList.toggle('on',b.textContent===shift))}

/* ---- 打刻 ---- */
async function refresh(){
  try{st=await api('status',{month});render()}
  catch(e){if(!e.handled)say('msg',e.message,'err')}
}
// 退勤の直後は誤って出勤を押さないよう、数分だけ「出勤する」を止める
const INLOCK_MIN=1;let inLockT=null;
function applyInLock(){
  clearTimeout(inLockT);
  let left=0;
  if(!st.open){
    const last=(st.records||[]).filter(r=>r.outAt).map(r=>String(r.outAt)).sort().pop();
    if(last){const t=new Date(last.replace(' ','T')+'+09:00').getTime();left=t+INLOCK_MIN*60000-Date.now()}
  }
  const lock=!!st.open||(left>0&&left<=INLOCK_MIN*60000);
  $('inBtn').disabled=lock;
  if(!st.open&&lock){
    $('inBtn').textContent='出勤する（退勤直後のため少しお待ちください）';
    inLockT=setTimeout(applyInLock,Math.min(left+500,30000));
  }else $('inBtn').textContent='出勤する';
}
let histMonths=6,mcache={},openM=new Set();
const sumText=recs=>{
  const days=new Set(recs.map(r=>String(r.inAt).slice(0,10))).size;
  const w=recs.reduce((a,r)=>a+(Number(r.work)||0),0);
  return recs.length?`${recs.length}件　${days}日　実労働 ${dur(w)}`:'記録なし';
};
function recCard(r){
  const tagCls=r.state==='打刻漏れ'?' warn':'';
  const d=el('div',{className:'history'});
  d.append(el('b',{textContent:`${String(r.inAt).slice(5,10).replace('-','/')}　${r.shift}`}),el('span',{className:'tag'+tagCls,textContent:r.state}));
  d.append(document.createTextNode(`\n出勤：${hm(r.inAt)}　退勤：${hm(r.outAt)}\n勤務先：${r.site||'-'}`+(r.outAt?`　休憩：${r.brk}分　実労働：${dur(r.work)}`:'')));
  d.append(el('div',{},el('button',{className:'secondary small',textContent:'修正を申請',onclick:()=>openReq(r)})));
  return d;
}
function fillMonth(m,body,sum){
  const recs=m===month?st.records:mcache[m];
  body.replaceChildren();
  if(!recs){body.textContent='読み込み中…';return}
  sum.textContent=sumText(recs);
  if(!recs.length)body.textContent='この月の記録はありません';
  recs.forEach(r=>body.append(recCard(r)));
}
function renderHistory(){
  const h=$('history');h.replaceChildren();
  for(let i=0;i<histMonths;i++){
    const m=shiftMonth(month,-i);
    const det=el('details',{className:'mon'});
    const sum=el('span',{className:'msum'});
    const body=el('div');
    det.append(el('summary',{},el('b',{textContent:m.replace('-','年')+'月'}),sum),body);
    const known=m===month?st.records:mcache[m];
    sum.textContent=known?sumText(known):'タップで表示';
    if(known)fillMonth(m,body,sum);
    det.open=m===month||openM.has(m);
    det.addEventListener('toggle',async()=>{
      if(!det.open){openM.delete(m);return}
      openM.add(m);
      if(m===month||mcache[m]){fillMonth(m,body,sum);return}
      fillMonth(m,body,sum);
      try{const j=await api('status',{month:m});mcache[m]=j.records;fillMonth(m,body,sum)}
      catch(e){if(!e.handled)body.textContent=e.message}
    });
    h.append(det);
  }
  if(histMonths<36)h.append(el('button',{className:'secondary small',textContent:'さらに前の月を見る',onclick:()=>{histMonths+=6;renderHistory()}}));
}
function render(){
  {
    const o=st.open;
    const today=jst().slice(0,10),last=(st.records||[]).filter(r=>r.outAt&&String(r.outAt).slice(0,10)===today).map(r=>String(r.outAt)).sort().pop();
    $('state').textContent=o?'勤務中':last?'退勤しました':'まだ出勤していません';
    $('stcard').className='stcard '+(o?'on':last?'off':'');
    const oh=o?(Date.now()-new Date(String(o.inAt).replace(' ','T')+'+09:00').getTime())/36e5:0;
    $('stsub').textContent=o?(oh>16?`${hm(o.inAt)} に出勤したままです。退勤を押し忘れていたら「打刻漏れ・修正を申請する」から直してください`:`${hm(o.inAt)} に出勤しました`):last?`${hm(last)} に退勤しました`:'仕事を始めるときに「出勤する」を押してください';
    $('stsub').classList.toggle('warnT',!!o&&oh>16);
    // いま押すボタンだけを大きく出す（二重に押さないように）
    $('inBtn').classList.toggle('hidden',!!o);$('outBtn').classList.toggle('hidden',!o);
    memoBox();
    $('inForm').classList.toggle('hidden',!!o);
    $('outBtn').disabled=!o;applyInLock();
    renderHistory();
    const q=$('myReqs');q.replaceChildren();
    if(!st.requests.length)q.textContent='申請はありません';
    for(const r of st.requests){
      const cls=r.state==='承認'?'':r.state==='却下'?' ng':' warn';
      const d=el('div',{className:'history'});
      d.append(el('b',{textContent:`${hm(r.newIn)} → ${hm(r.newOut)}`}),el('span',{className:'tag'+cls,textContent:r.state}));
      d.append(document.createTextNode(`\n理由：${r.reason}`+(r.comment?`\nコメント：${r.comment}`:'')));
      q.append(d);
    }
  }
}
$('inBtn').onclick=()=>doPunch('in');$('outBtn').onclick=()=>doPunch('out');
let punching=false,busyTimer=null;
const newRid=()=>(crypto.randomUUID?crypto.randomUUID():Date.now()+'-'+Math.random().toString(36).slice(2));
function showBusy(text){
  $('busyText').textContent=text;$('busy').classList.remove('hidden');
  const t0=Date.now();$('busySec').textContent='';
  busyTimer=setInterval(()=>{const s=Math.floor((Date.now()-t0)/1000);$('busySec').textContent=s>=2?s+'秒':''},500);
}
function hideBusy(){clearInterval(busyTimer);$('busy').classList.add('hidden')}
function showDone(text,sub,ng){
  const d=$('done');d.className='done'+(ng?' ng':'');d.textContent=text;
  if(sub){const s=document.createElement('small');s.textContent=sub;d.append(s)}
  d.scrollIntoView({block:'nearest'});
  clearTimeout(showDone.t);if(!ng)showDone.t=setTimeout(()=>d.classList.add('hidden'),15000);
}
const siteVal=()=>SIMPLE?SITE:$('site').value;
async function doPunch(type){
  if(punching)return;
  const label=type==='in'?'出勤':'退勤';
  const extra=type==='in'&&!SIMPLE?`\n${shift}／${$('site').value}`:'';
  if(!confirm(label+'を記録しますか？'+extra))return;
  punching=true;showBusy(label+'を記録しています…');say('msg','');$('done').classList.add('hidden');
  const rid=newRid();
  try{
    if(type==='in'&&!SIMPLE)store.set('olive_att_site_'+S.user.id,$('site').value);
    const j=await api('punch',{type,shift,site:siteVal(),rid});
    month=j.month;st={...(st||{requests:[]}),month:j.month,open:j.open,records:j.records};render();
    hideBusy();
    showDone('✓ '+label+'を記録しました',j.at.slice(0,10).replace(/-/g,'/')+' '+j.at.slice(11,16));
    if(navigator.vibrate)navigator.vibrate(60);
  }catch(e){
    if(e.handled){hideBusy();return}
    // 通信が切れた・遅すぎた場合は、記録されたかを確認して知らせる(同じ rid なので再送しても二重にならない)
    if(e.network){
      showBusy('記録されたか確認しています…');
      try{
        const j=await api('punch',{type,shift,site:siteVal(),rid,timeoutMs:30000});
        month=j.month;st={...(st||{requests:[]}),month:j.month,open:j.open,records:j.records};render();
        hideBusy();showDone('✓ '+label+'を記録しました',j.at.slice(0,10).replace(/-/g,'/')+' '+j.at.slice(11,16));
        punching=false;return;
      }catch(e2){if(e2.handled){hideBusy();punching=false;return}}
    }
    hideBusy();await refresh();
    showDone('記録できていません',(e.message||'')+'\n電波を確認して、もう一度押してください',true);
  }finally{punching=false}
}

/* ---- 修正申請 ---- */
const toLocal=s=>s?String(s).slice(0,16).replace(' ','T'):'';
function openReq(r){
  memoUse=[];
  editRec=r||null;say('rqMsg','');
  $('reqTarget').textContent=r?`対象：${hm(r.inAt)}　${r.shift}`:'打刻をし忘れた日の勤務を追加します';
  $('rqShift').value=SIMPLE?'通常':(r?r.shift:shift);if(!$('rqShift').value)$('rqShift').selectedIndex=0;$('rqIn').value=toLocal(r&&r.inAt);$('rqOut').value=toLocal(r&&r.outAt);$('rqReason').value='';
  $('reqDlg').showModal();
}
$('addReq').onclick=()=>openReq(null);
$('rqCancel').onclick=()=>$('reqDlg').close();
$('reqForm').onsubmit=async ev=>{
  ev.preventDefault();say('rqMsg','送信中…');
  try{
    await api('requestCorrection',{recordId:editRec&&editRec.id,newIn:$('rqIn').value,newOut:$('rqOut').value,shift:$('rqShift').value,reason:$('rqReason').value});
    if(memoUse.length){memoSave(memos().filter(m=>!memoUse.includes(m.t)));memoUse=[]}
    $('reqDlg').close();mcache={};await refresh();say('msg','修正を申請しました。岩久保の承認をお待ちください','ok');
  }catch(e){if(!e.handled)say('rqMsg',e.message,'err')}
};

/* ---- PINを忘れたとき：時刻をこの端末に残し、ログイン後に「打刻漏れの申請」へ入れる ----
   サーバーには送りません（本人の確認ができないため）。名前や番号も残しません */
const MEMO='olive_att_memo';
const memos=()=>{try{return(JSON.parse(store.get(MEMO)||'[]')||[]).filter(m=>Date.now()-m.t<14*864e5)}catch(e){return[]}};
const memoSave=a=>a.length?store.set(MEMO,JSON.stringify(a.slice(-10))):store.del(MEMO);
const memoTxt=m=>`${m.k}　${m.at.slice(5,16).replace('-','/')}`;
function memoList(){
  const a=memos(),b=$('memoList');b.replaceChildren();if(!a.length)return;
  b.append(el('h2',{textContent:'この端末に残した時刻'}));
  a.forEach((m,i)=>b.append(el('div',{className:'memo'},el('b',{textContent:memoTxt(m)}),el('button',{type:'button',className:'secondary small',textContent:'消す',onclick:()=>{const x=memos();x.splice(i,1);memoSave(x);memoList()}}))));
}
$('forgotBtn').onclick=()=>{memoList();$('fgtDlg').showModal()};$('fgtClose').onclick=()=>$('fgtDlg').close();
$('fgtDlg').querySelectorAll('[data-memo]').forEach(b=>b.onclick=()=>{
  const a=memos(),k=b.dataset.memo,l=a[a.length-1];
  if(l&&l.k===k&&Date.now()-l.t<6e4)return;               // 続けて押しても1つだけ
  a.push({k,at:jst(),t:Date.now()});memoSave(a);
  if(!memos().some(m=>m.t===a[a.length-1].t)){say('loginMsg','この端末には残せませんでした。時刻を紙に書いてください','err');$('fgtDlg').close();return}
  memoList();$('memoList').scrollIntoView({block:'nearest'});
});
function memoBox(){
  const a=memos(),b=$('memoBox');b.classList.toggle('hidden',!a.length||memoHide);b.replaceChildren();if(!a.length||memoHide)return;
  b.append(el('b',{textContent:'PINなしで残した時刻があります'}),...a.map(m=>el('div',{textContent:memoTxt(m)})));
  const i=a.find(m=>m.k==='出勤'),o=a.find(m=>m.k==='退勤'&&(!i||m.t>i.t));
  b.append(el('button',{className:'button',type:'button',textContent:'この時刻で申請する',onclick:()=>{openReq(null);if(i)$('rqIn').value=toLocal(i.at);if(o)$('rqOut').value=toLocal(o.at);$('rqReason').value='PINを忘れたため、端末に残した時刻';memoUse=[i,o].filter(Boolean).map(m=>m.t)}}),
    el('button',{className:'secondary wide',type:'button',textContent:'自分の記録ではない',onclick:()=>{memoHide=true;memoBox()}}));
}
let memoUse=[],memoHide=false;   // 共用の端末で、ほかの人の控えを消してしまわないように、隠すだけにする

/* ---- 設定(PIN) ---- */
function openMenu(force){
  say('pinMsg',force?'初回ログインです。新しいPINを設定してください':'');
  $('menuClose').classList.toggle('hidden',!!force);$('oldPin').value='';$('newPin').value='';
  $('menuDlg').dataset.force=force?'1':'';
  $('menuDlg').showModal();
}
$('menuBtn').onclick=()=>openMenu(false);$('menuClose').onclick=()=>$('menuDlg').close();
$('menuDlg').addEventListener('cancel',e=>{if($('menuDlg').dataset.force)e.preventDefault()});
$('pinBtn').onclick=async()=>{
  try{
    const j=await api('changePin',{oldPin:$('oldPin').value,newPin:$('newPin').value});
    S.token=j.token;S.user.mustChange=false;store.set(SKEY,JSON.stringify(S));
    $('menuDlg').dataset.force='';$('menuDlg').close();say('msg','PINを変更しました','ok');
  }catch(e){if(!e.handled)say('pinMsg',e.message,'err')}
};

/* ---- 管理者 ---- */
function showTab(t){
  $('punchView').classList.toggle('hidden',t!=='punch');$('adminView').classList.toggle('hidden',t!=='admin');
  $('tabPunch').classList.toggle('on',t==='punch');$('tabAdmin').classList.toggle('on',t==='admin');
  (t==='punch'?refresh:adminRefresh)();
}
$('tabPunch').onclick=()=>showTab('punch');$('tabAdmin').onclick=()=>showTab('admin');
let adminData=null;
async function adminRefresh(){
  if(!S.user.admin)return;
  try{
    const [rq,mo]=await Promise.all([api('adminRequests',{state:'申請中'}),api('adminMonth',{month:amonth})]);
    adminData=mo;
    const p=$('pending');p.replaceChildren();
    if(!rq.requests.length)p.textContent='承認待ちはありません';
    for(const r of rq.requests){
      const d=el('div',{className:'history'});
      d.append(el('b',{textContent:`${r.name}　${r.newShift}`}),document.createTextNode(`\n${r.recordId?`修正前：${hm(r.oldIn)} → ${hm(r.oldOut)}\n`:'新規追加\n'}修正後：${hm(r.newIn)} → ${hm(r.newOut)}\n理由：${r.reason}`));
      d.append(el('div',{},el('button',{className:'secondary small',textContent:'判断する',onclick:()=>openDec(r)})));
      p.append(d);
    }
    $('amonthLabel').textContent=amonth.replace('-','年')+'月';
    const by={};
    for(const r of mo.records){const k=r.empId;(by[k]=by[k]||{name:r.name,days:0,work:0,open:0});by[k].days++;by[k].work+=Number(r.work)||0;if(r.state==='勤務中'||r.state==='打刻漏れ')by[k].open++}
    // 要確認の一覧: 打刻漏れ、または出勤から24時間以上たっても退勤がない記録
    const nowMs=Date.now(),warn=mo.records.filter(r=>r.state==='打刻漏れ'||(r.state==='勤務中'&&nowMs-new Date(String(r.inAt).replace(' ','T')+'+09:00').getTime()>24*3600000));
    const wl=$('warnList');wl.replaceChildren();
    if(!warn.length)wl.textContent='要確認の記録はありません';
    else{const wt=el('table');wt.append(el('tr',{},el('th',{textContent:'氏名'}),el('th',{textContent:'出勤'}),el('th',{textContent:'区分'}),el('th',{textContent:'状態'})));
      warn.forEach(r=>wt.append(el('tr',{},el('td',{textContent:r.name}),el('td',{textContent:hm(r.inAt)}),el('td',{textContent:r.shift}),el('td',{textContent:r.state==='勤務中'?'退勤なし':r.state}))));
      wl.append(wt)}
    const tb=el('table');tb.append(el('tr',{},el('th',{textContent:'氏名'}),el('th',{textContent:'回数'}),el('th',{textContent:'実労働'}),el('th',{textContent:'要確認'})));
    Object.values(by).forEach(v=>tb.append(el('tr',{},el('td',{textContent:v.name}),el('td',{textContent:v.days}),el('td',{textContent:dur(v.work)}),el('td',{textContent:v.open?v.open+'件':''}))));
    $('summary').replaceChildren(Object.keys(by).length?tb:'この月の記録はありません');
    $('resetSel').replaceChildren(...mo.employees.filter(e=>e.active).map(e=>el('option',{value:e.id,textContent:`${e.id} ${e.name}${e.pinSet?'':'（PIN未発行）'}`})));
  }catch(e){if(!e.handled)say('amsg',e.message,'err')}
}
$('aprev').onclick=()=>{amonth=shiftMonth(amonth,-1);adminRefresh()};$('anext').onclick=()=>{amonth=shiftMonth(amonth,1);adminRefresh()};
function openDec(r){
  decReq=r;say('decMsg','');$('decComment').value='';
  $('decBody').textContent=`${r.name}　${r.newShift}\n${r.recordId?`修正前：${hm(r.oldIn)} → ${hm(r.oldOut)}\n`:'新規追加\n'}修正後：${hm(r.newIn)} → ${hm(r.newOut)}\n理由：${r.reason}`;
  $('decDlg').showModal();
}
$('decCancel').onclick=()=>$('decDlg').close();
const decide=async decision=>{
  try{
    await api('adminDecide',{requestId:decReq.id,decision,comment:$('decComment').value});
    $('decDlg').close();say('amsg',decision+'しました','ok');adminRefresh();
  }catch(e){if(!e.handled)say('decMsg',e.message,'err')}
};
$('decOk').onclick=()=>decide('承認');$('decNg').onclick=()=>decide('却下');
$('resetBtn').onclick=async()=>{
  const sel=$('resetSel'),name=sel.selectedOptions[0]&&sel.selectedOptions[0].textContent;
  if(!name||!confirm(name+' のPINを再発行します。よろしいですか？'))return;
  try{const j=await api('adminResetPin',{empId:sel.value});alert(`${j.name} さんの新しいPIN：${j.pin}\n（この画面を閉じると再表示できません。本人に直接伝えてください）`);adminRefresh()}
  catch(e){if(!e.handled)say('amsg',e.message,'err')}
};
$('csv').onclick=()=>{
  if(!adminData)return;
  const rows=[['従業員ID','氏名','勤務区分','勤務先','出勤','退勤','休憩分','実労働分','状態'],...adminData.records.map(r=>[r.empId,r.name,r.shift,r.site,r.inAt,r.outAt,r.brk,r.work,r.state])];
  const csv='﻿'+rows.map(r=>r.map(v=>'"'+String(v??'').replaceAll('"','""')+'"').join(',')).join('\r\n');
  const a=el('a',{href:URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'})),download:`打刻_${amonth}.csv`});a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
};

/* ---- 起動 ---- */
setInterval(()=>{$('clock').textContent=jst()},1000);$('clock').textContent=jst();
if(!API)$('config-warn').hidden=false;
try{S=JSON.parse(store.get(SKEY)||'null')}catch(e){S=null}
if(S&&S.token)start();else{show('login');$('empId').value=''}
store.del(EKEY);
if('serviceWorker' in navigator)navigator.serviceWorker.register('./sw.js').catch(()=>{});

/* ---- 最新版への自動更新（アイコンから開いたとき・裏から戻ったとき、新しい版があれば読み込み直す） ---- */
const VERKEY='olive_att_reloaded_ver';
const myVer=(document.querySelector('meta[name="app-ver"]')||{}).content||'';
let lastChk=0;
if($('verLabel'))$('verLabel').textContent=myVer?'版 '+myVer:'';
function busyNow(){return !$('busy').classList.contains('hidden')||!!document.querySelector('dialog[open]')||['empId','pin','oldPin','newPin','rqReason','decComment'].some(id=>$(id)&&$(id).value)}
async function checkNewVersion(){
  const now=Date.now();
  if(!myVer||document.visibilityState!=='visible'||navigator.onLine===false||now-lastChk<30000)return;
  lastChk=now;
  try{
    const r=await fetch('./index.html?chk='+now,{cache:'no-store'});
    if(!r.ok)return;
    const m=/<meta name="app-ver" content="([^"]*)"/.exec(await r.text());
    const latest=m&&m[1];
    if(!latest||latest===myVer)return;
    if(busyNow()){lastChk=0;return}            // 入力中・通信中は読み込み直さない（次の機会に）
    let tried='';try{tried=sessionStorage.getItem(VERKEY)||''}catch(e){}
    if(tried===latest)return;                   // 同じ版で読み込み直しを繰り返さない
    try{sessionStorage.setItem(VERKEY,latest)}catch(e){}
    try{const reg=navigator.serviceWorker&&await navigator.serviceWorker.getRegistration();if(reg)await reg.update()}catch(e){}
    location.reload();
  }catch(e){}
}
document.addEventListener('visibilitychange',checkNewVersion);
window.addEventListener('pageshow',checkNewVersion);
window.addEventListener('focus',checkNewVersion);
setInterval(checkNewVersion,10*60*1000);
checkNewVersion();
})();
