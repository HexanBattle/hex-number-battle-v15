'use strict';
const $=id=>document.getElementById(id);
const t=(k,v)=>window.I18N.t(k,v);
window.I18N.init();
const ICONS={lock:'🔒',bomb:'💣',reverse:'⇄',seal:'⛔',boost:'⬆',weaken:'⬇',wild:'★',extra:'↺',swap:'⇋',copy:'⧉',repair:'✚'};
let mode='room', session=null, state=null, selected=null, poll=null, gameMenuOpen=false;
let deviceId=localStorage.getItem('hexDeviceId');
if(!deviceId){deviceId=Math.random().toString(36).slice(2)+Date.now();localStorage.setItem('hexDeviceId',deviceId);}
$('name').value=localStorage.getItem('hexName')||'';

async function api(path,body){
  const r=await fetch(path,{method:body?'POST':'GET',credentials:'same-origin',
    headers:{'Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined});
  const d=await r.json().catch(()=>({}));
  if(!r.ok) throw new Error(d.message||d.error||('HTTP '+r.status));
  return d;
}
let histShown=3, histShownFor=null;
let currentUser=null, authProviders={}, profileRefreshedFor=null;
let leavePromptShown=false, suppressLeavePrompt=false, lastGuestLevel=null;
const providerLabel=p=>p==='email'?t('emailWord'):p==='guest'?t('guest'):p==='google'?'Google':'Apple';
function friendlyError(msg){
  const map={out_of_energy:t('outEnergy'),opponent_out_of_energy:t('outEnergyOpponent'),game_not_finished:t('draw'),tickets_full:t('outEnergy'),room_not_found:t('joinPlaceholder'),
    room_full:t('joinPlaceholder'),waiting_for_opponent:t('waitingJoin'),
    game_finished:t('draw'),not_your_turn:t('oppTurn'),
    card_not_in_hand:t('pickCard'),cell_occupied:t('coachSelected'),
    cell_not_found:t('coachSelected'),not_enough_tokens:t('errNotEnoughTokens'),
    shop_not_configured:t('shopSoon'),guest_must_bind:t('buyGuest'),
    player_not_found:t('friendNotFound'),multiple_matches:t('friendMultiple'),
    cannot_add_self:t('friendSelf'),not_friends:t('friendNotFound'),
    room_not_waiting:t('friendJoinDeclined'),room_not_in_game:t('spectateUnavailable'),
    cannot_spectate_own_game:t('spectateUnavailable'),spectators_full:t('spectateUnavailable'),
    login_required:t('buyLogin'),copy_choice_required:t('copyChoose'),copy_choice_invalid:t('copyChoose')};
  return map[msg]||t('serverFail');
}
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
// Bottom-nav views: home is play-first; profile/shop/offers/help are
// separate screens so the lobby is never one long scroll.
function showView(name){
  for(const v of ['home','profile','shop','offers','help'])
    $('view-'+v).classList.toggle('hidden',v!==name);
  document.querySelectorAll('#bottomNav .navbtn').forEach(b=>{
    b.classList.toggle('active',b.dataset.view===name);
    if(b.dataset.view===name)b.setAttribute('aria-current','page');
    else b.removeAttribute('aria-current');});
  window.scrollTo({top:0});
}
document.querySelectorAll('#bottomNav .navbtn').forEach(b=>
  b.onclick=()=>showView(b.dataset.view));
$('playerBar').onclick=()=>showView('profile');
// Player-facing login state: only configured methods get active buttons.
// Unconfigured methods never appear as grey disabled buttons (players read
// those as broken); they collapse into one small "即將推出" note.
function authUiState(providers,u){
  const bound=p=>!!(u&&u.providers.includes(p));
  const show={google:!!providers.google&&!bound('google'),
    apple:!!providers.apple&&!bound('apple'),
    email:!!providers.email&&!bound('email')};
  const anyFormal=show.google||show.apple||show.email;
  const anyConfigured=!!(providers.google||providers.apple||providers.email);
  const rewardClaimed=!!(u&&u.bindingRewardClaimed);
  // Unconfigured providers are not choices and are not named in player UI
  // (Apple/Google/email code stays server-side for later activation).
  return {show,anyFormal,anyConfigured,
    comingSoon:!anyConfigured&&!rewardClaimed?t('formalSoonReward'):'',
    guest:!u,rewardClaimed,rewardEligible:!rewardClaimed,rewardTokens:100,
    rewardText:rewardClaimed?t('rewardClaimed')
      :anyConfigured?t('reward'):t('formalSoonReward')};
}
// Guest progress worth protecting: any XP/level/match, or tokens/credits
// changed from the starter state. Bound accounts and fresh guests: no prompt.
function guestHasProgress(u){
  if(!u||!u.guestOnly) return false;
  if(typeof u.hasProgress==='boolean') return u.hasProgress;
  return (u.xp||0)>0||(u.level||1)>1||
    (u.wins||0)+(u.losses||0)+(u.draws||0)>0||(u.history||[]).length>0||
    (u.matchCount||0)>0||u.tokens!==300||(u.revealCredits||0)>0||
    (u.unlockedSpecials||[]).length>0;
}
function guestProgressText(u){
  const record=(u.wins||0)+(u.losses||0)+(u.draws||0)>0
    ?' · '+t('record',{w:u.wins||0,l:u.losses||0,d:u.draws||0}):'';
  return t('guestProgress',{level:u.level||1,xp:u.xp||0,record});
}
function updateGuestReminders(){
  const u=currentUser, show=guestHasProgress(u);
  const banner=$('guestBanner'), gameBox=$('guestGameReminder');
  if(banner){
    banner.classList.toggle('hidden',!show);
    if(show){
      $('guestBannerText').textContent=guestProgressText(u);
      const ui=authUiState(authProviders,u);
      const actions=[];
      if(ui.show.google)actions.push('<a class="authbtn" data-bind-link href="/auth/google?device='+encodeURIComponent(deviceId)+'">'+t('bindGoogleKeep')+'</a>');
      if(ui.show.apple)actions.push('<a class="authbtn" data-bind-link href="/auth/apple?device='+encodeURIComponent(deviceId)+'">'+t('bindAppleKeep')+'</a>');
      if(ui.show.email)actions.push('<button class="authbtn" type="button" data-bind-email>'+t('bindEmailKeep')+'</button>');
      if(!actions.length)actions.push('<span class="authnote">'+t('formalSoon')+'</span>');
      $('guestBannerActions').innerHTML=actions.join('');
    }
  }
  if(gameBox){
    const finished=!!(state&&state.gameStatus==='finished');
    gameBox.classList.toggle('hidden',!(show&&finished));
    if(show&&finished)$('guestGameReminderText').textContent=
      t('gameFinishedGuest',{text:guestProgressText(u)});
  }
}
// Native leave confirmation for guests with progress. Browsers usually show
// their own generic wording and ignore custom text, but the prompt itself
// gives the player a chance to stay and bind. Shown at most once per page
// session (choosing "stay" must not nag on every later navigation attempt),
// and never for bound accounts or guests with no progress. Navigating to a
// login/bind provider is not "leaving", so those clicks suppress it.
window.addEventListener('beforeunload',e=>{
  if(suppressLeavePrompt||leavePromptShown||!guestHasProgress(currentUser))return;
  leavePromptShown=true;
  e.preventDefault();
  e.returnValue=t('leavePrompt');
  return e.returnValue;
});
document.addEventListener('click',e=>{
  if(e.target.closest('[data-bind-link],#googleBtn,#appleBtn'))suppressLeavePrompt=true;
  if(e.target.closest('[data-bind-email]')){
    showView('profile');
    const input=$('emailInput');
    if(input)setTimeout(()=>input.focus(),60);
  }
});
function renderAuth(){
  const u=currentUser;
  const ui=authUiState(authProviders,u);
  for(const [id,key,label] of [['googleBtn','google','Google'],['appleBtn','apple','Apple']]){
    const el=$(id);
    el.textContent=t(!u?(key==='google'?'googleNew':'appleNew'):(key==='google'?'googleBind':'appleBind'));
    el.classList.toggle('hidden',!ui.show[key]);
  }
  $('authButtons').classList.toggle('hidden',!(ui.show.google||ui.show.apple));
  $('emailBox').classList.toggle('hidden',!ui.show.email);
  $('emailLabel').textContent=t(!u?'emailNew':'emailBind');
  $('emailBtn').textContent=t(u?'sendBindLink':'sendLoginLink');
  $('emailBtn').disabled=false;
  $('newAccountTitle').textContent=t(!u?'newAccount':(u.guestOnly?'bindFormal':'bindOther'));
  $('newAccountTitle').classList.toggle('hidden',!ui.anyFormal);
  const rewardBox=$('bindingRewardBox');
  rewardBox.textContent=ui.rewardText;
  rewardBox.classList.toggle('claimed',ui.rewardClaimed);
  $('guestBtn').classList.toggle('hidden',!ui.guest);
  $('guestNote').classList.toggle('hidden',!ui.guest);
  $('guestChoice').classList.toggle('hidden',!ui.guest);
  // Home choices stay compact: guest vs new account before login,
  // bind-for-reward while guest, hidden once formally bound + claimed.
  const choices=$('accountChoices');
  const showChoices=!u||u.guestOnly||(ui.rewardEligible&&ui.anyFormal);
  choices.classList.toggle('hidden',!showChoices);
  $('homeGuestBtn').classList.toggle('hidden',!!(u&&!u.guestOnly));
  $('homeGuestBtn').textContent=t(u&&u.guestOnly?'guestTrying':'guestTry');
  // No configured provider -> no new-account button implying login is open.
  $('homeNewAccountBtn').classList.toggle('hidden',!ui.anyFormal);
  choices.style.gridTemplateColumns=ui.anyFormal?'': '1fr';
  $('homeNewAccountBtn').textContent=t(!u?'newAccountReward':'bindRewardBtn');
  $('comingSoon').textContent=ui.comingSoon;
  $('comingSoon').classList.toggle('hidden',!ui.comingSoon);
  $('logoutBtn').classList.toggle('hidden',!u);
  if(!u){
    $('authStatus').textContent=t(ui.anyFormal?'authChoose':'authGuestFirst');
    $('boundBox').innerHTML=''; $('profileBox').innerHTML='';
    updateGuestReminders();
    $('offersList').innerHTML='<div>'+t('offersEmptyLogin')+'</div>';
    loadShop();
    $('playerName').textContent=$('name').value||t('player');
    $('playerStatus').textContent=t('notLoggedIn');
    $('wallet').textContent=t('tapPlay');
    updateFriendsUi();
    return;
  }
  $('authStatus').textContent=t(u.guestOnly?'guestPlaying':'loggedIn')+'：'+u.name+
    (u.email?'（'+u.email+'）':'')+
    (u.guestOnly?t(ui.anyFormal?'guestBindNote':'guestLaterNote'):'');
  $('boundBox').innerHTML=u.providers.filter(p=>p!=='guest').map(p=>
    `<span class="chip">${t('bound',{provider:providerLabel(p)})}</span>`).join('');
  const pct=u.xpForNextLevel?Math.min(100,Math.round(u.xpIntoLevel/u.xpForNextLevel*100)):100;
  const histAll=u.history||[];
  if(histShownFor!==u.id){histShownFor=u.id;histShown=3;}
  const hist=histAll.slice(0,histShown).map(h=>{
    const d=new Date(h.at), date=isNaN(d)?'':d.toLocaleDateString(window.I18N.lang);
    const res=t(h.result==='win'?'win':h.result==='draw'?'drawWord':'loss');
    const opp=h.opponentType==='ai'?t('computer'):h.opponentType==='local'?t('localOpponent'):esc(h.opponentName||t('player'));
    return `<li>${date} · ${res} ${h.scoreFor}:${h.scoreAgainst} ${t('vs')} ${opp} (${t(h.boardSize===50?'long':h.boardSize===36?'medium':'short')}) · +${h.xpEarned} XP${h.tokensEarned?' · +'+h.tokensEarned+' '+t('tokens'):''}</li>`;
  }).join('');
  $('profileBox').innerHTML=
    `<div>Lv ${u.level} · ${u.xp} XP${u.xpForNextLevel?t('levelProgress',{n:u.xpForNextLevel-u.xpIntoLevel}):t('maxLevel')}</div>`+
    `<div class="xpbar"><i style="width:${pct}%"></i></div>`+
    `<div>${t('record',{w:u.wins,l:u.losses,d:u.draws})}</div>`+
    (hist?`<div class="historyhead"><span>${t('recent')}</span>${histAll.length>3?`<button type="button" id="histToggle" class="histbtn" aria-expanded="${histShown>3}" aria-label="${t(histShown>3?'collapseHistory':'expandHistory')}">${histShown>3?'▲':'▼'}</button>`:''}</div><ul class="history">${hist}</ul>${histShown>=10&&histShown<histAll.length?`<button type="button" id="histMore" class="histmore">${t('showMore')}</button>`:''}`:'<div>'+t('noHistory')+'</div>');
  const ht=$('histToggle'); if(ht)ht.onclick=()=>{histShown=histShown>3?3:10;renderAuth();};
  const hm=$('histMore'); if(hm)hm.onclick=()=>{histShown+=10;renderAuth();};
  $('playerName').textContent=u.name||t('player');
  $('playerStatus').textContent=t(u.guestOnly?'guest':'loggedIn');
  $('wallet').textContent=`Lv ${u.level} · 🎟️${u.energy}/${u.energyCap} · 🪙${u.tokens}`+
    (u.revealCredits?' · '+t('revealCredits',{n:u.revealCredits}):'');
  loadOffers(); loadShop();
  updateFriendsUi();
  updateGuestReminders();
  if(u.name&&u.name!=='玩家'&&!$('name').value)$('name').value=u.name;
}

const offerLabel=type=>t({token_grant:'offerToken',energy_grant:'offerEnergy',discount_coupon:'offerDiscount',free_reveal:'offerReveal',special_unlock:'offerSpecial'}[type]||'offerToken');

let shopCurrency='hkd', shopData=null;
const fmtPrice=(minor,cur)=>cur==='hkd'?'HK$'+(minor/100).toFixed(2):'NT$'+(minor/100).toFixed(0);
async function loadShop(){
  try{
    shopData=await api('/api/shop');
    const mode=$('shopMode');
    if(shopData.testMode){mode.textContent=t('testMode');mode.classList.remove('hidden');}
    else mode.classList.add('hidden');
    if(!shopData.configured){
      $('shopNote').textContent=t('shopSoon');
    } else if(!currentUser){
      $('shopNote').textContent=t('shopLogin');
    } else if(currentUser.guestOnly){
      $('shopNote').textContent=t('shopGuest');
    } else {
      $('shopNote').textContent=t('shopBuyNote')+
        (currentUser.passActive?t('passUntil',{date:new Date(currentUser.passUntil).toLocaleDateString(window.I18N.lang)}):'');
    }
    const productText=pr=>{
      const known={pack_small:['productPackSmall','productPackSmallDesc'],
        pack_large:['productPackLarge','productPackLargeDesc'],
        energy_refill:['productEnergy','productEnergyDesc'],
        reveal_pack:['productReveal','productRevealDesc'],
        pass_monthly:['productPass','productPassDesc']}[pr.id];
      return known?{name:t(known[0]),description:t(known[1])}
        :{name:pr.name,description:pr.description||''};};
    $('shopList').innerHTML=(shopData.products||[]).map(pr=>{
      const pt=productText(pr);
      const price=pr.prices&&pr.prices[shopCurrency];
      const grants=[pr.tokens?pr.tokens+' '+t('tokens'):'',pr.energy?'🎟️ +'+pr.energy:'',
        pr.revealCredits?t('revealCredits',{n:pr.revealCredits}):'',
        pr.passDays?'Pass '+pr.passDays+'d':''].filter(Boolean).join(' · ');
      const canBuy=shopData.configured&&price;
      return `<div class="wallet"><b>${esc(pt.name)}</b> — ${price?fmtPrice(price,shopCurrency):t('noPrice')}
        <div>${esc(pt.description)}</div><div>${esc(grants)}</div>
        <button class="authbtn" type="button" data-buy="${esc(pr.id)}" ${canBuy?'':'disabled'} style="margin-top:6px">
        ${shopData.configured?t('buy'):t('comingSoonBtn')}</button></div>`;
    }).join('')||'<div>'+t('noProducts')+'</div>';
    if(currentUser&&!currentUser.guestOnly){
      try{ const od=await api('/api/shop/orders');
        $('myOrders').innerHTML=(od.orders||[]).length
          ?'<div><b>'+t('myOrders')+'</b></div>'+od.orders.map(o=>
            `<div class="wallet">${new Date(o.createdAt).toLocaleDateString(window.I18N.lang)} · ${esc(o.productName||o.productId)} · ${esc(t({pending:'orderPending',paid:'orderPaid',cancelled:'orderCancelled',refunded:'orderRefunded',checkout_failed:'orderFailed'}[o.status]||'orderPending'))} · ${fmtPrice(o.amountTotal||0,o.currency||'hkd')}</div>`).join('')
          :'';
      }catch(e){}
    } else $('myOrders').innerHTML='';
    const q=new URLSearchParams(location.search);
    if(q.get('shop')==='success')$('shopMsg').textContent=t('shopSuccess');
    if(q.get('shop')==='cancelled')$('shopMsg').textContent=t('shopCancelled');
  }catch(e){ $('shopNote').textContent=t('shopLoadFail'); }
}
$('shopCurrency').addEventListener('click',e=>{
  const b=e.target.closest('[data-cur]'); if(!b)return;
  shopCurrency=b.dataset.cur;
  document.querySelectorAll('#shopCurrency .tab').forEach(el=>el.classList.toggle('active',el===b));
  loadShop();
});
$('shopList').addEventListener('click',async e=>{
  const btn=e.target.closest('[data-buy]'); if(!btn||btn.disabled)return;
  if(!currentUser){$('shopMsg').textContent=t('buyLogin');showView('profile');return;}
  if(currentUser.guestOnly){$('shopMsg').textContent=t('buyGuest');showView('profile');return;}
  btn.disabled=true; $('shopMsg').textContent=t('openingPay');
  try{
    const d=await api('/api/shop/checkout',{productId:btn.dataset.buy,
      currency:shopCurrency,couponCode:$('couponInput').value.trim()||undefined});
    location.href=d.url;
  }catch(err){ btn.disabled=false;
    $('shopMsg').textContent=t('buyFail',{msg:friendlyError(err.message)}); }
});

async function loadOffers(){
  if(!currentUser) return;
  try{
    const d=await api('/api/offers');
    const rows=(d.offers||[]).map(o=>{
      const detail=o.type==='discount_coupon'
        ?(o.discountType==='percent'?t('discountPercent',{n:o.discountValue}):t('discountOff',{n:o.discountValue}))
        :o.type==='special_unlock'?esc(t('special'+String(o.specialId||'').replace(/^./,c=>c.toUpperCase()))):o.amount;
      const end=o.endsAt?t('expires',{date:new Date(o.endsAt).toLocaleDateString(window.I18N.lang)}):'';
      if(o.claimed) return `<div class="wallet">${esc(o.name)} (${offerLabel(o.type)} ${detail}) — ${t('claimed')}${o.coupon?t('couponLabel',{code:esc(o.coupon.code)}):''}</div>`;
      return `<div class="wallet"><b>${esc(o.name)}</b> (${offerLabel(o.type)} ${detail})${end}
        ${o.hasPromoCode?`<input data-promo="${o.id}" placeholder="${t('promoPlaceholder')}" style="margin-top:6px">`:''}
        <button class="authbtn" type="button" data-claim="${o.id}" style="margin-top:6px">${t('claimOffer')}</button></div>`;
    }).join('');
    $('offersList').innerHTML=rows||'<div>'+t('noOffers')+'</div>';
  }catch(e){ /* offers are optional in lobby */ }
}
$('offersList').addEventListener('click',async e=>{
  const btn=e.target.closest('[data-claim]'); if(!btn) return;
  const input=document.querySelector(`[data-promo="${btn.dataset.claim}"]`);
  try{
    const d=await api(`/api/offers/${btn.dataset.claim}/claim`,
      {code:input?input.value:undefined});
    currentUser=d.user; renderAuth();
    $('offersMsg').textContent=t('offerClaimedMsg');
  }catch(err){ $('offersMsg').textContent=t('offerFail',{msg:friendlyError(err.message)}); }
});
async function refreshWallet(){
  try{ const d=await api('/api/auth/me');
    const prevLevel=lastGuestLevel;
    currentUser=d.user; authProviders=d.providers||{};
    if(currentUser&&currentUser.guestOnly){
      if(prevLevel!==null&&currentUser.level>prevLevel)
        $('authMsg').textContent=t('levelUpGuest',{level:currentUser.level});
      lastGuestLevel=currentUser.level;
    } else lastGuestLevel=null;
    renderAuth();
  }catch(e){ $('wallet').textContent=t('serverFail'); }
}
$('guestBtn').onclick=async()=>{
  try{ const d=await api('/api/auth/guest',{name:$('name').value||undefined,deviceId});
    currentUser=d.user; renderAuth();
    $('authMsg').textContent=t('guestStarted');
  }catch(e){ $('authMsg').textContent=t('guestFail',{msg:e.message}); }
};
$('homeGuestBtn').onclick=()=>{
  if(currentUser&&currentUser.guestOnly){ showView('profile'); return; }
  if(!currentUser)$('guestBtn').click();
};
$('homeNewAccountBtn').onclick=()=>showView('profile');
$('name').addEventListener('change',async()=>{
  const name=$('name').value.trim(); localStorage.setItem('hexName',name);
  if(!currentUser){$('playerName').textContent=name||t('player');return;}
  try{const d=await api('/api/auth/name',{name});currentUser=d.user;renderAuth();
    $('authMsg').textContent=t('nameSaved');}catch(e){$('authMsg').textContent=t('serverFail');}
});
$('logoutBtn').onclick=async()=>{
  if(guestHasProgress(currentUser)&&
     !confirm(t('logoutConfirm')))return;
  suppressLeavePrompt=true;
  await api('/api/auth/logout',{}); currentUser=null; renderAuth();
  $('authMsg').textContent=t('loggedOut');
};
$('googleBtn').href='/auth/google?device='+encodeURIComponent(deviceId);
$('appleBtn').href='/auth/apple?device='+encodeURIComponent(deviceId);
$('emailBtn').onclick=async()=>{
  const email=$('emailInput').value.trim();
  if(!email){ $('authMsg').textContent=t('enterEmail'); return; }
  try{ const d=await api('/api/auth/email/request',{email,deviceId});
    if(d.devLink){ $('authMsg').innerHTML='<a href="'+esc(d.devLink)+'">'+t('devLink')+'</a>'; }
    else $('authMsg').textContent=t('linkSent',{email});
  }catch(e){ $('authMsg').textContent=
    e.message==='email_not_configured'?t('emailSoon'):
    e.message==='provider_already_bound'?t('alreadyBoundEmail'):
    e.message==='bad_email'?t('badEmail'):
    e.message==='too_many_requests'?t('tooMany'):
    t('emailFail'); }
};
// auth redirect results + merge confirmation
(function(){
  const q=new URLSearchParams(location.search);
  const err=q.get('auth_error'), ok=q.get('auth'), merge=q.get('merge');
  const msgs={provider_conflict:t('providerConflict'),
    provider_already_bound:t('providerAlready'),
    magic_link_expired:t('magicExpired'),
    google_cancelled_or_expired:t('googleCancelled'),
    apple_cancelled_or_expired:t('appleCancelled'),
    google_failed:t('googleFailed'), apple_failed:t('appleFailed')};
  if(err&&msgs[err])$('authMsg').textContent=msgs[err];
  if(ok)$('authMsg').textContent=t(q.get('binding_reward')?'bindSuccessReward':'loginSuccess');
  if(merge){
    $('mergeBox').classList.remove('hidden');
    $('mergeConfirmBtn').onclick=async()=>{
      try{ const d=await api('/api/auth/merge/confirm',{mergeId:merge});
        currentUser=d.user; $('mergeBox').classList.add('hidden'); renderAuth();
        $('authMsg').textContent=t(d.bindingReward?'mergeDoneReward':'mergeDone');
      }catch(e){ $('authMsg').textContent=t('mergeFail',{msg:e.message}); }
    };
    $('mergeCancelBtn').onclick=async()=>{
      await api('/api/auth/merge/cancel',{mergeId:merge}).catch(()=>{});
      $('mergeBox').classList.add('hidden');
      $('authMsg').textContent=t('mergeCancelled');
    };
  }
  if(err||ok||merge){ showView('profile');
    history.replaceState(null,'',location.pathname); }
})();
document.querySelectorAll('[data-mode]').forEach(el=>el.onclick=()=>{
  document.querySelectorAll('[data-mode]').forEach(x=>{x.classList.remove('active');
    x.setAttribute('aria-pressed','false');});
  el.classList.add('active'); el.setAttribute('aria-pressed','true'); mode=el.dataset.mode;
  $('joinBox').style.display=mode==='room'?'':'none';
  $('createBtn').textContent=t(mode==='room'?'startRoom':mode==='ai'?'startAI':'startLocal');
});
function openStory(){ const body=$('storyDialogBody');
  if(body&&!body.hasChildNodes()){ const clone=$('storyArticle').cloneNode(true);
    clone.removeAttribute('id'); body.appendChild(clone); }
  $('story').showModal(); }
$('storyBtn').onclick=openStory;
$('storyBtn2').onclick=openStory;

function enterGame(d){
  session=d; state=d.state; selected=null;
  $('lobby').classList.add('hidden'); $('game').classList.remove('hidden');
  document.body.classList.add('in-game');
  render(); clearInterval(poll);
  poll=setInterval(async()=>{ try{
    const token=currentToken();
    const r=await api(`/api/rooms/${session.code}?token=${token}`);
    state=r.state; render();
  }catch(e){} },1500);
}
function currentToken(){
  if(state&&state.mode==='local'&&state.turn==='red'&&session.localRedToken) return session.localRedToken;
  return session.token;
}
function isSpectator(){ return !!(session&&session.spectator); }
function myColor(){
  if(isSpectator()) return null;
  if(state.mode==='local') return state.turn;
  return session.color;
}
// No battle counts left: offer 500 tokens to refill 1, then retry once.
async function offerTicketRefill(retry){
  if(!window.confirm(t('buyTicketPrompt')))return false;
  const d=await api('/api/tickets/buy',{});
  if(d.account)currentUser=d.account;
  refreshWallet();
  await retry();
  return true;
}
$('createBtn').onclick=async()=>{
  if($('createBtn').disabled)return; $('createBtn').disabled=true;
  try{ localStorage.setItem('hexName',$('name').value);
    const d=await api('/api/rooms',{name:$('name').value,deviceId,mode,
      sizeKey:$('size').value,specialMode:$('special').value});
    enterGame(d);
    if(mode==='room') $('gameMsg').textContent=t('roomCodeMsg',{code:d.code});
  }catch(e){
    if(e.message==='out_of_energy'){
      $('createBtn').disabled=false;
      try{ if(await offerTicketRefill(()=>$('createBtn').onclick()))return; }
      catch(e2){ $('lobbyMsg').textContent=friendlyError(e2.message); return; }
      $('lobbyMsg').textContent=t('outEnergy');
    }else $('lobbyMsg').textContent=t('startFail',{msg:friendlyError(e.message)});
  }
  finally{ $('createBtn').disabled=false; }
};
$('joinBtn').onclick=async()=>{
  const code=$('joinCode').value.trim().toUpperCase();
  if(!/^[A-Z0-9]{6}$/.test(code)){
    $('lobbyMsg').textContent=t('joinFail',{msg:t('joinPlaceholder')});
    $('joinCode').focus(); return; }
  if($('joinBtn').disabled)return; $('joinBtn').disabled=true;
  try{ localStorage.setItem('hexName',$('name').value);
    const d=await api(`/api/rooms/${code}/join`,{name:$('name').value,deviceId});
    enterGame(d);
  }catch(e){
    if(e.message==='out_of_energy'){
      $('joinBtn').disabled=false;
      try{ if(await offerTicketRefill(()=>$('joinBtn').onclick()))return; }
      catch(e2){ $('lobbyMsg').textContent=friendlyError(e2.message); return; }
      $('lobbyMsg').textContent=t('outEnergy');
    }else $('lobbyMsg').textContent=t('joinFail',{msg:friendlyError(e.message)});
  }
  finally{ $('joinBtn').disabled=false; }
};
window.addEventListener('hex-lang-change',()=>{
  $('createBtn').textContent=t(mode==='room'?'startRoom':mode==='ai'?'startAI':'startLocal');
  renderAuth(); renderFriends(); if(state)render();
});
$('gameMenuBtn').onclick=()=>{gameMenuOpen=!gameMenuOpen;render();};
$('leaveBtn').onclick=()=>{
  if(isSpectator())api(`/api/rooms/${session.code}/spectate-leave`,
    {token:session.token}).catch(()=>{});
  gameMenuOpen=false;clearInterval(poll);session=null;state=null;
  $('game').classList.add('hidden');$('lobby').classList.remove('hidden');
  document.body.classList.remove('in-game');showView('home');
refreshWallet();loadFriends(true);};
$('guestBindBtn').onclick=()=>{ $('leaveBtn').click(); showView('profile'); };
$('rematchBtn').onclick=async()=>{
  if(isSpectator()||$('rematchBtn').disabled)return;
  gameMenuOpen=false; $('rematchBtn').disabled=true;
  try{
    const d=await api(`/api/rooms/${session.code}/rematch`,{token:session.token});
    state=d.state;selected=null;render();refreshWallet();
  }catch(e){
    if(e.message==='out_of_energy'){
      $('rematchBtn').disabled=false;
      try{ if(await offerTicketRefill(()=>$('rematchBtn').onclick()))return; }
      catch(e2){ $('gameMsg').textContent=friendlyError(e2.message); return; }
      $('gameMsg').textContent=t('outEnergy');
    }else $('gameMsg').textContent=friendlyError(e.message);
  }finally{ $('rematchBtn').disabled=false; }
};
$('revealBtn').onclick=async()=>{
  if(isSpectator())return;
  try{
    let op='request';
    if(state.reveal.status==='requested'&&state.reveal.requestedBy!==myColor()) op='accept';
    else if(state.reveal.status==='requested') op='cancel';
    const d=await api(`/api/rooms/${session.code}/reveal`,{token:currentToken(),op});
    state=d.state;render();
  }catch(e){$('gameMsg').textContent=t('revealFail',{msg:friendlyError(e.message)});}
};

function hexPoints(cx,cy,size){
  const pts=[];
  for(let i=0;i<6;i++){const a=Math.PI/180*(60*i-30);
    pts.push((cx+size*Math.cos(a)).toFixed(1)+','+(cy+size*Math.sin(a)).toFixed(1));}
  return pts.join(' ');
}
// Fit the whole random-shaped board into the SVG viewport. Board coordinates
// grow asymmetrically from (0,0), so a fixed viewBox clips wide/tall boards
// on narrow screens. Compute the real bounding box of every hex (plus stroke
// and glow padding) and use it as the viewBox: the browser then scales the
// entire board to the container width, centred, with nothing cut off.
function boardViewBox(cells,size){
  const w=Math.sqrt(3)*size;
  let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
  for(const c of cells){
    const x=w*(c.q+c.r/2), y=1.5*size*c.r;
    // Pointy-top hex extents: half-width w/2, half-height size.
    minX=Math.min(minX,x-w/2); maxX=Math.max(maxX,x+w/2);
    minY=Math.min(minY,y-size); maxY=Math.max(maxY,y+size);
  }
  if(!isFinite(minX)){minX=-size;minY=-size;maxX=size;maxY=size;}
  const pad=size*0.45; // room for thick stroke + neon glow
  return [minX-pad,minY-pad,(maxX-minX)+pad*2,(maxY-minY)+pad*2]
    .map(n=>n.toFixed(1)).join(' ');
}
function render(){
  if(!state)return;
  $('blueName').textContent=(state.players.blue?.name||t('blue'))+' · '+t('blue');
  $('redName').textContent=(state.players.red?.name||t('waitingJoin'))+' · '+t('red');
  $('blueScore').textContent=state.scores.blue;
  $('redScore').textContent=state.scores.red;
  const spec=isSpectator();
  $('roomInfo').textContent=spec?t('spectating')
    :state.mode==='room'?t('room',{code:state.code})+' ⧉':t(state.mode==='ai'?'modeAI':'modeLocal');
  $('roomInfo').dataset.code=!spec&&state.mode==='room'?state.code:'';
  const specCount=(state.spectators||[]).length;
  const specInfo=$('spectatorInfo');
  specInfo.classList.toggle('hidden',!specCount);
  if(specCount)specInfo.textContent=t('spectatorsWatching',{n:specCount})+
    ' · '+state.spectators.map(sp=>sp.name).join('、');
  const mine=myColor();
  const deckText=t('deck',{blue:(state.deckCounts.blue+state.hands.blue.length)+'('+state.deckCounts.blue+')',red:(state.deckCounts.red+state.hands.red.length)+'('+state.deckCounts.red+')'});
  $('turnInfo').textContent=state.gameStatus==='finished'
    ?t(state.winner==='draw'?'draw':state.winner==='blue'?'blueWins':'redWins')
    :state.status==='waiting'?t('waitingJoin')
    :spec?t('spectatorTurn',{name:(state.players[state.turn]?.name||t(state.turn))})+' · '+deckText
    :t(state.turn===mine?'yourTurn':'oppTurn')+' · '+deckText;
  const finished=state.gameStatus==='finished';
  if(finished)gameMenuOpen=false;
  $('rematchBtn').classList.toggle('hidden',spec||!finished);
  $('gameMenuBtn').classList.toggle('hidden',spec||finished);
  $('gameMenuBtn').setAttribute('aria-expanded',gameMenuOpen?'true':'false');
  $('gameMenuBtn').setAttribute('aria-label',t('menu'));
  $('gameMenuBtn').title=t('menu');
  $('leaveBtn').classList.toggle('hidden',!spec&&!finished&&!gameMenuOpen);
  const revealBtn=$('revealBtn');
  const revealAccept=state.reveal.status==='requested'&&state.reveal.requestedBy!==mine;
  const revealPending=state.reveal.status==='requested'&&state.reveal.requestedBy===mine;
  revealBtn.classList.toggle('hidden',spec||finished||state.mode==='local'||state.reveal.status==='accepted');
  revealBtn.classList.toggle('is-accept',revealAccept);
  revealBtn.classList.toggle('is-pending',revealPending);
  revealBtn.textContent=revealAccept?'✓ 👁️ 200🪙':revealPending?'👁️ 200🪙 …':'👁️ 200🪙';
  revealBtn.setAttribute('aria-label',t(revealAccept?'revealAccept':'reveal'));
  revealBtn.title=t(revealAccept?'revealAccept':'reveal');
  if(state.gameStatus==='finished'&&!spec){
    const key=state.code+':'+state.moveNo;
    if(profileRefreshedFor!==key){ profileRefreshedFor=key; refreshWallet(); }
  }
  updateGuestReminders();
  renderJoinRequests(); renderChat();
  // first-time coach (interactive tutorial hint, dismissible by playing)
  const coach=$('coach');
  if(!spec&&!localStorage.getItem('hexTutorialDone')&&state.gameStatus==='playing'){
    coach.classList.remove('hidden');
    coach.textContent=t(selected?'coachSelected':'coachFirst');
  } else coach.classList.add('hidden');

  const size=state.size>36?27:state.size>20?32:38;
  const w=Math.sqrt(3)*size;
  const board=$('board');
  board.setAttribute('viewBox',boardViewBox(state.cells,size));
  board.setAttribute('preserveAspectRatio','xMidYMid meet');
  board.innerHTML=state.cells.map(c=>{
    const x=w*(c.q+c.r/2), y=1.5*size*c.r;
    const cls=c.owner===null?'empty':c.owner;
    const label=c.owner==='special'?ICONS[c.special]||'★'
      :(c.value!=null?c.value:'');
    const legal=selected&&c.owner===null?' legal':'';
    return `<g class="hex ${cls}${legal}" data-q="${c.q}" data-r="${c.r}">
      <polygon points="${hexPoints(x,y,size-2)}"></polygon>
      ${c.owner==='blue'||c.owner==='red'?`<image href="/img/${c.owner==='blue'?'ice':'lava'}.webp" x="${x-(size-2)*0.875}" y="${y-size+2}" width="${(size-2)*1.75}" height="${(size-2)*2}" preserveAspectRatio="none"/>`:''}
      ${label!==''?`<text x="${x}" y="${y}" style="font-size:${(size*0.62).toFixed(1)}px">${label}</text>`:''}
      ${c.locked?`<text x="${x+size*0.55}" y="${y-size*0.55}" style="font-size:${(size*0.42).toFixed(1)}px">🔒</text>`:''}
    </g>`;
  }).join('');
  document.querySelectorAll('.hex').forEach(el=>el.onclick=()=>place(+el.dataset.q,+el.dataset.r));

  if(spec){
    $('hand').innerHTML='<span class="hand-count blue">🔵 ×'+state.hands.blue.length+
      '</span><span class="hand-count red">🔴 ×'+state.hands.red.length+'</span>';
    return;
  }
  const hand=state.hands[mine]||[];
  $('hand').innerHTML='';
  hand.forEach(card=>{
    const b=document.createElement('button');
    b.className='card'+(mine==='red'?' redturn':'')+(selected===card.id?' selected':'');
    b.textContent=card.type==='special'?ICONS[card.special]:card.value;
    b.title=card.type==='special'
      ?t('special'+card.special.replace(/^./,c=>c.toUpperCase())):String(card.value);
    b.setAttribute('aria-label',b.title);
    b.disabled=state.turn!==mine||state.gameStatus!=='playing';
    b.onclick=()=>{selected=selected===card.id?null:card.id;render();};
    $('hand').appendChild(b);
  });
  if(state.reveal.status==='requested')
    $('gameMsg').textContent=t(state.reveal.requestedBy===mine?'revealWaiting':'revealOpponent');
}
function copyNeighbours(q,r){
  // Axial neighbours of (q,r) in the current board state.
  const dirs=[[1,0],[1,-1],[0,-1],[-1,0],[-1,1],[0,1]];
  return dirs.map(([dq,dr])=>state.cells.find(c=>c.q===q+dq&&c.r===r+dr)).filter(Boolean);
}
function chooseCopyEffect(options){
  // Picker dialog: resolves the chosen special id, or null on cancel.
  return new Promise(resolve=>{
    const dlg=$('copyDialog'), list=$('copyList');
    $('copyTitle').textContent=t('copyChoose');
    $('copyCancel').textContent=t('copyCancel');
    list.innerHTML='';
    let done=false;
    const finish=v=>{ if(done)return; done=true; dlg.close(); resolve(v); };
    options.forEach(id=>{
      const b=document.createElement('button');
      b.type='button'; b.className='copy-choice';
      b.textContent=ICONS[id]+' '+t('special'+id.replace(/^./,c=>c.toUpperCase()));
      b.onclick=()=>finish(id);
      list.appendChild(b);
    });
    $('copyCancel').onclick=()=>finish(null);
    dlg.onclose=()=>{ if(!done){done=true;resolve(null);} };
    dlg.showModal();
  });
}
async function place(q,r){
  if(isSpectator())return;
  if(!selected){$('gameMsg').textContent=t('pickCard');return;}
  const mine=myColor();
  const card=(state.hands[mine]||[]).find(c=>c.id===selected);
  let copyChoice=null;
  if(card&&card.special==='copy'){
    const nb=copyNeighbours(q,r);
    if(!nb.some(c=>c.owner===mine)){
      // No adjacent own number: choose a neighbouring special effect.
      const options=[...new Set(nb.filter(c=>c.owner==='special'&&c.special&&c.special!=='copy')
        .map(c=>c.special))];
      if(options.length){
        copyChoice=await chooseCopyEffect(options);
        if(!copyChoice)return; // cancelled: keep the card selected
      } // no target: wasted card, still playable
    }
  }
  try{
    const d=await api(`/api/rooms/${session.code}/move`,
      {token:currentToken(),cardId:selected,q,r,copyChoice});
    state=d.state;selected=null;
    localStorage.setItem('hexTutorialDone','1');
    $('gameMsg').textContent='';render();
  }catch(e){$('gameMsg').textContent=t('placeFail',{msg:friendlyError(e.message)});}
}

// ---- friends, presence, join approval, chat ----
let friendsData={friends:[],requestsIn:[],joinStatus:null,onlineCount:0};
let lastFriendsAt=0, handledJoinAt=0;
const requestedFriendIds=new Set();
function updateFriendsUi(){
  const logged=!!(currentUser&&!currentUser.guestOnly);
  $('friendsGuestNote').classList.toggle('hidden',logged);
  $('friendsMain').classList.toggle('hidden',!logged);
  if(logged) loadFriends();
  else { friendsData={friends:[],requestsIn:[],joinStatus:null,onlineCount:0}; renderFriends(); }
}
async function loadFriends(force){
  if(!currentUser||currentUser.guestOnly)return;
  if(!force&&Date.now()-lastFriendsAt<5000)return;
  lastFriendsAt=Date.now();
  try{
    friendsData=await api('/api/friends');
    renderFriends(); handleJoinStatus();
    if(state)renderChat();
  }catch(e){/* presence poll is best-effort */}
}
setInterval(()=>loadFriends(true),10000);
function renderFriends(){
  const reqs=friendsData.requestsIn||[], list=friendsData.friends||[];
  const onlineEl=$('friendsOnlineCount');
  const logged=!!(currentUser&&!currentUser.guestOnly);
  onlineEl.classList.toggle('hidden',!logged);
  if(logged)onlineEl.textContent=t('friendsOnline',
    {n:friendsData.onlineCount??list.filter(f=>f.online).length});
  $('friendRequests').innerHTML=reqs.length
    ?'<div style="margin-top:10px"><b>'+t('friendRequests')+'</b></div>'+reqs.map(r=>
      `<div class="friend-row"><span class="friend-main"><span class="friend-name">${esc(r.name)}</span>
       <span class="friend-sub">Lv ${r.level}</span></span>
       <button class="friend-btn primary" type="button" data-friend-accept="${esc(r.id)}">${t('friendAccept')}</button>
       <button class="friend-btn danger" type="button" data-friend-decline="${esc(r.id)}">${t('friendDecline')}</button></div>`).join('')
    :'';
  $('friendsList').innerHTML=list.length?list.map(f=>
    `<div class="friend-row"><span class="online-dot${f.online?' on':''}" aria-hidden="true"></span>
     <span class="friend-main"><span class="friend-name">${esc(f.name)}</span>
     <span class="friend-sub">Lv ${f.level} · ${t(f.status==='waiting'?'friendWaiting':f.status==='in_game'?'friendInGame':f.online?'friendOnline':'friendOffline')}</span></span>
     ${f.waitingRoom?`<button class="friend-btn primary" type="button" data-friend-join="${esc(f.waitingRoom)}">${t('friendJoinRequest')}</button>`:''}
     ${f.spectateRoom?`<button class="friend-btn primary" type="button" data-friend-spectate="${esc(f.spectateRoom)}">${t('spectate')}</button>`:''}
     <button class="friend-btn" type="button" data-friend-remove="${esc(f.id)}">${t('friendRemove')}</button></div>`).join('')
    :'<p class="authnote">'+t('friendsEmpty')+'</p>';
}
async function handleJoinStatus(){
  const js=friendsData.joinStatus;
  if(!js||js.at===handledJoinAt)return;
  if(js.status==='pending'){$('friendsMsg').textContent=t('friendJoinPending');return;}
  handledJoinAt=js.at;
  if(js.status==='declined'){
    $('friendsMsg').textContent=t('friendJoinDeclined');
    $('lobbyMsg').textContent=t('friendJoinDeclined'); return;
  }
  if(js.status==='approved'&&js.code&&js.token){
    if(session&&session.code===js.code)return;
    try{
      const r=await api(`/api/rooms/${js.code}?token=${js.token}`);
      enterGame({code:js.code,color:js.color||'red',token:js.token,state:r.state});
    }catch(e){$('lobbyMsg').textContent=t('friendJoinDeclined');}
  }
}
$('friendAddBtn').onclick=async()=>{
  const query=$('friendQuery').value.trim();
  if(!query)return;
  $('friendAddBtn').disabled=true;
  try{
    const d=await api('/api/friends/request',{query});
    friendsData=d; renderFriends(); $('friendQuery').value='';
    $('friendsMsg').textContent=t(d.friendsNow||d.alreadyFriends?'friendNowFriends':'friendRequestSent');
  }catch(e){$('friendsMsg').textContent=friendlyError(e.message);}
  finally{$('friendAddBtn').disabled=false;}
};
$('friendsBox').addEventListener('click',async e=>{
  const acc=e.target.closest('[data-friend-accept]');
  const dec=e.target.closest('[data-friend-decline]');
  const rem=e.target.closest('[data-friend-remove]');
  const join=e.target.closest('[data-friend-join]');
  const spectate=e.target.closest('[data-friend-spectate]');
  try{
    if(acc||dec){
      friendsData=await api('/api/friends/respond',
        {fromId:(acc||dec).dataset.friendAccept||(acc||dec).dataset.friendDecline,accept:!!acc});
      renderFriends();
      if(acc)$('friendsMsg').textContent=t('friendNowFriends');
    }else if(rem){
      friendsData=await api('/api/friends/remove',{id:rem.dataset.friendRemove});
      renderFriends(); $('friendsMsg').textContent=t('friendRemoved');
    }else if(join){
      join.disabled=true;
      await api(`/api/rooms/${join.dataset.friendJoin}/join-request`,{});
      $('friendsMsg').textContent=t('friendJoinPending');
      loadFriends(true);
    }else if(spectate){
      spectate.disabled=true;
      const d=await api(`/api/rooms/${spectate.dataset.friendSpectate}/spectate`,{});
      enterGame(d);
    }
  }catch(err){
    if(err.message==='out_of_energy'&&join){
      join.disabled=false;
      try{ if(await offerTicketRefill(async()=>{join.click();}))return; }
      catch(e2){ $('friendsMsg').textContent=friendlyError(e2.message); return; }
    }
    $('friendsMsg').textContent=friendlyError(err.message);
    if(join)join.disabled=false;
    if(spectate)spectate.disabled=false;}
});
function renderJoinRequests(){
  const banner=$('joinRequestBanner');
  const reqs=(state&&state.joinRequests)||[];
  banner.classList.toggle('hidden',!reqs.length);
  banner.innerHTML=reqs.map(r=>
    `<div class="friend-row"><span class="friend-main">${esc(t('joinRequestFrom',{name:r.name}))}</span>
     <button class="friend-btn primary" type="button" data-join-approve="${esc(r.accountId)}">${t('joinApprove')}</button>
     <button class="friend-btn danger" type="button" data-join-decline="${esc(r.accountId)}">${t('joinDecline')}</button></div>`).join('');
}
$('joinRequestBanner').addEventListener('click',async e=>{
  const app=e.target.closest('[data-join-approve]');
  const dec=e.target.closest('[data-join-decline]');
  if(!app&&!dec)return;
  const btn=app||dec; btn.disabled=true;
  try{
    const d=await api(`/api/rooms/${session.code}/join-decision`,
      {token:session.token,
       accountId:btn.dataset.joinApprove||btn.dataset.joinDecline,accept:!!app});
    state=d.state; render();
  }catch(err){$('gameMsg').textContent=friendlyError(err.message);btn.disabled=false;}
});
let lastChatCount=-1, chatExpanded=false, chatUnreadCount=0, chatRoomKey='';
function renderChat(){
  const box=$('chatBox');
  const show=!!(state&&state.mode==='room'&&state.players.blue&&state.players.red&&!isSpectator());
  box.classList.toggle('hidden',!show);
  if(!show)return;
  const spec=isSpectator();
  $('chatRow').classList.remove('hidden');
  const opp=state.opponent;
  const isFriend=opp&&(friendsData.friends||[]).some(f=>f.id===opp.accountId);
  const canPermanent=!spec&&!!(opp&&opp.loggedIn&&currentUser&&!currentUser.guestOnly&&opp.accountId!==currentUser.id);
  $('chatPermanentBtn').classList.toggle('hidden',!(canPermanent&&!state.chatPermanent));
  $('chatPermanentDone').classList.toggle('hidden',!(canPermanent&&state.chatPermanent));
  const meFormal=!!(currentUser&&!currentUser.guestOnly);
  const canAdd=!!(opp&&opp.loggedIn&&meFormal&&
      opp.accountId!==currentUser.id&&!isFriend&&!requestedFriendIds.has(opp.accountId));
  $('addFriendBtn').classList.toggle('hidden',spec||!canAdd);
  const bindChip=$('friendBindChip');
  const showBind=!spec&&!!opp&&opp.accountId!==currentUser?.id&&!isFriend&&
    !requestedFriendIds.has(opp.accountId)&&(!meFormal||!opp.loggedIn);
  bindChip.classList.toggle('hidden',!showBind);
  if(showBind)bindChip.textContent=t(!meFormal?'friendBindMe':'friendBindOpp');
  const msgs=state.messages||[];
  const roomKey=state.code+':'+(state.opponent?.accountId||'');
  if(roomKey!==chatRoomKey){chatRoomKey=roomKey;lastChatCount=msgs.length;chatUnreadCount=0;chatExpanded=false;}
  if(msgs.length>lastChatCount&&!chatExpanded)
    chatUnreadCount+=msgs.slice(lastChatCount).filter(m=>m.color!==myColor()).length;
  if(chatExpanded)chatUnreadCount=0;
  lastChatCount=msgs.length;
  $('chatPanel').classList.toggle('hidden',!chatExpanded);
  $('chatToggleBtn').setAttribute('aria-expanded',chatExpanded?'true':'false');
  $('chatChevron').textContent=chatExpanded?'▾':'▸';
  const unread=$('chatUnread');
  unread.classList.toggle('hidden',!chatUnreadCount);
  unread.textContent=chatUnreadCount>9?'9+':String(chatUnreadCount);
  $('chatSendBtn').setAttribute('aria-label',t('chatSend'));
  $('chatSendBtn').title=t('chatSend');
  $('chatMessages').innerHTML=msgs.length?msgs.map(m=>
    `<div class="chat-msg ${m.color}${m.color===myColor()?' mine':''}"><b>${esc(m.name)}</b> ${esc(m.text)}</div>`).join('')
    :'<div class="chat-empty">'+t('chatEmpty')+'</div>';
  if(chatExpanded){const el=$('chatMessages');el.scrollTop=el.scrollHeight;}
}
$('chatToggleBtn').onclick=()=>{chatExpanded=!chatExpanded;renderChat();};
async function sendChat(){
  if(isSpectator())return;
  const text=$('chatInput').value.trim().slice(0,200);
  if(!text||!session)return;
  $('chatSendBtn').disabled=true;
  try{
    const d=await api(`/api/rooms/${session.code}/chat`,{token:session.token,text});
    $('chatInput').value=''; state=d.state; chatExpanded=true; render();
  }catch(e){$('gameMsg').textContent=friendlyError(e.message);}
  finally{$('chatSendBtn').disabled=false;}
}
$('chatSendBtn').onclick=sendChat;
$('chatInput').addEventListener('keydown',e=>{if(e.key==='Enter')sendChat();});
$('chatPermanentBtn').onclick=async()=>{
  const opp=state&&state.opponent; if(!opp)return;
  if(!confirm(t('chatPermanentConfirm')))return;
  $('chatPermanentBtn').disabled=true;
  try{
    const d=await api('/api/chat/permanent',{accountId:opp.accountId});
    if(d.account){currentUser=d.account;refreshWallet();}
    if(state)state.chatPermanent=true;
    $('gameMsg').textContent=t('chatPermanentDone');
    renderChat();
  }catch(e){$('gameMsg').textContent=friendlyError(e.message);}
  finally{$('chatPermanentBtn').disabled=false;}
};
$('addFriendBtn').onclick=async()=>{
  const opp=state&&state.opponent; if(!opp)return;
  try{
    await api('/api/friends/request',{accountId:opp.accountId});
    requestedFriendIds.add(opp.accountId);
    $('gameMsg').textContent=t('friendRequestToOpponent');
    renderChat(); loadFriends(true);
  }catch(e){$('gameMsg').textContent=friendlyError(e.message);}
};
$('friendBindChip').onclick=()=>{
  if(currentUser&&currentUser.guestOnly){$('leaveBtn').click();showView('profile');}
  else $('gameMsg').textContent=t('friendBindOppMsg');
};

refreshWallet();

$('roomInfo').addEventListener('click',async()=>{
 const code=$('roomInfo').dataset.code; if(!code)return;
 const text=location.origin+'/?room='+code+'\n'+t('room',{code});
 try{await navigator.clipboard.writeText(text);$('gameMsg').textContent='✓ '+t('room',{code});}
 catch(e){const ta=document.createElement('textarea');ta.value=text;document.body.appendChild(ta);ta.select();document.execCommand('copy');ta.remove();$('gameMsg').textContent='✓ '+t('room',{code});}
});
(function(){const q=new URLSearchParams(location.search).get('room');if(q&&$('joinCode'))$('joinCode').value=q.toUpperCase();})();
