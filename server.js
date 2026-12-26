'use strict';
/*
 * 六角數字對戰《Hexa Clash：紅藍之境》— publicly deployable room server.
 *
 * Accounts: guest trial + Google / Apple / email (magic link) login.
 * A guest account can bind (upgrade to) Google/Apple/email, and a logged-in
 * account can bind the other providers later (e.g. email first, then bind
 * Google + Apple), preserving level/XP/history/tokens/energy. If the
 * identity being bound already belongs to another account, nothing is
 * merged silently: the user gets an explicit merge-confirmation flow.
 *
 * Persistence: Postgres when DATABASE_URL is set (accounts, sessions,
 * magic-link tokens in one JSONB row), otherwise a local JSON file
 * (DATA_FILE, default ./data.json, gitignored) so records survive restarts
 * in dev. Rooms stay in memory (a live room does not survive a restart).
 * On Render the filesystem is ephemeral, so production MUST set
 * DATABASE_URL (Render Postgres) for permanent records.
 *
 * Charging: Stripe Checkout shop (test-mode ready). No money moves until
 * the owner sets STRIPE_SECRET_KEY/STRIPE_WEBHOOK_SECRET in hosting env.
 * Tokens/energy/pass are credited ONLY by the verified Stripe webhook.
 * Never commit real secrets; provider keys come from env vars only.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const tls = require('tls');
const https = require('https');
const CHAT_RETENTION_MS = 7*24*60*60*1000; // defined early: store load may prune chat

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const IS_PROD = process.env.NODE_ENV === 'production';
const SESSION_COOKIE = 'hex_session';
const ADMIN_COOKIE = 'hex_admin_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAGIC_TTL_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------- constants
const DIRS = [[1,0],[1,-1],[0,-1],[-1,0],[-1,1],[0,1]];
const SPECIAL_POOL = [
  { id:'lock',    icon:'🔒', unlock:1 },
  { id:'bomb',    icon:'💣', unlock:1 },
  { id:'reverse', icon:'⇄',  unlock:1 },
  { id:'seal',    icon:'⛔', unlock:2 },
  { id:'boost',   icon:'⬆',  unlock:3 },
  { id:'weaken',  icon:'⬇',  unlock:4 },
  { id:'wild',    icon:'★',  unlock:5 },
  { id:'extra',   icon:'↺',  unlock:6 },
  { id:'swap',    icon:'⇋',  unlock:8 },
  { id:'copy',    icon:'⧉',  unlock:10 },
  { id:'repair',  icon:'✚',  unlock:10 },
];
const BOARD_SIZES = { short:20, medium:36, long:50 };
const ENERGY_CAP = 5, ENERGY_REGEN_MS = 12*60*1000;
const STARTER_TOKENS = 300, WIN_TOKENS = 100, REVEAL_COST = 200;
const TICKET_TOKEN_COST = 500; // 500 tokens refill 1 battle count (對戰次數)
const BINDING_REWARD_TOKENS = 100; // one-time, first formal provider binding
const XP_WIN = 100, XP_DRAW = 50, XP_LOSS = 30, XP_PER_LEVEL = 500, MAX_LEVEL = 10;
const TOKEN_PACKS = [ // legacy ids kept for /api/config compatibility
  { id:'pack_small', tokens:500 }, { id:'pack_large', tokens:1500 },
  { id:'pass_monthly', tokens:1000 },
];
// Default shop catalog (admin/owner-editable, persisted). Prices are minor
// units (HKD cents / TWD cents). Grants are credited by webhook only.
const DEFAULT_PRODUCTS = [
  { id:'pack_small', name:'代幣包 · 小', description:'500 代幣', kind:'tokens',
    tokens:500, energy:0, revealCredits:0, passDays:0, active:true, sort:1,
    prices:{ hkd:1800, twd:7500 } },
  { id:'pack_large', name:'代幣包 · 大', description:'1,500 代幣', kind:'tokens',
    tokens:1500, energy:0, revealCredits:0, passDays:0, active:true, sort:2,
    prices:{ hkd:4500, twd:19000 } },
  { id:'energy_refill', name:'對戰次數補滿', description:'即刻補滿對戰次數（上限 5 次）', kind:'energy',
    tokens:0, energy:5, revealCredits:0, passDays:0, active:true, sort:3,
    prices:{ hkd:1200, twd:5000 } },
  { id:'reveal_pack', name:'公開手牌包', description:'5 次免費公開手牌', kind:'reveal',
    tokens:0, energy:0, revealCredits:5, passDays:0, active:true, sort:4,
    prices:{ hkd:1500, twd:6500 } },
  { id:'pass_monthly', name:'月費 Pass（30 日）', description:'1,000 代幣 + 10 次免費公開手牌 + Pass 身份 30 日（一次性付款，唔自動續費）',
    kind:'pass', tokens:1000, energy:0, revealCredits:10, passDays:30, active:true, sort:5,
    prices:{ hkd:3800, twd:16000 } },
];

const uid = () => crypto.randomBytes(12).toString('hex');
const randomToken = () => crypto.randomBytes(32).toString('base64url');
const hashToken = t => crypto.createHash('sha256').update(String(t)).digest('hex');
function shuffle(arr, rng) {
  const a = arr.slice();
  for (let i=a.length-1;i>0;i--){ const j=Math.floor(rng()*(i+1)); [a[i],a[j]]=[a[j],a[i]]; }
  return a;
}
function mulberry(seed){ return function(){ seed|=0; seed=seed+0x6D2B79F5|0; let t=Math.imul(seed^seed>>>15,1|seed); t=t+Math.imul(t^t>>>7,61|t)^t; return ((t^t>>>14)>>>0)/4294967296; }; }

// ---------------------------------------------------------------- provider config
function parseEmailAddress(value){
  const raw=String(value||'').trim();
  const m=raw.match(/^(.*?)\s*<([^<>\s]+@[^<>\s]+)>$/);
  if (m) return { name:m[1].trim().replace(/^"|"$/g,'') || null, email:m[2].trim() };
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) return { name:null, email:raw };
  return null;
}
const emailFrom = () => process.env.EMAIL_FROM || process.env.SMTP_FROM || '';
const brevoConfigured = () => !!(process.env.BREVO_API_KEY && parseEmailAddress(emailFrom()));
const smtpRawConfigured = () => !!(process.env.SMTP_HOST && parseEmailAddress(emailFrom()));
// Render free blocks outbound SMTP: in production SMTP alone must NOT show
// a working-looking email UI. Only Brevo HTTPS, or SMTP explicitly allowed
// (paid plan) via EMAIL_ALLOW_SMTP=true, counts as configured.
const smtpConfigured = () => smtpRawConfigured() &&
  (!IS_PROD || process.env.EMAIL_ALLOW_SMTP==='true');
const providerConfig = () => ({
  google: !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
  apple: !!(process.env.APPLE_CLIENT_ID && process.env.APPLE_TEAM_ID &&
            process.env.APPLE_KEY_ID && process.env.APPLE_PRIVATE_KEY),
  // In dev without an email provider, magic links are returned/logged.
  email: brevoConfigured() || smtpConfigured() || !IS_PROD,
  emailBrevo: brevoConfigured(),
  emailSmtp: smtpConfigured(),
});
function baseUrl(req){
  if (process.env.APP_BASE_URL) return process.env.APP_BASE_URL.replace(/\/+$/,'');
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  return proto + '://' + (req.headers.host || ('localhost:' + PORT));
}

// ---------------------------------------------------------------- accounts model
function levelFromXp(xp){ return Math.min(MAX_LEVEL, 1 + Math.floor((xp||0)/XP_PER_LEVEL)); }
function normalizeAccount(a){
  a.providers = a.providers || {};
  if (a.deviceId && !a.providers.guest)
    a.providers.guest = { sub:a.deviceId, linkedAt:a.createdAt || Date.now() };
  a.name = a.name || '玩家';
  a.email = a.email || null;
  a.createdAt = a.createdAt || Date.now();
  a.lastLoginAt = a.lastLoginAt || a.createdAt;
  a.xp = a.xp || 0; a.tokens = a.tokens ?? STARTER_TOKENS;
  a.energy = a.energy ?? ENERGY_CAP;
  a.energyUpdatedAt = a.energyUpdatedAt || Date.now();
  a.wins = a.wins || 0; a.losses = a.losses || 0; a.draws = a.draws || 0;
  a.ledger = a.ledger || []; a.history = a.history || [];
  a.revealCredits = a.revealCredits || 0;
  if (a.bindingRewardClaimed === undefined)
    a.bindingRewardClaimed = !isGuestOnly(a);
  a.unlockedSpecials = a.unlockedSpecials || [];
  a.friends = [...new Set(Array.isArray(a.friends)?a.friends:[])];
  a.friendReqIn = [...new Set(Array.isArray(a.friendReqIn)?a.friendReqIn:[])];
  a.passUntil = a.passUntil || null;
  return a;
}
function isGuestOnly(a){
  return !a.providers.google && !a.providers.apple && !a.providers.email;
}
// Player-facing display name: formal accounts show their chosen name; guests
// (whose stored name is usually the generic default) get 訪客·XXXX with a
// short account-id suffix so different guests are distinguishable in-game
// and in match history. A formal account that never set a name likewise
// gets 玩家·XXXX instead of the indistinguishable generic default.
function shortAccountSuffix(id){
  return String(id||'').replace(/[^a-z0-9]/gi,'').slice(-4).toUpperCase() || '????';
}
function accountDisplayName(acct, fallback){
  if (!acct) return fallback || '對手';
  normalizeAccount(acct);
  if (isGuestOnly(acct)) return '訪客·' + shortAccountSuffix(acct.id);
  const name = String(acct.name || fallback || '').trim();
  if (!name || name === '玩家') return '玩家·' + shortAccountSuffix(acct.id);
  return name;
}
function playerDisplayName(player){
  if (!player) return null;
  const acct = player.accountId ? store.getAccount(player.accountId) : null;
  return accountDisplayName(acct, player.name);
}
function refreshEnergy(acct){
  const now = Date.now();
  while (acct.energy < ENERGY_CAP && acct.energyUpdatedAt + ENERGY_REGEN_MS <= now){
    acct.energy++; acct.energyUpdatedAt += ENERGY_REGEN_MS;
  }
  if (acct.energy >= ENERGY_CAP) acct.energyUpdatedAt = now;
  return acct;
}
function accountHasProgress(a){
  return (a.xp||0)>0 || levelFromXp(a.xp)>1 ||
    (a.wins||0)+(a.losses||0)+(a.draws||0)>0 || (a.history||[]).length>0 ||
    a.tokens!==STARTER_TOKENS || (a.revealCredits||0)>0 ||
    (a.unlockedSpecials||[]).length>0;
}
function publicAccount(a, full){
  refreshEnergy(a);
  const level = levelFromXp(a.xp);
  const out = { id:a.id, name:a.name, email:a.email,
    providers:Object.keys(a.providers), guestOnly:isGuestOnly(a),
    energy:a.energy, energyCap:ENERGY_CAP,
    nextEnergyAt: a.energy>=ENERGY_CAP ? null : a.energyUpdatedAt+ENERGY_REGEN_MS,
    tokens:a.tokens, xp:a.xp, level,
    xpIntoLevel: level>=MAX_LEVEL ? XP_PER_LEVEL : a.xp % XP_PER_LEVEL,
    xpForNextLevel: level>=MAX_LEVEL ? null : XP_PER_LEVEL,
    wins:a.wins, losses:a.losses, draws:a.draws,
    matchCount:(a.history||[]).length, hasProgress:accountHasProgress(a),
    revealCredits:a.revealCredits||0, unlockedSpecials:a.unlockedSpecials||[],
    bindingRewardClaimed:!!a.bindingRewardClaimed,
    bindingRewardTokens:BINDING_REWARD_TOKENS,
    passUntil:a.passUntil||null, passActive:!!(a.passUntil&&a.passUntil>Date.now()),
    createdAt:a.createdAt, lastLoginAt:a.lastLoginAt };
  if (full) out.history = a.history.slice(0,200);
  return out;
}

// ---------------------------------------------------------------- persistent store
class PersistentStore {
  constructor(opts={}){
    this.rooms = new Map();
    this.accounts = new Map();
    this.sessions = new Map();      // tokenHash -> {accountId, createdAt, expiresAt}
    this.magicTokens = new Map();   // tokenHash -> {email, bindAccountId, expiresAt}
    this.pendingMerges = new Map(); // id -> {fromAccountId, toAccountId, provider, expiresAt}
    this.adminSessions = new Map(); // tokenHash -> {admin, createdAt, expiresAt}
    this.adminAudit = [];           // newest first; admin customer-service changes
    this.staffAccounts = new Map(); // id -> staff account (owner/admin/customer_service)
    this.offers = new Map();        // id -> offer/promotion
    this.offerClaims = [];          // assignments + claims + coupons
    this.shopProducts = new Map();  // id -> product (admin-editable catalog)
    this.orders = [];               // Stripe orders, newest first
    this.chatHistory = new Map();   // sorted accountId pair -> {messages:[{id,accountId,name,text,at}],permanentBy:[accountId],permanentFrom:{accountId:cutoffMs}}
    this.dataFile = opts.dataFile !== undefined ? opts.dataFile
      : (process.env.DATA_FILE || path.join(__dirname, 'data.json'));
    this.databaseUrl = opts.databaseUrl !== undefined ? opts.databaseUrl
      : (process.env.DATABASE_URL || '');
    this.mode = this.databaseUrl ? 'postgres'
      : (this.dataFile === ':memory:' ? 'memory' : 'file');
    this._pgQueue = Promise.resolve();
    this.ready = this._init();
  }
  serialize(){
    const entries = m => [...m.entries()].map(([k,v]) => ({ key:k, ...v }));
    return { accounts:[...this.accounts.values()],
      sessions:entries(this.sessions), magicTokens:entries(this.magicTokens),
      pendingMerges:entries(this.pendingMerges),
      adminSessions:entries(this.adminSessions), adminAudit:this.adminAudit,
      staffAccounts:[...this.staffAccounts.values()],
      offers:[...this.offers.values()], offerClaims:this.offerClaims,
      shopProducts:[...this.shopProducts.values()], orders:this.orders,
      chatHistory:[...this.chatHistory.entries()].map(([key,v])=>({key,...v})) };
  }
  loadData(d){
    if (!d) return;
    for (const a of d.accounts || []) this.accounts.set(a.id, normalizeAccount(a));
    const load = (map, rows) => { for (const r of rows || []){ const {key,...v}=r; map.set(key,v); } };
    load(this.sessions, d.sessions); load(this.magicTokens, d.magicTokens);
    load(this.pendingMerges, d.pendingMerges); load(this.adminSessions, d.adminSessions);
    this.adminAudit = Array.isArray(d.adminAudit) ? d.adminAudit : [];
    for (const st of d.staffAccounts || []) this.staffAccounts.set(st.id, st);
    for (const o of d.offers || []) this.offers.set(o.id, o);
    this.offerClaims = Array.isArray(d.offerClaims) ? d.offerClaims : [];
    for (const pr of d.shopProducts || []) this.shopProducts.set(pr.id, pr);
    this.orders = Array.isArray(d.orders) ? d.orders : [];
    this.chatHistory = new Map();
    for (const r of d.chatHistory || [])
      if (r && r.key && Array.isArray(r.messages))
        this.chatHistory.set(r.key, normalizeChatRecord(r));
    pruneChatHistory(this.chatHistory);
    const now = Date.now();
    for (const [k,s] of this.sessions) if (s.expiresAt < now) this.sessions.delete(k);
    for (const [k,s] of this.magicTokens) if (s.expiresAt < now) this.magicTokens.delete(k);
    for (const [k,s] of this.pendingMerges) if (s.expiresAt < now) this.pendingMerges.delete(k);
    for (const [k,s] of this.adminSessions) if (s.expiresAt < now) this.adminSessions.delete(k);
  }
  async _init(){
    if (this.mode === 'postgres'){
      const { Pool } = require('pg'); // only dependency, only when DATABASE_URL set
      const url = this.databaseUrl;
      let ssl = false;
      if (process.env.DATABASE_SSL === 'true') ssl = { rejectUnauthorized:false };
      else if (process.env.DATABASE_SSL !== 'false' &&
               (/sslmode=require/.test(url) || /\.render\.com/.test(url)))
        ssl = { rejectUnauthorized:false };
      this.pool = new Pool({ connectionString:url, ssl, max:5 });
      await this.pool.query(
        'CREATE TABLE IF NOT EXISTS hex_store (key TEXT PRIMARY KEY, data JSONB NOT NULL)');
      const r = await this.pool.query("SELECT data FROM hex_store WHERE key='state'");
      if (r.rows.length) this.loadData(r.rows[0].data);
    } else if (this.mode === 'file' && fs.existsSync(this.dataFile)){
      try { this.loadData(JSON.parse(fs.readFileSync(this.dataFile,'utf8'))); }
      catch(e){ console.error('data file unreadable, starting empty:', e.message); }
    }
  }
  save(){
    if (this.mode === 'file'){
      const tmp = this.dataFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.serialize()));
      fs.renameSync(tmp, this.dataFile);
    } else if (this.mode === 'postgres'){
      const snapshot = JSON.stringify(this.serialize());
      this._pgQueue = this._pgQueue.then(() => this.pool.query(
        "INSERT INTO hex_store(key,data) VALUES('state',$1::jsonb) " +
        'ON CONFLICT(key) DO UPDATE SET data=EXCLUDED.data', [snapshot]))
        .catch(e => console.error('postgres save failed:', e.message));
    }
  }
  flush(){ return this._pgQueue; }
  getRoom(code){ return this.rooms.get(code); }
  setRoom(code, room){ this.rooms.set(code, room); }
  getAccount(id){ return this.accounts.get(id); }
  setAccount(id, acct){ this.accounts.set(id, acct); this.save(); }
  deleteAccount(id){ this.accounts.delete(id); this.save(); }
  findAccountByDevice(deviceId){
    for (const a of this.accounts.values())
      if (a.deviceId === deviceId || (a.providers.guest && a.providers.guest.sub === deviceId)) return a;
    return null;
  }
  findAccountByProvider(provider, sub){
    for (const a of this.accounts.values())
      if (a.providers[provider] && a.providers[provider].sub === sub) return a;
    return null;
  }
}
const store = new PersistentStore();
const roomCode = () => {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let c = ''; for (let i=0;i<6;i++) c += chars[crypto.randomInt(chars.length)];
  return store.getRoom(c) ? roomCode() : c;
};

// ---------------------------------------------------------------- account operations
function createAccount({ name, email, deviceId } = {}){
  const a = normalizeAccount({ id:uid(), deviceId:deviceId || uid(),
    name:(name || '玩家').slice(0,24), email:email || null,
    createdAt:Date.now(), lastLoginAt:Date.now(), xp:0,
    energy:ENERGY_CAP, energyUpdatedAt:Date.now(), tokens:STARTER_TOKENS,
    wins:0, losses:0, draws:0, history:[], bindingRewardClaimed:false,
    ledger:[{ at:Date.now(), type:'starter', tokens:STARTER_TOKENS }] });
  store.setAccount(a.id, a);
  return a;
}
function getOrCreateGuestAccount(name, deviceId){
  let a = deviceId ? store.findAccountByDevice(deviceId) : null;
  // A deviceId alone must never impersonate a bound (real-login) account.
  if (a && !isGuestOnly(a)) a = null;
  if (!a) a = createAccount({ name, deviceId });
  if (name) a.name = String(name).slice(0,24);
  store.save();
  return a;
}
function spendEnergy(acct){
  refreshEnergy(acct);
  if (acct.energy < 1) return false;
  if (acct.energy === ENERGY_CAP) acct.energyUpdatedAt = Date.now();
  acct.energy--; store.save(); return true;
}
function addTokens(acct, amount, type){
  acct.tokens += amount;
  acct.ledger.push({ at:Date.now(), type, tokens:amount, balance:acct.tokens });
}
// One-time +100 token reward the first time an account gets a formal
// provider (Google/Apple/email): guest binding, or a brand-new formal
// account's first login. The server-side flag is the single source of
// truth — relogin, binding a 2nd/3rd provider, merging into an account
// that already claimed, and admin edits can never retrigger it.
function grantBindingReward(acct, provider){
  if (!acct || acct.bindingRewardClaimed) return 0;
  acct.bindingRewardClaimed = true;
  const before = acct.tokens;
  acct.tokens += BINDING_REWARD_TOKENS;
  acct.ledger.push({ at:Date.now(), type:'binding_reward',
    tokens:BINDING_REWARD_TOKENS, balance:acct.tokens,
    reason:'綁定帳戶獎勵', provider:provider || null });
  recordAudit({ type:'binding_reward', admin:'system',
    playerId:acct.id, playerName:acct.name, reason:'綁定帳戶獎勵',
    provider:provider || null,
    changes:[{ field:'tokens', old:before, new:acct.tokens }] });
  return BINDING_REWARD_TOKENS;
}
/*
 * Bind / log in with a provider identity.
 * - Identity already on the current account: just log in.
 * - Identity on ANOTHER account: conflict, no silent merge. Returns
 *   { conflict:true, mergeId } for the explicit confirmation flow.
 * - Identity unbound: attach to current account (guest upgrade or adding
 *   Google/Apple to an email account etc.), or create a fresh account.
 * - Current account already bound to a DIFFERENT identity of same provider:
 *   error 'provider_already_bound' (unlinking is not offered).
 */
function guestAccountByDevice(deviceId){
  if (!deviceId) return null;
  const a = store.findAccountByDevice(String(deviceId).slice(0,80));
  return a && isGuestOnly(a) ? a : null;
}
function resolveProviderLogin({ provider, sub, email, name, currentAccount }){
  const existing = store.findAccountByProvider(provider, sub);
  if (existing && currentAccount && existing.id !== currentAccount.id &&
      isGuestOnly(currentAccount)){
    // Guest played first, then logged into an existing formal account
    // (e.g. after returning to the lobby): merge automatically so guest
    // progress/history/XP/tokens are never stranded on the guest account
    // behind a confirmation prompt the player may miss.
    const rewardClaimedBefore = !!(currentAccount.bindingRewardClaimed ||
      existing.bindingRewardClaimed);
    mergeAccounts(currentAccount, existing);
    existing.lastLoginAt = Date.now();
    if (email && !existing.email) existing.email = email;
    store.save();
    return { account:existing, mergedGuest:true,
      bindingReward: (!rewardClaimedBefore && existing.bindingRewardClaimed)
        ? BINDING_REWARD_TOKENS : 0 };
  }
  if (existing && currentAccount && existing.id !== currentAccount.id){
    const mergeId = uid();
    store.pendingMerges.set(mergeId, { fromAccountId:currentAccount.id,
      toAccountId:existing.id, provider, expiresAt:Date.now() + 15*60*1000 });
    store.save();
    return { conflict:true, mergeId, existing };
  }
  if (existing){
    existing.lastLoginAt = Date.now();
    if (email && !existing.email) existing.email = email;
    if (existing.providers[provider]) existing.providers[provider].email = email || existing.providers[provider].email;
    // Normally 0 (already claimed / legacy bound account). Only an
    // account that somehow holds a formal identity without claiming
    // gets the one-time reward here; relogin never repeats it.
    const bindingReward = grantBindingReward(existing, provider);
    store.save();
    return { account:existing, bindingReward };
  }
  const target = currentAccount || createAccount({ name, email });
  const bound = target.providers[provider];
  if (bound && bound.sub !== sub) return { error:'provider_already_bound' };
  target.providers[provider] = { sub, email:email || null, linkedAt:Date.now() };
  if (email && !target.email) target.email = email;
  if (name && (target.name === '玩家' || !target.name)) target.name = String(name).slice(0,24);
  target.lastLoginAt = Date.now();
  // Guest -> first formal binding, adding a provider to an account that
  // has not claimed yet, and brand-new formal account creation all land
  // here; the flag makes it exactly once.
  const bindingReward = grantBindingReward(target, provider);
  store.save();
  return { account:target, bindingReward };
}
function mergeAccounts(from, to){
  const rewardAlreadyClaimed = !!(from.bindingRewardClaimed || to.bindingRewardClaimed);
  to.xp += from.xp; to.wins += from.wins; to.losses += from.losses; to.draws += from.draws;
  to.tokens += from.tokens;
  to.revealCredits = (to.revealCredits||0) + (from.revealCredits||0);
  to.unlockedSpecials = [...new Set([...(to.unlockedSpecials||[]),
    ...(from.unlockedSpecials||[])])];
  if ((from.passUntil||0) > (to.passUntil||0)) to.passUntil = from.passUntil;
  for (const c of store.offerClaims||[])
    if (c.accountId === from.id) c.accountId = to.id;
  refreshEnergy(from); refreshEnergy(to);
  if (from.energy > to.energy){ to.energy = from.energy; to.energyUpdatedAt = from.energyUpdatedAt; }
  to.history = [...from.history, ...to.history]
    .sort((x,y) => new Date(y.at) - new Date(x.at)).slice(0,200);
  to.ledger = [...to.ledger, ...from.ledger,
    { at:Date.now(), type:'merge_in', tokens:from.tokens, balance:to.tokens }];
  for (const [p,v] of Object.entries(from.providers))
    if (!to.providers[p]) to.providers[p] = v;
  if (!to.email && from.email) to.email = from.email;
  to.friends = [...new Set([...(to.friends||[]),...(from.friends||[])])]
    .filter(id=>id!==to.id && id!==from.id);
  to.friendReqIn = [...new Set([...(to.friendReqIn||[]),...(from.friendReqIn||[])])]
    .filter(id=>id!==to.id && id!==from.id && !to.friends.includes(id));
  for (const other of store.accounts.values()){
    if (other.id===from.id||other.id===to.id) continue;
    other.friends=[...new Set((other.friends||[]).map(id=>id===from.id?to.id:id))];
    other.friendReqIn=[...new Set((other.friendReqIn||[]).map(id=>id===from.id?to.id:id))];
  }
  to.bindingRewardClaimed = rewardAlreadyClaimed;
  // Neither side had claimed and the merged account holds a formal
  // identity: grant the one-time reward once, on the merge. If either
  // side already claimed, no second reward.
  if (!isGuestOnly(to)) grantBindingReward(to, 'merge');
  to.lastLoginAt = Date.now();
  for (const [key,rec] of [...store.chatHistory.entries()]){
    if (!key.split(':').includes(from.id)) continue;
    store.chatHistory.delete(key);
    const other=key.split(':').find(id=>id!==from.id);
    if (!other || other===to.id) continue;
    const nk=chatPairKey(to.id,other);
    const remapped=(rec.messages||[]).map(m=>m.accountId===from.id?{...m,accountId:to.id}:m);
    const dest=chatRecord(nk);
    dest.messages=[...dest.messages,...remapped].sort((x,y)=>x.at-y.at)
      .slice((chatPayers(dest).length||chatPayers(rec).length)?-1000:-200);
    for (const payer of chatPayers(rec)){
      const np=payer===from.id?to.id:payer;
      if (!dest.permanentBy.includes(np)) dest.permanentBy.push(np);
      const fromAt=(rec.permanentFrom&&rec.permanentFrom[payer])||0;
      dest.permanentFrom[np]=dest.permanentFrom[np]===undefined
        ? fromAt : Math.min(dest.permanentFrom[np],fromAt);
    }
    dest.permanent=dest.permanentBy.length>0;
  }
  pruneChatHistory();
  for (const s of store.sessions.values())
    if (s.accountId === from.id) s.accountId = to.id;
  store.accounts.delete(from.id);
  store.save();
  return to;
}

// ---------------------------------------------------------------- sessions
function sessionSecret(){ return process.env.SESSION_SECRET || 'dev-only-insecure-secret'; }
function signSessionToken(token){
  const sig = crypto.createHmac('sha256', sessionSecret()).update(token).digest('base64url');
  return token + '.' + sig;
}
function parseCookies(req){
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')){
    const i = part.indexOf('='); if (i < 0) continue;
    out[part.slice(0,i).trim()] = decodeURIComponent(part.slice(i+1).trim());
  }
  return out;
}
function createSession(res, req, account){
  const token = randomToken();
  store.sessions.set(hashToken(token),
    { accountId:account.id, createdAt:Date.now(), expiresAt:Date.now() + SESSION_TTL_MS });
  store.save();
  const secure = IS_PROD || (req.headers['x-forwarded-proto'] || '').includes('https');
  res.setHeader('Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(signSessionToken(token))}; Path=/; HttpOnly; ` +
    `SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS/1000)}${secure ? '; Secure' : ''}`);
}
function clearSession(res, req){
  const raw = parseCookies(req)[SESSION_COOKIE];
  if (raw) store.sessions.delete(hashToken(raw.split('.')[0]));
  store.save();
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}
function sessionAccount(req){
  const raw = parseCookies(req)[SESSION_COOKIE];
  if (!raw) return null;
  const [token, sig] = raw.split('.');
  if (!token || !sig) return null;
  const expect = crypto.createHmac('sha256', sessionSecret()).update(token).digest('base64url');
  if (sig.length !== expect.length ||
      !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  const s = store.sessions.get(hashToken(token));
  if (!s || s.expiresAt < Date.now()) return null;
  return store.getAccount(s.accountId) || null;
}
// Sliding renewal: an active guest (or logged-in player) who keeps coming
// back should not lose their account just because the original 30-day
// cookie aged out. Refresh expiry + cookie when under half the TTL remains.
function touchSession(req, res, account){
  if (!account) return;
  const raw = parseCookies(req)[SESSION_COOKIE];
  if (!raw) return;
  const token = raw.split('.')[0];
  const s = store.sessions.get(hashToken(token));
  if (!s || s.accountId !== account.id) return;
  if (s.expiresAt - Date.now() > SESSION_TTL_MS/2) return;
  s.expiresAt = Date.now() + SESSION_TTL_MS;
  store.save();
  const secure = IS_PROD || (req.headers['x-forwarded-proto'] || '').includes('https');
  res.setHeader('Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(raw)}; Path=/; HttpOnly; ` +
    `SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS/1000)}${secure ? '; Secure' : ''}`);
}
// ---------------------------------------------------------------- admin / staff accounts
// Proper staff account system. Roles: owner > admin > customer_service.
// Bootstrap: if no staff account exists yet and ADMIN_PASSWORD is set, the
// first owner is created from ADMIN_USERNAME (default "admin") +
// ADMIN_PASSWORD. After that, env password no longer logs anyone in —
// staff log in with their own username/password (scrypt-hashed, salted).
// ADMIN_EMAILS remains an allowlist fallback: a player already logged in
// with a verified email on that list can enter as owner (first time it
// creates a linked owner staff record). No default password exists.
const STAFF_ROLES = ['owner','admin','customer_service'];
function adminEmails(){
  return String(process.env.ADMIN_EMAILS || '').split(',')
    .map(s => s.trim().toLowerCase()).filter(Boolean);
}
function hashPassword(pw){
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pw), salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}
function verifyPassword(pw, stored){
  if (!stored || typeof pw !== 'string') return false;
  const parts = String(stored).split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const hash = crypto.scryptSync(pw, parts[1], 64);
  const expect = Buffer.from(parts[2], 'hex');
  return hash.length === expect.length && crypto.timingSafeEqual(hash, expect);
}
function findStaffByUsername(username){
  const u = String(username || '').trim().toLowerCase();
  for (const st of store.staffAccounts.values())
    if (st.username === u) return st;
  return null;
}
function createStaffAccount({ username, email, password, role, createdBy, mustChangePassword }){
  const st = { id:uid(), username:String(username).trim().toLowerCase(),
    email: email ? String(email).trim().toLowerCase() : null,
    passwordHash: password ? hashPassword(password) : null,
    role, status:'active', createdBy:createdBy || 'bootstrap',
    createdAt:Date.now(), lastLoginAt:null,
    mustChangePassword: !!mustChangePassword };
  store.staffAccounts.set(st.id, st);
  store.save();
  return st;
}
function ensureBootstrapStaff(){
  if (store.staffAccounts.size > 0) return null;
  if (!process.env.ADMIN_PASSWORD) return null;
  const username = String(process.env.ADMIN_USERNAME || 'admin').trim().toLowerCase() || 'admin';
  return createStaffAccount({ username, email:adminEmails()[0] || null,
    password:process.env.ADMIN_PASSWORD, role:'owner',
    createdBy:'bootstrap', mustChangePassword:true });
}
function adminConfig(){
  ensureBootstrapStaff();
  const staffEnabled = store.staffAccounts.size > 0;
  const allowlistEnabled = adminEmails().length > 0;
  return { enabled:staffEnabled || allowlistEnabled,
    passwordEnabled:staffEnabled, allowlistEnabled,
    bootstrapUsername: staffEnabled ? null
      : String(process.env.ADMIN_USERNAME || 'admin') };
}
function publicStaff(st){
  return { id:st.id, username:st.username, email:st.email, role:st.role,
    status:st.status, createdBy:st.createdBy, createdAt:st.createdAt,
    lastLoginAt:st.lastLoginAt, mustChangePassword:!!st.mustChangePassword };
}
function recordAudit(entry){
  const e = { id:uid(), at:Date.now(), ...entry };
  store.adminAudit.unshift(e);
  store.adminAudit = store.adminAudit.slice(0,5000);
  store.save();
  return e;
}
const adminLoginRate = new Map(); // ip -> [failed timestamps]
function adminRateKey(req){
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}
function adminLoginRateOk(req){
  const now = Date.now();
  const arr = (adminLoginRate.get(adminRateKey(req)) || [])
    .filter(t => now - t < 15*60*1000);
  adminLoginRate.set(adminRateKey(req), arr);
  return arr.length < 5;
}
function adminLoginFailed(req){
  const arr = adminLoginRate.get(adminRateKey(req)) || [];
  arr.push(Date.now()); adminLoginRate.set(adminRateKey(req), arr);
}
function createAdminSession(res, req, staff){
  const token = randomToken();
  store.adminSessions.set(hashToken(token),
    { staffId:staff.id, admin:staff.username, role:staff.role,
      createdAt:Date.now(), expiresAt:Date.now() + ADMIN_SESSION_TTL_MS });
  staff.lastLoginAt = Date.now();
  store.save();
  const secure = IS_PROD || (req.headers['x-forwarded-proto'] || '').includes('https');
  res.setHeader('Set-Cookie',
    `${ADMIN_COOKIE}=${encodeURIComponent(signSessionToken(token))}; Path=/; HttpOnly; ` +
    `SameSite=Strict; Max-Age=${Math.floor(ADMIN_SESSION_TTL_MS/1000)}${secure ? '; Secure' : ''}`);
  return token;
}
function adminSession(req){
  const raw = parseCookies(req)[ADMIN_COOKIE];
  if (!raw) return null;
  const [token, sig] = raw.split('.');
  if (!token || !sig) return null;
  const expect = crypto.createHmac('sha256', sessionSecret()).update(token).digest('base64url');
  if (sig.length !== expect.length ||
      !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  const s = store.adminSessions.get(hashToken(token));
  if (!s || s.expiresAt < Date.now()) return null;
  const staff = store.staffAccounts.get(s.staffId);
  if (!staff || staff.status !== 'active') return null; // disabled = locked out now
  return { ...s, token, staff, admin:staff.username, role:staff.role };
}
function canManageStaff(admin){ return admin && ['owner','admin'].includes(admin.role); }
// Chat content is supervisor-only: owner/admin may review it for safety or
// complaints; customer_service must never receive it from the server.
function canViewPlayerChats(admin){ return canManageStaff(admin); }
function canManageTargetStaff(admin, target){
  if (!canManageStaff(admin)) return false;
  if (target && target.role === 'owner' && admin.role !== 'owner') return false;
  return true;
}
function adminCsrfToken(admin){
  // Derived from the httpOnly admin token: the UI can fetch it from the
  // status endpoint, a cross-site attacker cannot read it.
  return crypto.createHmac('sha256', sessionSecret())
    .update('admin-csrf:' + admin.token).digest('base64url');
}
function adminCsrfOk(req, admin){
  const given = String(req.headers['x-csrf-token'] || '');
  const expect = adminCsrfToken(admin);
  return given.length === expect.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expect));
}
// Player view for customer service: never expose provider subs, device ids,
// session/magic tokens or any secret — only bound status + provider email.
function adminPlayerSummary(a){
  refreshEnergy(a);
  return { id:a.id, name:a.name, email:a.email, guestOnly:isGuestOnly(a),
    providers:Object.entries(a.providers).map(([provider,v]) =>
      ({ provider, email:(v && v.email) || null,
         linkedAt:(v && v.linkedAt) || null })),
    level:levelFromXp(a.xp), xp:a.xp, tokens:a.tokens,
    energy:a.energy, energyCap:ENERGY_CAP,
    wins:a.wins, losses:a.losses, draws:a.draws,
    matchCount:(a.history || []).length,
    revealCredits:a.revealCredits||0, unlockedSpecials:a.unlockedSpecials||[],
    bindingRewardClaimed:!!a.bindingRewardClaimed,
    createdAt:a.createdAt, lastLoginAt:a.lastLoginAt };
}
function adminPlayerDetail(a){
  return { ...adminPlayerSummary(a),
    history:(a.history || []).slice(0,50),
    ledger:(a.ledger || []).slice(-50).reverse(),
    audit:store.adminAudit.filter(e => e.playerId === a.id).slice(0,50) };
}
// Supervisor-only view of a player's stored pair chats. Callers MUST gate
// this behind canViewPlayerChats() and audit-log every view; never include
// the result in the ordinary player detail payload.
function adminPlayerChats(a){
  if (pruneChatHistory()) store.save();
  const pairs=[];
  for (const [key,rec] of store.chatHistory){
    const ids=String(key).split(':');
    if (!ids.includes(a.id)) continue;
    const otherId=ids.find(id=>id!==a.id) || null;
    const other=otherId ? store.getAccount(otherId) : null;
    const all=[...((rec && rec.messages) || [])]
      .filter(m=>m && typeof m.text==='string')
      .sort((x,y)=>(x.at||0)-(y.at||0));
    if (!all.length) continue;
    const payers=chatPayers(rec);
    pairs.push({ otherId, otherName:other ? other.name : '（已刪除帳戶）',
      permanentSelf:payers.includes(a.id),
      permanentOther:!!(otherId && payers.includes(otherId)),
      messageCount:all.length, truncated:all.length>500,
      lastAt:all[all.length-1].at || null,
      messages:all.slice(-500).map(m=>({ id:m.id||null,
        accountId:m.accountId||null, name:m.name||'玩家',
        mine:m.accountId===a.id, text:m.text, at:m.at||null })) });
  }
  pairs.sort((x,y)=>(y.lastAt||0)-(x.lastAt||0));
  return pairs.slice(0,50);
}

const ADMIN_EDITABLE = ['name','level','xp','tokens','energy','wins','losses','draws'];
function adminEditPlayer(acct, body, adminLabel){
  const reason = String(body.reason || '').trim();
  if (!reason) return { status:400, error:'reason_required',
    message:'每次更改都要填原因（客戶服務紀錄）。' };
  if (reason.length > 500) return { status:400, error:'reason_too_long' };
  for (const k of Object.keys(body)){
    if (k !== 'reason' && !ADMIN_EDITABLE.includes(k))
      return { status:400, error:'field_not_editable', field:k,
        message:'呢個欄位唔可以喺後台改（登入身份唔可以直接改）。' };
  }
  const intField = (k, min, max) => {
    if (body[k] === undefined) return null;
    const v = body[k];
    if (!Number.isInteger(v) || v < min || v > max)
      return { status:400, error:'bad_value', field:k,
        message:`${k} 要係 ${min}–${max} 之間嘅整數。` };
    return v;
  };
  const next = {};
  if (body.name !== undefined){
    const name = String(body.name).trim();
    if (!name || name.length > 24)
      return { status:400, error:'bad_value', field:'name',
        message:'顯示名要 1–24 個字。' };
    next.name = name;
  }
  for (const [k,min,max] of [['level',1,MAX_LEVEL],['xp',0,10000000],
      ['tokens',0,10000000],['energy',0,ENERGY_CAP],
      ['wins',0,1000000],['losses',0,1000000],['draws',0,1000000]]){
    const v = intField(k, min, max);
    if (v && typeof v === 'object') return v;
    if (v !== null) next[k] = v;
  }
  // Level is derived from XP. Setting level alone moves XP to that level
  // keeping progress inside the level; setting both must agree.
  if (next.level !== undefined && next.xp === undefined)
    next.xp = (next.level - 1) * XP_PER_LEVEL + (acct.xp % XP_PER_LEVEL);
  if (next.level !== undefined && next.xp !== undefined &&
      levelFromXp(next.xp) !== next.level)
    return { status:400, error:'level_xp_mismatch',
      message:'等級同經驗唔夾：等級由經驗計算，500 XP 一級，最高 Lv.10。' };
  refreshEnergy(acct);
  const before = { name:acct.name, level:levelFromXp(acct.xp), xp:acct.xp,
    tokens:acct.tokens, energy:acct.energy,
    wins:acct.wins, losses:acct.losses, draws:acct.draws };
  const changes = [];
  for (const k of ADMIN_EDITABLE){
    if (next[k] === undefined) continue;
    const newVal = k === 'level' ? levelFromXp(next.xp) : next[k];
    if (before[k] !== newVal) changes.push({ field:k, old:before[k], new:newVal });
  }
  if (!changes.length) return { status:400, error:'no_changes',
    message:'冇任何參數有改變。' };
  if (next.name !== undefined) acct.name = next.name;
  if (next.xp !== undefined) acct.xp = next.xp;
  if (next.tokens !== undefined){
    const delta = next.tokens - acct.tokens;
    acct.tokens = next.tokens;
    acct.ledger.push({ at:Date.now(), type:'admin_adjust', tokens:delta,
      balance:acct.tokens, reason, admin:adminLabel });
  }
  if (next.energy !== undefined){
    acct.energy = next.energy;
    acct.energyUpdatedAt = Date.now(); // regen counts from the adjustment
  }
  for (const k of ['wins','losses','draws'])
    if (next[k] !== undefined) acct[k] = next[k];
  const entry = { id:uid(), at:Date.now(), type:'player_edit', admin:adminLabel,
    playerId:acct.id, playerName:acct.name, reason, changes };
  store.adminAudit.unshift(entry);
  store.adminAudit = store.adminAudit.slice(0,5000);
  store.save();
  return { entry, player:adminPlayerDetail(acct) };
}


// ---------------------------------------------------------------- shop / Stripe
function ensureCatalog(){
  if (store.shopProducts.size) return;
  for (const pr of DEFAULT_PRODUCTS)
    store.shopProducts.set(pr.id, { ...pr, prices:{...pr.prices},
      createdAt:Date.now(), updatedAt:Date.now(), createdBy:'default' });
  store.save();
}
function stripeConfig(){
  const secret = process.env.STRIPE_SECRET_KEY || '';
  return { configured: !!(secret && process.env.STRIPE_WEBHOOK_SECRET),
    checkoutConfigured: !!secret,
    webhookConfigured: !!process.env.STRIPE_WEBHOOK_SECRET,
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || null,
    testMode: secret.startsWith('sk_test_'),
    liveMode: secret.startsWith('sk_live_') };
}
function publicProduct(pr){
  return { id:pr.id, name:pr.name, description:pr.description||'', kind:pr.kind,
    tokens:pr.tokens||0, energy:pr.energy||0, revealCredits:pr.revealCredits||0,
    passDays:pr.passDays||0, prices:pr.prices||{}, active:pr.active!==false,
    sort:pr.sort||0 };
}
function validateProductBody(b, existing){
  const pr = { ...(existing||{}), prices:{...((existing||{}).prices||{})} };
  if (b.id!==undefined && !existing){
    pr.id=String(b.id).trim().toLowerCase();
    if (!/^[a-z0-9_-]{3,40}$/.test(pr.id)) return {error:'bad_product_id',message:'產品 ID 要 3–40 個英文小楷／數字／_／-。'};
    if (store.shopProducts.has(pr.id)) return {error:'product_exists',message:'呢個產品 ID 已經存在。'};
  }
  if (b.name!==undefined) pr.name=String(b.name).trim().slice(0,60);
  if (!pr.name) return {error:'bad_product_name',message:'產品要有名。'};
  if (b.description!==undefined) pr.description=String(b.description).slice(0,200);
  if (b.kind!==undefined) pr.kind=b.kind;
  pr.kind=pr.kind||'tokens';
  if (!['tokens','energy','reveal','pass'].includes(pr.kind)) return {error:'bad_product_kind'};
  for (const k of ['tokens','energy','revealCredits','passDays','sort']){
    if (b[k]!==undefined){
      if (!Number.isInteger(b[k])||b[k]<0||b[k]>1000000) return {error:'bad_value',field:k};
      pr[k]=b[k];
    }
    pr[k]=pr[k]||0;
  }
  if (b.prices!==undefined){
    if (!b.prices||typeof b.prices!=='object') return {error:'bad_prices'};
    for (const cur of ['hkd','twd']){
      if (b.prices[cur]!==undefined){
        if (!Number.isInteger(b.prices[cur])||b.prices[cur]<0||b.prices[cur]>100000000)
          return {error:'bad_value',field:'prices.'+cur,message:'價錢要係整數（最小單位，例如 HK$18 = 1800）。'};
        pr.prices[cur]=b.prices[cur];
      }
    }
  }
  if (!pr.prices.hkd && !pr.prices.twd)
    return {error:'bad_prices',message:'至少要設定 HKD 或者 TWD 價錢（最小單位）。'};
  if (b.active!==undefined) pr.active=!!b.active;
  pr.active=pr.active!==false;
  pr.description=pr.description||'';
  return { product:pr };
}
function findCoupon(acct, code){
  if (!code) return null;
  const c=String(code).trim().toUpperCase();
  const claim=store.offerClaims.find(x=>x.playerId===acct.id&&x.coupon&&
    String(x.coupon.code).toUpperCase()===c);
  if (!claim) return { error:'coupon_not_found', message:'搵唔到呢張折扣券，或者唔係你嘅。' };
  if (claim.coupon.used) return { error:'coupon_used', message:'呢張折扣券已經用咗。' };
  if (claim.coupon.expiresAt && claim.coupon.expiresAt<Date.now())
    return { error:'coupon_expired', message:'呢張折扣券已經過期。' };
  return { claim, coupon:claim.coupon };
}
function discountedAmount(amount, coupon){
  if (!coupon) return amount;
  let off=0;
  if (coupon.discountType==='percent')
    off=Math.floor(amount*Math.min(100,coupon.discountValue||0)/100);
  else off=Math.round((coupon.discountValue||0)*100); // fixed = major units
  return Math.max(0, amount-off);
}
function stripeForm(params, prefix, out){
  out=out||new URLSearchParams();
  for (const [k,v] of Object.entries(params)){
    if (v===undefined||v===null) continue;
    const key=prefix?`${prefix}[${k}]`:k;
    if (Array.isArray(v)) v.forEach((item,i)=>stripeForm(item,`${key}[${i}]`,out));
    else if (typeof v==='object') stripeForm(v,key,out);
    else out.append(key,String(v));
  }
  return out;
}
function stripeApi(pathname, params){
  // STRIPE_API_BASE override exists for tests (local mock); production
  // must leave it unset so calls go to api.stripe.com.
  const base=(process.env.STRIPE_API_BASE||'https://api.stripe.com').replace(/\/+$/,'');
  const body=stripeForm(params).toString();
  return new Promise((resolve,reject)=>{
    const u=new URL(base+pathname);
    const lib=u.protocol==='http:'?http:https;
    const req=lib.request(u,{method:'POST',headers:{
      Authorization:'Bearer '+(process.env.STRIPE_SECRET_KEY||''),
      'Content-Type':'application/x-www-form-urlencoded',
      'Content-Length':Buffer.byteLength(body)}},res=>{
      let d='';res.on('data',c=>d+=c);res.on('end',()=>{
        let j={};try{j=JSON.parse(d||'{}');}catch{}
        if(res.statusCode>=200&&res.statusCode<300)resolve(j);
        else reject(Object.assign(new Error((j.error&&j.error.message)||('stripe_http_'+res.statusCode)),
          {status:res.statusCode,stripe:j}));
      });});
    req.on('error',reject);req.end(body);
  });
}
function verifyStripeSignature(rawBody, header, secret, toleranceSec){
  if (!header||!secret) return false;
  const parts={};
  for (const kv of String(header).split(',')){
    const i=kv.indexOf('='); if(i>0) parts[kv.slice(0,i).trim()]=kv.slice(i+1).trim();
  }
  const t=parseInt(parts.t), v1=parts.v1;
  if (!t||!v1) return false;
  if (Math.abs(Date.now()/1000-t)>(toleranceSec||300)) return false;
  const expect=crypto.createHmac('sha256',secret)
    .update(t+'.'+rawBody).digest('hex');
  return expect.length===v1.length &&
    crypto.timingSafeEqual(Buffer.from(expect),Buffer.from(v1));
}
function creditOrder(order){
  const acct=store.getAccount(order.playerId);
  if (!acct) return false;
  const g=order.grants||{};
  refreshEnergy(acct);
  if (g.tokens){ acct.tokens+=g.tokens;
    acct.ledger.push({at:Date.now(),type:'shop_purchase',tokens:g.tokens,
      balance:acct.tokens,orderId:order.id,productId:order.productId}); }
  if (g.energy){ acct.energy=Math.min(ENERGY_CAP,acct.energy+g.energy);
    acct.energyUpdatedAt=Date.now(); }
  if (g.revealCredits) acct.revealCredits=(acct.revealCredits||0)+g.revealCredits;
  if (g.passDays){
    const from=Math.max(Date.now(),acct.passUntil||0);
    acct.passUntil=from+g.passDays*24*3600*1000;
  }
  return true;
}
function processPaidSession(session){
  const md=session.metadata||{};
  let order=store.orders.find(o=>o.id===md.order_id) ||
            store.orders.find(o=>o.stripeSessionId===session.id);
  if (!order){
    // Unknown order (e.g. created elsewhere): record it, credit nobody
    // until staff reconcile — never guess the player.
    order={ id:uid(), playerId:md.player_id||null, productId:md.product_id||null,
      status:'unmatched', createdAt:Date.now(), grants:{} };
    store.orders.unshift(order);
  }
  if (order.status==='paid'||order.status==='refunded')
    return { order, idempotent:true }; // webhook retry: credit once only
  order.stripeSessionId=session.id;
  order.stripePaymentIntentId=session.payment_intent||order.stripePaymentIntentId||null;
  order.amountTotal=session.amount_total??order.amountTotal;
  order.currency=session.currency||order.currency;
  order.paidAt=Date.now(); order.updatedAt=Date.now();
  const credited=creditOrder(order);
  order.status=credited?'paid':'unmatched';
  if (order.couponCode){
    const acct=store.getAccount(order.playerId);
    if (acct){ const f=findCoupon(acct,order.couponCode);
      if (f&&f.claim){ f.claim.coupon.used=true; f.claim.coupon.usedAt=Date.now();
        f.claim.coupon.orderId=order.id; } }
  }
  recordAudit({type:'order_paid',admin:'stripe-webhook',playerId:order.playerId,
    orderId:order.id,reason:'Stripe 付款成功，自動入帳：'+(order.productName||order.productId||''),
    changes:[{field:'order_status',old:'pending',new:order.status}]});
  store.save();
  return { order, idempotent:false };
}
function publicOrder(o){
  const acct=o.playerId?store.getAccount(o.playerId):null;
  return { ...o, playerName:acct?acct.name:null,
    playerEmail:acct?acct.email:null };
}

// ---------------------------------------------------------------- offers / promotions
const OFFER_TYPES = ['token_grant','energy_grant','discount_coupon','free_reveal','special_unlock'];
function publicOffer(o, acct){
  const claim = acct ? store.offerClaims.find(c=>c.offerId===o.id && c.playerId===acct.id) : null;
  return { id:o.id, name:o.name, type:o.type, amount:o.amount||0,
    discountType:o.discountType||null, discountValue:o.discountValue||0,
    specialId:o.specialId||null, startsAt:o.startsAt, endsAt:o.endsAt,
    target:o.target, maxRedemptions:o.maxRedemptions,
    redemptionCount:o.redemptionCount||0, status:o.status,
    hasPromoCode:!!o.promoCode, createdBy:o.createdBy, createdAt:o.createdAt,
    assigned:!!(claim && claim.status==='assigned'),
    claimed:!!(claim && claim.status==='claimed'),
    coupon: claim && claim.coupon ? claim.coupon : null };
}
function offerEligibility(o, acct, code){
  const now=Date.now();
  if (!o || o.status!=='active') return 'offer_not_active';
  if (o.startsAt && now < o.startsAt) return 'offer_not_started';
  if (o.endsAt && now > o.endsAt) return 'offer_expired';
  const claim=store.offerClaims.find(c=>c.offerId===o.id && c.playerId===acct.id);
  if (claim && claim.status==='claimed') return 'already_claimed';
  if (o.maxRedemptions && (o.redemptionCount||0) >= o.maxRedemptions && !claim)
    return 'offer_fully_redeemed';
  const assigned = claim && claim.status==='assigned';
  if (o.target==='specific' && !assigned && o.targetPlayerId!==acct.id)
    return 'offer_not_for_you';
  if (o.target==='new' && !assigned){
    const ageDays=(now-(acct.createdAt||now))/(24*3600*1000);
    const games=(acct.wins||0)+(acct.losses||0)+(acct.draws||0);
    if (ageDays>7 || games>=5) return 'offer_new_players_only';
  }
  if (o.promoCode && !assigned &&
      String(code||'').trim().toUpperCase() !== String(o.promoCode).toUpperCase())
    return 'bad_promo_code';
  return null;
}
function claimOffer(o, acct, code){
  const err=offerEligibility(o,acct,code);
  if (err) return { error:err };
  refreshEnergy(acct);
  let claim=store.offerClaims.find(c=>c.offerId===o.id && c.playerId===acct.id);
  if (!claim){ claim={ id:uid(), offerId:o.id, playerId:acct.id,
    assignedBy:null, assignedAt:null, status:'assigned' };
    store.offerClaims.push(claim); }
  const amount=o.amount||0;
  if (o.type==='token_grant'){
    acct.tokens+=amount;
    acct.ledger.push({at:Date.now(),type:'offer_claim',tokens:amount,
      balance:acct.tokens,offerId:o.id,offerName:o.name});
  } else if (o.type==='energy_grant'){
    acct.energy=Math.min(ENERGY_CAP, acct.energy+amount);
    acct.energyUpdatedAt=Date.now();
  } else if (o.type==='free_reveal'){
    acct.revealCredits=(acct.revealCredits||0)+Math.max(1,amount);
  } else if (o.type==='special_unlock'){
    acct.unlockedSpecials=acct.unlockedSpecials||[];
    if (o.specialId && !acct.unlockedSpecials.includes(o.specialId))
      acct.unlockedSpecials.push(o.specialId);
  } else if (o.type==='discount_coupon'){
    claim.coupon={ code:'CPN-'+crypto.randomBytes(4).toString('hex').toUpperCase(),
      discountType:o.discountType||'percent', discountValue:o.discountValue||0,
      expiresAt:o.endsAt||null, used:false, usedAt:null };
  }
  claim.status='claimed'; claim.claimedAt=Date.now();
  o.redemptionCount=(o.redemptionCount||0)+1;
  recordAudit({ type:'offer_claim', admin:'player:'+acct.id, playerId:acct.id,
    playerName:acct.name, offerId:o.id, reason:'玩家領取優惠：'+o.name,
    changes:[{field:o.type,old:null,new:amount||o.discountValue||o.specialId||1}] });
  store.save();
  return { claim, offer:publicOffer(o,acct) };
}
function validateOfferBody(b, existing){
  const o={ ...(existing||{}) };
  if (b.name!==undefined) o.name=String(b.name).trim().slice(0,60);
  if (!o.name) return {error:'bad_offer_name',message:'優惠要有名。'};
  if (b.type!==undefined) o.type=b.type;
  if (!OFFER_TYPES.includes(o.type)) return {error:'bad_offer_type',message:'優惠類型唔啱。'};
  const intIn=(k,min,max)=>{ if(b[k]===undefined) return true;
    if(!Number.isInteger(b[k])||b[k]<min||b[k]>max) return false; o[k]=b[k]; return true; };
  if(!intIn('amount',0,1000000)) return {error:'bad_value',field:'amount'};
  if(!intIn('discountValue',0,1000000)) return {error:'bad_value',field:'discountValue'};
  if(!intIn('maxRedemptions',0,1000000)) return {error:'bad_value',field:'maxRedemptions'};
  if (b.discountType!==undefined){
    if(!['percent','fixed'].includes(b.discountType)) return {error:'bad_discount_type'};
    o.discountType=b.discountType;
  }
  if (o.type==='discount_coupon'){
    o.discountType=o.discountType||'percent';
    if(!o.discountValue) return {error:'bad_value',field:'discountValue',message:'折扣券要有折扣值。'};
    if(o.discountType==='percent' && o.discountValue>100)
      return {error:'bad_value',field:'discountValue',message:'百分比折扣唔可以過 100。'};
  }
  if (['token_grant','energy_grant','free_reveal'].includes(o.type) && !o.amount)
    return {error:'bad_value',field:'amount',message:'呢種優惠要有數量。'};
  if (b.specialId!==undefined) o.specialId=b.specialId||null;
  if (o.type==='special_unlock' &&
      !SPECIAL_POOL.some(s=>s.id===o.specialId))
    return {error:'bad_special',message:'要揀一張特別牌解鎖。'};
  for (const k of ['startsAt','endsAt']){
    if (b[k]!==undefined) o[k]=b[k]?Number(b[k]):null;
    if (o[k] && !Number.isFinite(o[k])) return {error:'bad_value',field:k};
  }
  if (o.startsAt && o.endsAt && o.endsAt<=o.startsAt)
    return {error:'bad_offer_time',message:'結束時間要遲過開始時間。'};
  if (b.target!==undefined) o.target=b.target;
  o.target=o.target||'all';
  if(!['all','new','specific'].includes(o.target)) return {error:'bad_offer_target'};
  if (b.targetPlayerId!==undefined) o.targetPlayerId=b.targetPlayerId||null;
  if (o.target==='specific' && o.targetPlayerId && !store.getAccount(o.targetPlayerId))
    return {error:'player_not_found'};
  if (b.promoCode!==undefined)
    o.promoCode=b.promoCode?String(b.promoCode).trim().toUpperCase().slice(0,32):null;
  if (b.status!==undefined){
    if(!['active','disabled'].includes(b.status)) return {error:'bad_offer_status'};
    o.status=b.status;
  }
  o.amount=o.amount||0; o.discountValue=o.discountValue||0;
  o.maxRedemptions=o.maxRedemptions||0; o.status=o.status||'active';
  o.startsAt=o.startsAt||null; o.endsAt=o.endsAt||null;
  o.targetPlayerId=o.targetPlayerId||null; o.promoCode=o.promoCode||null;
  o.specialId=o.specialId||null; o.discountType=o.discountType||null;
  return { offer:o };
}
function grantToPlayer(acct, body, adminLabel){
  const reason=String(body.reason||'').trim();
  if(!reason) return {status:400,error:'reason_required',message:'派獎要填原因。'};
  const tokens=body.tokens===undefined?0:body.tokens;
  const energy=body.energy===undefined?0:body.energy;
  if(!Number.isInteger(tokens)||tokens<0||tokens>1000000 ||
     !Number.isInteger(energy)||energy<0||energy>ENERGY_CAP)
    return {status:400,error:'bad_value',message:'代幣／對戰次數數量唔啱。'};
  if(!tokens && !energy) return {status:400,error:'no_changes',message:'要派代幣或者對戰次數。'};
  refreshEnergy(acct);
  const changes=[];
  if(tokens){ changes.push({field:'tokens',old:acct.tokens,new:acct.tokens+tokens});
    acct.tokens+=tokens;
    acct.ledger.push({at:Date.now(),type:'admin_grant',tokens,balance:acct.tokens,reason,admin:adminLabel}); }
  if(energy){ const nv=Math.min(ENERGY_CAP,acct.energy+energy);
    changes.push({field:'energy',old:acct.energy,new:nv});
    acct.energy=nv; acct.energyUpdatedAt=Date.now(); }
  const entry=recordAudit({type:'grant',admin:adminLabel,playerId:acct.id,
    playerName:acct.name,reason,changes});
  store.save();
  return {entry,player:adminPlayerDetail(acct)};
}

// OAuth state (CSRF) + Apple nonce: short-lived, in-memory only.
const oauthStates = new Map();
function newOAuthState(provider, bindAccountId, deviceId){
  const state = randomToken();
  oauthStates.set(state, { provider, bindAccountId:bindAccountId || null, deviceId:deviceId || null,
    nonce:randomToken(), expiresAt:Date.now() + 10*60*1000 });
  return state;
}
function takeOAuthState(state, provider){
  const s = oauthStates.get(state);
  oauthStates.delete(state);
  if (!s || s.provider !== provider || s.expiresAt < Date.now()) return null;
  return s;
}

// ---------------------------------------------------------------- email (magic link via Brevo HTTPS API, SMTP fallback)
function smtpSend({ to, subject, text }){
  const host = process.env.SMTP_HOST, from = emailFrom();
  const fromAddr = parseEmailAddress(from);
  const port = parseInt(process.env.SMTP_PORT) || 587;
  const user = process.env.SMTP_USER, pass = process.env.SMTP_PASS;
  const implicitTls = process.env.SMTP_SECURE === 'true' || port === 465;
  return new Promise((resolve, reject) => {
    let sock, buf = '', waiters = [], lines = [];
    const timer = setTimeout(() => fail(new Error('smtp_timeout')), 20000);
    function fail(e){ clearTimeout(timer); try{ sock && sock.destroy(); }catch{} reject(e); }
    function onData(d){
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0){
        const line = buf.slice(0,i); buf = buf.slice(i+2);
        lines.push(line);
        if (/^\d{3} /.test(line)){ // final line of a (possibly multiline) reply
          const reply = lines.join('\n'); lines = [];
          const w = waiters.shift(); if (w) w(reply);
        }
      }
    }
    function read(){ return new Promise(r => waiters.push(r)); }
    async function cmd(c, expect){
      if (c) sock.write(c + '\r\n');
      const reply = await read();
      if (expect && !reply.startsWith(expect)) throw new Error('smtp: ' + reply);
      return reply;
    }
    function attach(s){ sock = s; sock.on('data', onData); sock.on('error', fail); }
    (async () => {
      attach(implicitTls
        ? tls.connect({ host, port, servername:host })
        : net.connect({ host, port }));
      await new Promise((r,j) => { sock.once('connect', r); sock.once('secureConnect', r); sock.once('error', j); });
      await cmd(null, '220');
      let ehlo = await cmd('EHLO hex-number-battle', '250');
      if (!implicitTls && /STARTTLS/i.test(ehlo) && process.env.SMTP_STARTTLS !== 'false'){
        await cmd('STARTTLS', '220');
        const plain = sock; plain.removeAllListeners('data');
        attach(tls.connect({ socket:plain, servername:host }));
        await new Promise((r,j) => { sock.once('secureConnect', r); sock.once('error', j); });
        ehlo = await cmd('EHLO hex-number-battle', '250');
      }
      if (user){
        await cmd('AUTH LOGIN', '334');
        await cmd(Buffer.from(user).toString('base64'), '334');
        await cmd(Buffer.from(pass || '').toString('base64'), '235');
      }
      await cmd(`MAIL FROM:<${fromAddr ? fromAddr.email : from}>`, '250');
      await cmd(`RCPT TO:<${to}>`, '250');
      await cmd('DATA', '354');
      const body = text.replace(/^\./gm, '..');
      await cmd(`From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\n` +
        `Content-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n.`, '250');
      clearTimeout(timer);
      try{ sock.write('QUIT\r\n'); sock.end(); }catch{}
      resolve();
    })().catch(fail);
  });
}

const escapeHtml = v => String(v).replace(/[&<>"']/g,
  c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function brevoSend({ to, subject, text, html }){
  const sender = parseEmailAddress(emailFrom());
  if (!process.env.BREVO_API_KEY || !sender) throw new Error('brevo_not_configured');
  let r;
  try{
    r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method:'POST',
      headers:{ 'api-key':process.env.BREVO_API_KEY,
        'Content-Type':'application/json', Accept:'application/json' },
      body:JSON.stringify({
        sender:{ email:sender.email, ...(sender.name ? { name:sender.name } : {}) },
        to:[{ email:to }], subject, textContent:text,
        ...(html ? { htmlContent:html } : {}) }),
      signal:AbortSignal.timeout(20000),
    });
  }catch(e){
    console.error('[email] Brevo send failed network_error');
    throw new Error('brevo_network_error');
  }
  if (!r.ok){
    let code='';
    try{ const d=await r.json(); code=String(d.code||'').replace(/[^\w.-]/g,'').slice(0,60); }catch{}
    // Log status/code only — never the API key or magic-link token.
    console.error('[email] Brevo send failed status='+r.status+(code?' code='+code:''));
    throw new Error('brevo_http_'+r.status+(code?':'+code:''));
  }
  return r.json().catch(() => ({}));
}
async function sendEmail({ to, subject, text, html }){
  // Brevo HTTPS first: Render free web services block outbound SMTP ports.
  if (brevoConfigured()) return brevoSend({ to, subject, text, html });
  if (smtpConfigured()) return smtpSend({ to, subject, text });
  throw new Error('email_not_configured');
}

// ---------------------------------------------------------------- OAuth provider calls
async function fetchJson(url, opts){
  const r = await fetch(url, opts);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('provider_http_' + r.status + ': ' + JSON.stringify(d).slice(0,200));
  return d;
}
async function googleExchange(code, redirectUri){
  const tok = await fetchJson('https://oauth2.googleapis.com/token', {
    method:'POST', headers:{ 'Content-Type':'application/x-www-form-urlencoded' },
    body:new URLSearchParams({ code, client_id:process.env.GOOGLE_CLIENT_ID,
      client_secret:process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri:redirectUri, grant_type:'authorization_code' }) });
  const info = await fetchJson('https://openidconnect.googleapis.com/v1/userinfo',
    { headers:{ Authorization:'Bearer ' + tok.access_token } });
  return { sub:String(info.sub), email:info.email || null, name:info.name || null };
}
const b64urlJson = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
function appleClientSecret(){
  const key = (process.env.APPLE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  const now = Math.floor(Date.now()/1000);
  const head = b64urlJson({ alg:'ES256', kid:process.env.APPLE_KEY_ID });
  const body = b64urlJson({ iss:process.env.APPLE_TEAM_ID, iat:now, exp:now + 180*24*3600,
    aud:'https://appleid.apple.com', sub:process.env.APPLE_CLIENT_ID });
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body),
    { key, dsaEncoding:'ieee-p1363' }).toString('base64url');
  return head + '.' + body + '.' + sig;
}
let appleJwksCache = null;
async function verifyAppleIdToken(idToken, nonce){
  const [h, p, s] = String(idToken).split('.');
  const header = JSON.parse(Buffer.from(h,'base64url').toString());
  const payload = JSON.parse(Buffer.from(p,'base64url').toString());
  if (!appleJwksCache || appleJwksCache.exp < Date.now()){
    appleJwksCache = { keys:(await fetchJson('https://appleid.apple.com/auth/keys')).keys,
      exp:Date.now() + 3600*1000 };
  }
  const jwk = appleJwksCache.keys.find(k => k.kid === header.kid);
  if (!jwk) throw new Error('apple_unknown_kid');
  const pub = crypto.createPublicKey({ key:jwk, format:'jwk' });
  const ok = crypto.verify('RSA-SHA256', Buffer.from(h + '.' + p), pub,
    Buffer.from(s,'base64url'));
  if (!ok) throw new Error('apple_bad_signature');
  if (payload.iss !== 'https://appleid.apple.com') throw new Error('apple_bad_iss');
  if (payload.aud !== process.env.APPLE_CLIENT_ID) throw new Error('apple_bad_aud');
  if (payload.exp * 1000 < Date.now()) throw new Error('apple_token_expired');
  if (nonce && payload.nonce && payload.nonce !== nonce) throw new Error('apple_bad_nonce');
  return payload;
}
async function appleExchange(code, redirectUri, nonce, userJson){
  const tok = await fetchJson('https://appleid.apple.com/auth/token', {
    method:'POST', headers:{ 'Content-Type':'application/x-www-form-urlencoded' },
    body:new URLSearchParams({ code, client_id:process.env.APPLE_CLIENT_ID,
      client_secret:appleClientSecret(), redirect_uri:redirectUri,
      grant_type:'authorization_code' }) });
  const payload = await verifyAppleIdToken(tok.id_token, nonce);
  let name = null;
  try{ const u = JSON.parse(userJson || '{}');
    if (u.name) name = [u.name.firstName, u.name.lastName].filter(Boolean).join(' ') || null;
  }catch{}
  return { sub:String(payload.sub), email:payload.email || null, name };
}
// ---------------------------------------------------------------- game engine
function genBoard(size, rng){
  const cells = new Map(); const key=(q,r)=>q+','+r;
  cells.set(key(0,0), { q:0, r:0 });
  const frontier = [[0,0]];
  while (cells.size < size){
    const [q,r] = frontier[Math.floor(rng()*frontier.length)];
    const opts = DIRS.map(([dq,dr])=>[q+dq,r+dr]).filter(([a,b])=>!cells.has(key(a,b)));
    if (!opts.length){ frontier.splice(frontier.indexOf(frontier.find(f=>f[0]===q&&f[1]===r)),1); continue; }
    const [nq,nr] = opts[Math.floor(rng()*opts.length)];
    cells.set(key(nq,nr), { q:nq, r:nr }); frontier.push([nq,nr]);
  }
  return [...cells.values()].map(c=>({ ...c, owner:null, value:null, locked:false, special:null, specialOwner:null }));
}
function buildDecks(size, specialMode, level, rng, unlockedSpecials){
  const perPlayer = size/2;
  const pool = SPECIAL_POOL.filter(s=>s.unlock<=level ||
    (unlockedSpecials||[]).includes(s.id)).map(s=>s.id);
  let specialCount = 0;
  if (specialMode==='all') specialCount = Math.min(pool.length, Math.max(0, perPlayer-4));
  else if (specialMode==='random'){
    const cap = size<=20?3:size<=36?6:8;
    specialCount = Math.floor(rng()*(Math.min(cap,pool.length)+1));
  }
  const specials = shuffle(pool, rng).slice(0, specialCount);
  const numCount = perPlayer - specialCount;
  // unique numbers 1..numCount (short 1-10, medium 1-18, long 1-25 with no specials);
  // special cards replace the highest numbers
  const values = [];
  for (let i=0;i<numCount;i++) values.push(i+1);
  const template = shuffle(
    [...values.map(v=>({type:'num',value:v})), ...specials.map(s=>({type:'special',special:s}))],
    rng);
  // identical draw order for both players (fair mode)
  const mk = color => template.map((c,i)=>({ id:color+'-'+i, ...c }));
  return { blue: mk('blue'), red: mk('red') };
}
function newGame({ sizeKey='short', specialMode='random', level=1, firstPlayer='blue', unlockedSpecials }){
  const size = BOARD_SIZES[sizeKey] || 20;
  const rng = mulberry(crypto.randomInt(2**31));
  const decks = buildDecks(size, specialMode, level, rng, unlockedSpecials);
  const game = {
    size, sizeKey, specialMode, level, firstPlayer, turn:firstPlayer,
    cells: genBoard(size, rng),
    hands: { blue:[], red:[] }, decks,
    status:'playing', winner:null, moveNo:0, lastMove:null, awarded:false,
  };
  for (const color of ['blue','red'])
    for (let i=0;i<4 && game.decks[color].length;i++) game.hands[color].push(game.decks[color].shift());
  return game;
}
const cellAt = (g,q,r)=>g.cells.find(c=>c.q===q&&c.r===r);
const neighbours = (g,c)=>DIRS.map(([dq,dr])=>cellAt(g,c.q+dq,c.r+dr)).filter(Boolean);
function scores(g){
  let blue=0, red=0;
  for (const c of g.cells){ if(c.owner==='blue')blue+=c.value||0; if(c.owner==='red')red+=c.value||0; }
  return { blue, red };
}
function flipWithNumber(g, placed, color){
  // settled rule: strictly greater flips only; equal does NOT flip
  for (const n of neighbours(g, placed)){
    if ((n.owner==='blue'||n.owner==='red') && n.owner!==color && !n.locked && placed.value > n.value)
      n.owner = color;
  }
}
function applySpecialEffect(g, color, cell, effect){
  // Shared by a normal special card and by Copy copying that effect at the
  // copy cell. 'copy' itself is never an effect here (no recursive copy).
  const opp = color==='blue'?'red':'blue';
  const adj = neighbours(g,cell);
  const numbered = adj.filter(n=>n.owner==='blue'||n.owner==='red');
  switch(effect){
    case 'lock': numbered.forEach(n=>n.locked=true); break;
    case 'bomb': numbered.filter(n=>!n.locked).forEach(n=>{n.owner='neutral';}); break;
    case 'reverse': numbered.filter(n=>!n.locked).forEach(n=>{n.owner=n.owner==='blue'?'red':'blue';}); break;
    case 'seal': adj.filter(n=>n.owner===null).forEach(n=>{n.owner='sealed';}); break;
    case 'boost': numbered.filter(n=>n.owner===color).forEach(n=>{n.value+=2;}); break;
    case 'weaken': numbered.filter(n=>n.owner===opp).forEach(n=>{n.value=Math.max(1,n.value-2);}); break;
    case 'repair': adj.filter(n=>n.owner==='neutral').forEach(n=>{n.owner=color;}); break;
    case 'wild': numbered.filter(n=>n.owner===opp&&!n.locked).forEach(n=>{n.owner=color;}); break;
    case 'extra': return true;
    case 'swap': {
      const own=g.cells.filter(c=>c.owner===color), foe=g.cells.filter(c=>c.owner===opp);
      if (own.length&&foe.length){
        const a=own.reduce((m,c)=>c.value<m.value?c:m), b=foe.reduce((m,c)=>c.value>m.value?c:m);
        a.owner=opp; b.owner=color;
      } break; }
  }
  return false;
}
function copyEffectOptions(g, cell){
  // Distinct neighbouring special effects Copy may trigger. A neighbouring
  // Copy cell is excluded, so copy can never recursively copy copy.
  return [...new Set(neighbours(g,cell)
    .filter(n=>n.owner==='special' && n.special && n.special!=='copy')
    .map(n=>n.special))];
}
function applyMove(g, color, card, q, r, copyChoice){
  const cell = cellAt(g,q,r);
  if (!cell) return 'cell_not_found';
  if (cell.owner!==null) return 'cell_occupied';
  let extraTurn = false;
  if (card.type==='num'){
    cell.owner=color; cell.value=card.value; cell.special=null; cell.specialOwner=color;
    flipWithNumber(g, cell, color);
  } else if (card.special==='copy'){
    const own = neighbours(g,cell).filter(n=>n.owner===color);
    if (own.length){
      // Adjacent own scored tile: copy the largest number, score + flip.
      cell.owner=color; cell.value=Math.max(...own.map(n=>n.value||0));
      cell.special='copy'; cell.specialOwner=color;
      flipWithNumber(g, cell, color);
    } else {
      // No own number: player chooses one neighbouring special effect to
      // trigger at the copy cell (non-scoring). Neither -> wasted card:
      // still playable, occupies the cell, scores nothing, no effect.
      const options = copyEffectOptions(g,cell);
      if (options.length){
        if (!copyChoice) return 'copy_choice_required';
        if (!options.includes(copyChoice)) return 'copy_choice_invalid';
      }
      cell.owner='special'; cell.special='copy';
      cell.copiedSpecial=options.length?copyChoice:null;
      cell.specialOwner=color; cell.value=null;
      if (options.length) extraTurn = applySpecialEffect(g,color,cell,copyChoice);
    }
  } else {
    cell.owner='special'; cell.special=card.special; cell.specialOwner=color; cell.value=null;
    extraTurn = applySpecialEffect(g,color,cell,card.special);
  }
  const opp = color==='blue'?'red':'blue';
  g.moveNo++; g.lastMove={ color, q, r, card:card.special||card.value };
  if (g.decks[color].length) g.hands[color].push(g.decks[color].shift());
  const playable = g.cells.some(c=>c.owner===null);
  const cardsLeft = ['blue','red'].some(c=>g.hands[c].length||g.decks[c].length);
  if (!playable || !cardsLeft){
    g.status='finished';
    const s=scores(g); g.winner = s.blue===s.red?'draw':(s.blue>s.red?'blue':'red');
  } else {
    g.turn = extraTurn ? color : opp;
    // if next player has no cards, pass back
    if (!g.hands[g.turn].length && g.hands[color].length) g.turn=color;
  }
  return null;
}
function aiMove(g){
  const color='red'; let best=null;
  for (const card of g.hands[color]){
    for (const cell of g.cells.filter(c=>c.owner===null)){
      // Copy with no adjacent own number: AI tries every neighbouring
      // special effect and keeps the best-scoring choice.
      let choices=[null];
      if (card.special==='copy' &&
          !neighbours(g,cell).some(n=>n.owner===color))
        choices=copyEffectOptions(g,cell);
      for (const copyChoice of choices){
        const clone = JSON.parse(JSON.stringify(g));
        const cCard = clone.hands[color].find(c=>c.id===card.id);
        clone.hands[color]=clone.hands[color].filter(c=>c.id!==card.id);
        if (applyMove(clone,color,cCard,cell.q,cell.r,copyChoice)) continue;
        const s=scores(clone), diff=s.red-s.blue + Math.random()*0.5;
        if (!best||diff>best.diff) best={diff,cardId:card.id,q:cell.q,r:cell.r,copyChoice};
      }
    }
  }
  return best;
}
function runAiTurns(g){
  // Loop so Combo (or Copy copying Combo) does not strand the game on red.
  let guard=0;
  while (g.status==='playing' && g.turn==='red' && guard++<20){
    const mv=aiMove(g); if (!mv) break;
    const ai=g.hands.red.find(c=>c.id===mv.cardId); if (!ai) break;
    g.hands.red=g.hands.red.filter(c=>c.id!==mv.cardId);
    if (applyMove(g,'red',ai,mv.q,mv.r,mv.copyChoice)) break;
  }
}

// ---------------------------------------------------------------- friends / presence
const presence = new Map();      // accountId -> lastSeen ms (in-memory only)
const joinOutcomes = new Map();  // accountId -> {status,code,color,token,hostName,at}
const ONLINE_MS = 30000;
function touchPresence(acct){ if(acct) presence.set(acct.id, Date.now()); }
function isOnline(id){ const t=presence.get(id); return !!t && Date.now()-t < ONLINE_MS; }
function waitingRoomOf(accountId){
  // Most recent room wins if a player somehow has several open.
  for (const room of [...store.rooms.values()].reverse())
    if (room.mode==='room' && room.status==='waiting' && !room.players.red &&
        room.players.blue && room.players.blue.accountId===accountId)
      return room.code;
  return null;
}
// A room a friend is actively playing in (both seats taken, game running):
// friends of either player may spectate it view-only.
function activeRoomOf(accountId){
  for (const room of [...store.rooms.values()].reverse())
    if (room.mode==='room' && room.status==='playing' &&
        room.game && room.game.status==='playing' &&
        room.players.blue && room.players.red &&
        (room.players.blue.accountId===accountId ||
         room.players.red.accountId===accountId))
      return room.code;
  return null;
}
function friendSummary(a){
  const waitingRoom=waitingRoomOf(a.id);
  const spectateRoom=waitingRoom?null:activeRoomOf(a.id);
  const online=isOnline(a.id);
  return { id:a.id, name:a.name, level:levelFromXp(a.xp), online,
    waitingRoom, spectateRoom,
    status:waitingRoom?'waiting':spectateRoom?'in_game':online?'online':'offline' };
}
function friendsPayload(me){
  touchPresence(me);
  const out = joinOutcomes.get(me.id);
  if (out && Date.now()-out.at > 5*60*1000) joinOutcomes.delete(me.id);
  const friendList=(me.friends||[]).map(id=>store.getAccount(id))
    .filter(a=>a && !isGuestOnly(a)).map(friendSummary);
  return {
    friends:friendList,
    onlineCount:friendList.filter(f=>f.online).length,
    requestsIn:(me.friendReqIn||[]).map(id=>store.getAccount(id))
      .filter(a=>a && !isGuestOnly(a))
      .map(a=>({ id:a.id, name:a.name, level:levelFromXp(a.xp) })),
    joinStatus: joinOutcomes.get(me.id) || null,
  };
}
function requireFormal(res, me){
  if (!me){ send(res,401,{error:'login_required'}); return false; }
  if (isGuestOnly(me)){ send(res,403,{error:'guest_must_bind',
    message:'好友功能要登入正式帳戶先用到。'}); return false; }
  return true;
}

// ---------------------------------------------------------------- pair chat history (7 days)
function chatPairKey(a,b){ return [a,b].sort().join(':'); }
const CHAT_PERMANENT_COST = 100;
// Each side pays separately: permanentBy lists who paid; permanentFrom[id]
// is the earliest message time that payer's purchase covers (purchase time
// minus the free 7-day window), so later messages are kept for them forever
// while a non-payer only ever sees the last 7 days.
function chatPayers(rec){
  if (!rec) return [];
  if (Array.isArray(rec.permanentBy)) return rec.permanentBy;
  return rec.permanentBy ? [rec.permanentBy] : []; // legacy single payer
}
function normalizeChatRecord(r){
  const payers=chatPayers(r);
  const from={...(r.permanentFrom||{})};
  for (const id of payers)
    if (from[id]===undefined)
      from[id]=r.permanentAt ? r.permanentAt-CHAT_RETENTION_MS : 0;
  return { messages:Array.isArray(r.messages)?r.messages:[],
    permanent:payers.length>0, permanentBy:payers, permanentFrom:from,
    permanentAt:r.permanentAt||null };
}
function pruneChatHistory(map){
  const m = map || store.chatHistory, cutoff = Date.now()-CHAT_RETENTION_MS;
  let changed=false;
  for (const [key,rec] of m){
    if (chatPayers(rec).length) continue; // kept in storage for the payer(s)
    const msgs=(rec && Array.isArray(rec.messages))?rec.messages:[];
    const kept=msgs.filter(x=>x && x.at>cutoff);
    if (kept.length!==msgs.length) changed=true;
    if (kept.length) m.set(key,{...rec,messages:kept});
    else if (m.has(key)){ m.delete(key); changed=true; }
  }
  return changed;
}
function chatRecord(key){
  let rec=store.chatHistory.get(key);
  if (!rec){ rec={messages:[],permanent:false,permanentBy:[],permanentFrom:{},permanentAt:null};
    store.chatHistory.set(key,rec); }
  const norm=normalizeChatRecord(rec);
  rec.permanent=norm.permanent; rec.permanentBy=norm.permanentBy;
  rec.permanentFrom=norm.permanentFrom; rec.messages=norm.messages;
  return rec;
}
// Both players must hold formal (non-guest) accounts for chat to persist.
function formalPair(room){
  if (!room || room.mode!=='room' || !room.players.blue || !room.players.red) return null;
  const a=store.getAccount(room.players.blue.accountId);
  const b=store.getAccount(room.players.red.accountId);
  if (!a || !b || a.id===b.id || isGuestOnly(a) || isGuestOnly(b)) return null;
  return { blue:a, red:b, key:chatPairKey(a.id,b.id) };
}
function recordChatMessage(room,color,text){
  const msg={ id:uid(), accountId:room.players[color].accountId||null,
    name:playerDisplayName(room.players[color]), color, text, at:Date.now() };
  room.messages=(room.messages||[]).concat(msg).slice(-100);
  const pair=formalPair(room);
  if (pair){
    pruneChatHistory();
    const rec=chatRecord(pair.key);
    rec.messages=rec.messages.concat(msg).slice(chatPayers(rec).length?-1000:-200);
    store.save();
  }
  return msg;
}
function roomMessages(room, viewerColor){
  // Spectators (viewerColor null) never receive player chat: spectating is
  // the match only (board/scores/turn), with all messages redacted here.
  if (!viewerColor) return [];
  const pair=formalPair(room);
  if (!pair) return (room.messages||[]).slice(-50);
  if (pruneChatHistory()) store.save();
  const viewerId=room.players[viewerColor]&&room.players[viewerColor].accountId;
  const rec=store.chatHistory.get(pair.key);
  const viewerPaid=!!(viewerId&&chatPayers(rec).includes(viewerId));
  // Payer: everything from (purchase time - 7 days) onward, forever.
  // Non-payer: previous history only within the free 7-day window.
  const historyFrom=viewerPaid
    ? ((rec.permanentFrom&&rec.permanentFrom[viewerId])||0)
    : Date.now()-CHAT_RETENTION_MS;
  const history=((rec&&rec.messages)||[]).filter(m=>m.at>=historyFrom);
  const seen=new Set(), out=[];
  for (const m of [...history, ...(room.messages||[])]){
    const k=m.id || (m.at+':'+(m.accountId||m.name)+':'+m.text);
    if (seen.has(k)) continue; seen.add(k);
    // Colour follows the current match, so history stays readable if sides swap.
    const color=m.accountId===pair.blue.id?'blue':m.accountId===pair.red.id?'red':m.color;
    out.push({ id:m.id||null, accountId:m.accountId||null, name:m.name, color, text:m.text, at:m.at });
  }
  return out.sort((x,y)=>x.at-y.at).slice(-100);
}

// ---------------------------------------------------------------- rooms / redaction
function publicState(room, viewerColor){
  const g=room.game, reveal = room.reveal.status==='accepted' || room.mode==='local';
  const spectator = !viewerColor;
  // Spectators never see hand contents (counts only via hands/deckCounts),
  // even if the players revealed hands to each other.
  const handFor = color => (!spectator && (reveal || color===viewerColor))
    ? g.hands[color]
    : g.hands[color].map(()=>({ hidden:true }));
  return {
    code:room.code, mode:room.mode, status:room.status,
    players:{ blue:room.players.blue?{name:playerDisplayName(room.players.blue)}:null,
              red:room.players.red?{name:playerDisplayName(room.players.red)}:null },
    you:viewerColor, spectator,
    spectators:(room.spectators||[]).map(sp=>({name:sp.name})),
    firstPlayer:g.firstPlayer, turn:g.turn, moveNo:g.moveNo,
    size:g.size, sizeKey:g.sizeKey, specialMode:g.specialMode, level:g.level,
    cells:g.cells, scores:scores(g), winner:g.winner, gameStatus:g.status,
    hands:{ blue:handFor('blue'), red:handFor('red') },
    deckCounts:{ blue:g.decks.blue.length, red:g.decks.red.length },
    lastMove:g.lastMove,
    reveal:{ status:room.reveal.status, requestedBy:room.reveal.requestedBy, cost:REVEAL_COST },
    messages:roomMessages(room,viewerColor),
    chatPermanent:(()=>{ if(spectator) return false;
      const pair=formalPair(room);
      const rec=pair&&store.chatHistory.get(pair.key);
      const viewerId=room.players[viewerColor]&&room.players[viewerColor].accountId;
      return !!(viewerId&&chatPayers(rec).includes(viewerId)); })(),
    chatPermanentCost:CHAT_PERMANENT_COST,
    joinRequests: viewerColor==='blue' && room.mode==='room'
      ? (room.joinRequests||[]).map(r=>({accountId:r.accountId,name:r.name,at:r.at}))
      : [],
    opponent: (()=>{ if(spectator) return null;
      const oppColor=viewerColor==='blue'?'red':'blue';
      const opp=room.players[oppColor];
      if(!opp||!opp.accountId) return null;
      const acct=store.getAccount(opp.accountId);
      return { accountId:opp.accountId, name:playerDisplayName(opp),
        loggedIn:!!(acct && !isGuestOnly(acct)) }; })(),
  };
}
function awardIfFinished(room){
  const g=room.game;
  if (g.status!=='finished'||g.awarded) return;
  g.awarded=true;
  const s=scores(g);
  for (const color of ['blue','red']){
    const p=room.players[color]; if(!p||!p.accountId) continue;
    const acct=store.getAccount(p.accountId); if(!acct) continue;
    const oppColor = color==='blue'?'red':'blue';
    const won=g.winner===color, draw=g.winner==='draw';
    const xpEarned = won?XP_WIN:draw?XP_DRAW:XP_LOSS;
    const tokensEarned = won?WIN_TOKENS:0;
    if (won){ acct.wins++; addTokens(acct, WIN_TOKENS, 'win'); }
    else if (draw) acct.draws++; else acct.losses++;
    acct.xp += xpEarned;
    acct.history.unshift({
      at:new Date().toISOString(), mode:room.mode, sizeKey:g.sizeKey, boardSize:g.size,
      opponentType: room.mode==='ai' ? 'ai' : room.mode==='local' ? 'local' : 'player',
      opponentName: room.players[oppColor] ? playerDisplayName(room.players[oppColor]) : '對手',
      color, result: won?'win':draw?'draw':'loss',
      scoreFor:s[color], scoreAgainst:s[oppColor],
      xpEarned, tokensEarned, levelAfter:levelFromXp(acct.xp) });
    acct.history = acct.history.slice(0,200);
  }
  store.save();
}

// ---------------------------------------------------------------- http helpers
function send(res, status, body, type='application/json'){
  const data = type==='application/json' ? JSON.stringify(body) : body;
  if (!res.headersSent) res.writeHead(status,
    { 'Content-Type':type+'; charset=utf-8', 'Cache-Control':'no-store' });
  res.end(data);
}
function redirect(res, location){
  res.writeHead(302, { Location:location, 'Cache-Control':'no-store' });
  res.end();
}
function readRaw(req){ return new Promise(resolve=>{
  let d=''; req.on('data',c=>{d+=c; if(d.length>1e6)req.destroy();});
  req.on('end',()=>resolve(d));
});}
async function readBody(req){
  const raw = await readRaw(req);
  if ((req.headers['content-type']||'').includes('application/x-www-form-urlencoded'))
    return Object.fromEntries(new URLSearchParams(raw));
  try{ return JSON.parse(raw||'{}'); }catch{ return {}; }
}
const MIME={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.ico':'image/x-icon'};
const magicRate = new Map(); // email/ip -> [timestamps]
function magicRateOk(key){
  const now=Date.now(), arr=(magicRate.get(key)||[]).filter(t=>now-t<15*60*1000);
  if (arr.length>=5) return false;
  arr.push(now); magicRate.set(key,arr); return true;
}
function sameOriginOk(req){
  const origin = req.headers.origin;
  if (!origin) return true;
  try{ return new URL(origin).host === req.headers.host; }catch{ return false; }
}
function finishProviderLogin(req, res, provider, identity, currentAccount){
  const r = resolveProviderLogin({ provider, ...identity, currentAccount });
  if (r.error) return redirect(res, '/?auth_error=' + r.error);
  if (r.conflict)
    return redirect(res, '/?auth_error=provider_conflict&merge=' + r.mergeId);
  createSession(res, req, r.account);
  return redirect(res, '/?auth=' + provider + '_ok' +
    (r.bindingReward ? '&binding_reward=' + r.bindingReward : ''));
}

const server = http.createServer(async (req,res)=>{
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try{
    await store.ready;
    const me = sessionAccount(req);
    if (p==='/api/health') return send(res,200,{ ok:true, service:'hex-number-battle',
      rooms:store.rooms.size, persistence:store.mode, auth:providerConfig() });
    if (p==='/api/config') return send(res,200,{
      chargingEnabled:stripeConfig().configured, stripe:stripeConfig(),
      energyCap:ENERGY_CAP, energyRegenMinutes:12, winTokens:WIN_TOKENS,
      bindingRewardTokens:BINDING_REWARD_TOKENS,
      revealCost:REVEAL_COST, tokenPacks:TOKEN_PACKS.map(t=>({id:t.id,tokens:t.tokens})),
      specialPool:SPECIAL_POOL, boardSizes:BOARD_SIZES,
      auth:providerConfig(), providers:providerConfig(), persistence:store.mode });

    // ---- Apple domain verification file (Services ID setup) ----
    if (p==='/.well-known/apple-developer-domain-association.txt'){
      if (!process.env.APPLE_DOMAIN_ASSOCIATION)
        return send(res,404,{error:'not_configured'});
      return send(res,200,process.env.APPLE_DOMAIN_ASSOCIATION,'text/plain');
    }

    // ---- auth API ----
    if (p==='/api/auth/config'){ touchSession(req,res,me);
      return send(res,200,{ providers:providerConfig(),
        user: me ? publicAccount(me,true) : null, persistence:store.mode }); }
    if (p==='/api/auth/me'){ touchSession(req,res,me);
      return send(res,200,{ user: me ? publicAccount(me,true) : null,
        providers:providerConfig() }); }


    // ---- legal draft pages ----
    if (['/terms','/privacy','/refund'].includes(p) && req.method==='GET'){
      const f={ '/terms':'terms.html','/privacy':'privacy.html','/refund':'refund.html' }[p];
      return send(res,200,fs.readFileSync(path.join(PUBLIC_DIR,f)),'text/html');
    }
    // ---- shop (Stripe Checkout; credit only via webhook) ----
    if (p==='/api/shop' && req.method==='GET'){
      ensureCatalog();
      const cfg=stripeConfig();
      return send(res,200,{ configured:cfg.configured, testMode:cfg.testMode,
        publishableKey:cfg.publishableKey,
        products:[...store.shopProducts.values()].filter(x=>x.active!==false)
          .sort((a,b)=>(a.sort||0)-(b.sort||0)).map(publicProduct),
        user:me?publicAccount(me,true):null });
    }
    if (p==='/api/shop/orders' && req.method==='GET'){
      if (!me) return send(res,401,{error:'login_required'});
      return send(res,200,{orders:store.orders.filter(o=>o.playerId===me.id)
        .slice(0,20).map(publicOrder)});
    }
    if (p==='/api/shop/checkout' && req.method==='POST'){
      if (!sameOriginOk(req)) return send(res,403,{error:'bad_origin'});
      if (!me) return send(res,401,{error:'login_required',
        message:'請先登入或者訪客試玩，之後綁定正式帳戶先買到。'});
      if (isGuestOnly(me)) return send(res,403,{error:'guest_must_bind',
        message:'買之前請先綁定 Google／Apple／電郵正式帳戶，你訪客嘅等級、經驗同紀錄會保留，買到嘅嘢先唔會唔見。'});
      ensureCatalog();
      const b=await readBody(req);
      const product=store.shopProducts.get(String(b.productId||''));
      if (!product||product.active===false)
        return send(res,404,{error:'product_not_found',message:'呢件產品而家買唔到。'});
      const currency=['hkd','twd'].includes(b.currency)?b.currency:'hkd';
      const listAmount=(product.prices||{})[currency];
      if (!listAmount) return send(res,400,{error:'currency_not_available',
        message:'呢件產品未設定呢種貨幣價錢，請揀另一種貨幣。'});
      let couponInfo=null;
      if (b.couponCode){
        couponInfo=findCoupon(me,b.couponCode);
        if (couponInfo.error) return send(res,400,{error:couponInfo.error,message:couponInfo.message});
      }
      const amount=discountedAmount(listAmount,couponInfo&&couponInfo.coupon);
      if (!stripeConfig().checkoutConfigured)
        return send(res,501,{error:'shop_not_configured',
          message:'商店即將推出，而家仲未開放付款。'});
      if (amount>0 && amount<400 && currency==='hkd')
        return send(res,400,{error:'amount_too_small',message:'折扣後金額太細，呢張券用唔到喺呢件產品。'});
      const order={ id:uid(), playerId:me.id, productId:product.id,
        productName:product.name, status:'pending', currency,
        listAmount, amountTotal:amount,
        couponCode:couponInfo?couponInfo.coupon.code:null,
        grants:{tokens:product.tokens||0,energy:product.energy||0,
          revealCredits:product.revealCredits||0,passDays:product.passDays||0},
        stripeSessionId:null, stripePaymentIntentId:null,
        testMode:stripeConfig().testMode,
        createdAt:Date.now(), updatedAt:Date.now(), paidAt:null, refundedAt:null };
      store.orders.unshift(order); store.save();
      try{
        const session=await stripeApi('/v1/checkout/sessions',{
          mode:'payment',
          success_url:baseUrl(req)+'/?shop=success&order='+order.id,
          cancel_url:baseUrl(req)+'/?shop=cancelled&order='+order.id,
          client_reference_id:me.id,
          customer_email:me.email||undefined,
          metadata:{order_id:order.id,player_id:me.id,product_id:product.id,
            coupon_code:order.couponCode||''},
          line_items:[{quantity:1,price_data:{currency,unit_amount:amount,
            product_data:{name:product.name,
              description:product.description||undefined}}}],
        });
        order.stripeSessionId=session.id; order.updatedAt=Date.now(); store.save();
        return send(res,200,{ok:true,url:session.url,orderId:order.id,
          testMode:order.testMode});
      }catch(e){
        order.status='checkout_failed'; order.updatedAt=Date.now(); store.save();
        console.error('stripe checkout failed:',e.message);
        return send(res,502,{error:'checkout_failed',
          message:'付款頁開唔到，請稍後再試。未扣款。'});
      }
    }
    if (p==='/api/stripe/webhook' && req.method==='POST'){
      const raw=await readRaw(req);
      if (!process.env.STRIPE_WEBHOOK_SECRET)
        return send(res,501,{error:'webhook_not_configured'});
      if (!verifyStripeSignature(raw,req.headers['stripe-signature'],
          process.env.STRIPE_WEBHOOK_SECRET))
        return send(res,400,{error:'bad_signature'});
      let event; try{ event=JSON.parse(raw); }catch{ return send(res,400,{error:'bad_json'}); }
      const obj=(event.data&&event.data.object)||{};
      if (event.type==='checkout.session.completed' &&
          (obj.payment_status==='paid'||obj.payment_status==='no_payment_required')){
        const r=processPaidSession(obj);
        return send(res,200,{received:true,orderId:r.order.id,
          status:r.order.status,idempotent:r.idempotent});
      }
      if (event.type==='checkout.session.expired'){
        const order=store.orders.find(o=>o.stripeSessionId===obj.id);
        if (order&&order.status==='pending'){ order.status='cancelled';
          order.updatedAt=Date.now(); store.save(); }
        return send(res,200,{received:true});
      }
      return send(res,200,{received:true,ignored:event.type});
    }

    // ---- admin / staff / customer-service backend ----
    if (p==='/admin' && req.method==='GET'){
      return send(res,200,fs.readFileSync(path.join(PUBLIC_DIR,'admin.html')),'text/html');
    }
    // ---- player offers (lobby/profile) ----
    if (p==='/api/offers' && req.method==='GET'){
      if (!me) return send(res,401,{error:'login_required'});
      const offers=[...store.offers.values()]
        .filter(o=>o.status==='active')
        .filter(o=>!offerEligibility(o,me,'__probe__') ||
          ['bad_promo_code'].includes(offerEligibility(o,me,'__probe__')) ||
          store.offerClaims.some(c=>c.offerId===o.id&&c.playerId===me.id&&c.status==='claimed'))
        .map(o=>publicOffer(o,me));
      const coupons=store.offerClaims
        .filter(c=>c.playerId===me.id && c.coupon)
        .map(c=>({offerId:c.offerId,...c.coupon}));
      return send(res,200,{offers,coupons,
        revealCredits:me.revealCredits||0,unlockedSpecials:me.unlockedSpecials||[]});
    }
    const om=p.match(/^\/api\/offers\/([A-Za-z0-9_-]+)\/claim$/);
    if (om && req.method==='POST'){
      if (!sameOriginOk(req)) return send(res,403,{error:'bad_origin'});
      if (!me) return send(res,401,{error:'login_required'});
      const o=store.offers.get(om[1]);
      if (!o) return send(res,404,{error:'offer_not_found'});
      const b=await readBody(req);
      const r=claimOffer(o,me,b.code);
      if (r.error) return send(res,400,{error:r.error,
        message:{offer_expired:'優惠已經過期。',already_claimed:'呢個優惠你已經領取咗。',
          bad_promo_code:'優惠碼唔啱。',offer_not_for_you:'呢個優惠唔係俾你嘅。',
          offer_new_players_only:'呢個優惠只限新玩家。',
          offer_fully_redeemed:'優惠名額已經滿咗。',
          offer_not_started:'優惠未開始。',offer_not_active:'優惠未開放或者已停用。'}[r.error]||r.error});
      return send(res,200,{ok:true,offer:r.offer,user:publicAccount(me,true)});
    }
    if (p.startsWith('/api/admin/')){
      const cfg = adminConfig(); // also bootstraps first owner from env
      const admin = adminSession(req);
      const canUseAllowlist = !!(me && me.email &&
        adminEmails().includes(String(me.email).toLowerCase()));
      if (p==='/api/admin/status'){
        return send(res,200,{ ...cfg, authenticated:!!admin,
          admin: admin ? admin.admin : null,
          staff: admin ? publicStaff(admin.staff) : null,
          role: admin ? admin.role : null,
          csrfToken: admin ? adminCsrfToken(admin) : null,
          canUseAllowlist,
          message: cfg.enabled ? null
            : '後台未啟用：要先喺 Render Environment 設定 ADMIN_USERNAME 同 ADMIN_PASSWORD，建立第一個 owner 帳戶。' });
      }
      if (!cfg.enabled)
        return send(res,503,{ error:'admin_disabled',
          message:'後台未啟用：要先喺 Render Environment 設定 ADMIN_USERNAME 同 ADMIN_PASSWORD。' });
      if (p==='/api/admin/login' && req.method==='POST'){
        if (!sameOriginOk(req)) return send(res,403,{error:'bad_origin'});
        const b=await readBody(req);
        if (b.via==='allowlist'){
          if (!canUseAllowlist)
            return send(res,403,{ error:'not_allowlisted',
              message:'你而家登入嘅電郵唔喺 ADMIN_EMAILS 白名單入面。' });
          const email=String(me.email).toLowerCase();
          let staff=[...store.staffAccounts.values()].find(s=>s.email===email);
          if (!staff) staff=createStaffAccount({username:email,email,
            password:null,role:'owner',createdBy:'allowlist'});
          if (staff.status!=='active')
            return send(res,403,{error:'staff_disabled',message:'呢個員工帳戶已停用。'});
          createAdminSession(res, req, staff);
          return send(res,200,{ ok:true, staff:publicStaff(staff) });
        }
        if (!adminLoginRateOk(req))
          return send(res,429,{ error:'too_many_attempts',
            message:'登入失敗太多次，請等 15 分鐘再試。' });
        const username=String(b.username||process.env.ADMIN_USERNAME||'admin')
          .trim().toLowerCase();
        const staff=findStaffByUsername(username);
        if (!staff || !verifyPassword(b.password, staff.passwordHash)){
          adminLoginFailed(req);
          return send(res,401,{ error:'bad_staff_login',
            message:'員工用戶名或者密碼唔啱。' });
        }
        if (staff.status!=='active')
          return send(res,403,{error:'staff_disabled',message:'呢個員工帳戶已停用，請聯絡 owner。'});
        adminLoginRate.delete(adminRateKey(req));
        createAdminSession(res, req, staff);
        return send(res,200,{ ok:true, staff:publicStaff(staff) });
      }
      if (!admin) return send(res,401,{ error:'admin_login_required',
        message:'請先登入員工後台。' });
      const csrfGuard=()=>sameOriginOk(req) && adminCsrfOk(req,admin);
      if (p==='/api/admin/logout' && req.method==='POST'){
        if (!csrfGuard()) return send(res,403,{error:'bad_csrf'});
        store.adminSessions.delete(hashToken(admin.token)); store.save();
        res.setHeader('Set-Cookie',
          `${ADMIN_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
        return send(res,200,{ ok:true });
      }
      if (p==='/api/admin/change-password' && req.method==='POST'){
        if (!csrfGuard()) return send(res,403,{error:'bad_csrf'});
        const b=await readBody(req);
        if (admin.staff.passwordHash &&
            !verifyPassword(b.currentPassword,admin.staff.passwordHash))
          return send(res,401,{error:'bad_current_password',message:'而家嘅密碼唔啱。'});
        if (!b.newPassword || String(b.newPassword).length<10)
          return send(res,400,{error:'weak_password',message:'新密碼至少 10 個字。'});
        admin.staff.passwordHash=hashPassword(b.newPassword);
        admin.staff.mustChangePassword=false;
        recordAudit({type:'staff_password_change',admin:admin.admin,
          staffId:admin.staff.id,reason:'員工自己改密碼',changes:[]});
        store.save();
        return send(res,200,{ok:true,staff:publicStaff(admin.staff)});
      }
      // ---- staff management (owner/admin only) ----
      if (p==='/api/admin/staff' && req.method==='GET'){
        if (!canManageStaff(admin)) return send(res,403,{error:'forbidden',
          message:'客戶服務帳戶唔可以管理員工。'});
        return send(res,200,{staff:[...store.staffAccounts.values()]
          .sort((a,b)=>a.createdAt-b.createdAt).map(publicStaff)});
      }
      if (p==='/api/admin/staff' && req.method==='POST'){
        if (!canManageStaff(admin)) return send(res,403,{error:'forbidden',
          message:'客戶服務帳戶唔可以新增員工。'});
        if (!csrfGuard()) return send(res,403,{error:'bad_csrf'});
        const b=await readBody(req);
        const username=String(b.username||'').trim().toLowerCase();
        const role=b.role||'customer_service';
        if (!/^[a-z0-9_@.\-]{3,64}$/.test(username))
          return send(res,400,{error:'bad_username',message:'用戶名要 3–64 個英文字母／數字。'});
        if (!STAFF_ROLES.includes(role))
          return send(res,400,{error:'bad_role'});
        if (role==='owner' && admin.role!=='owner')
          return send(res,403,{error:'forbidden',message:'只有 owner 可以新增 owner。'});
        if (findStaffByUsername(username))
          return send(res,409,{error:'username_taken',message:'呢個用戶名已經有人用。'});
        if (!b.temporaryPassword || String(b.temporaryPassword).length<10)
          return send(res,400,{error:'weak_password',message:'臨時密碼至少 10 個字。'});
        const staff=createStaffAccount({username,email:b.email||null,
          password:b.temporaryPassword,role,createdBy:admin.admin,
          mustChangePassword:true});
        recordAudit({type:'staff_create',admin:admin.admin,staffId:staff.id,
          reason:String(b.reason||'新增員工帳戶').slice(0,500),
          changes:[{field:'role',old:null,new:role},
                   {field:'username',old:null,new:username}]});
        return send(res,201,{ok:true,staff:publicStaff(staff)});
      }
      const sm=p.match(/^\/api\/admin\/staff\/([A-Za-z0-9_-]+)(\/reset-password)?$/);
      if (sm && (req.method==='PATCH' || req.method==='POST')){
        if (!canManageStaff(admin)) return send(res,403,{error:'forbidden',
          message:'客戶服務帳戶唔可以管理員工。'});
        if (!csrfGuard()) return send(res,403,{error:'bad_csrf'});
        const target=store.staffAccounts.get(sm[1]);
        if (!target) return send(res,404,{error:'staff_not_found'});
        if (!canManageTargetStaff(admin,target))
          return send(res,403,{error:'forbidden',message:'只有 owner 可以管理 owner 帳戶。'});
        const b=await readBody(req);
        if (sm[2]==='/reset-password'){
          if (!b.temporaryPassword || String(b.temporaryPassword).length<10)
            return send(res,400,{error:'weak_password',message:'臨時密碼至少 10 個字。'});
          target.passwordHash=hashPassword(b.temporaryPassword);
          target.mustChangePassword=true;
          for (const [k,s] of store.adminSessions)
            if (s.staffId===target.id) store.adminSessions.delete(k);
          recordAudit({type:'staff_password_reset',admin:admin.admin,
            staffId:target.id,reason:String(b.reason||'重設員工密碼').slice(0,500),
            changes:[{field:'password',old:'***',new:'***'}]});
          store.save();
          return send(res,200,{ok:true,staff:publicStaff(target)});
        }
        const changes=[];
        if (b.role!==undefined){
          if (!STAFF_ROLES.includes(b.role)) return send(res,400,{error:'bad_role'});
          if (b.role==='owner' && admin.role!=='owner')
            return send(res,403,{error:'forbidden',message:'只有 owner 可以升人做 owner。'});
          if (target.role!==b.role) changes.push({field:'role',old:target.role,new:b.role});
        }
        if (b.status!==undefined){
          if (!['active','disabled'].includes(b.status))
            return send(res,400,{error:'bad_status'});
          if (target.status!==b.status)
            changes.push({field:'status',old:target.status,new:b.status});
        }
        if (b.email!==undefined){
          const email=b.email?String(b.email).trim().toLowerCase():null;
          if (target.email!==email) changes.push({field:'email',old:target.email,new:email});
          target.email=email;
        }
        const losingOwner=(target.role==='owner' &&
          ((b.role && b.role!=='owner') || b.status==='disabled'));
        if (losingOwner){
          const activeOwners=[...store.staffAccounts.values()]
            .filter(s=>s.role==='owner'&&s.status==='active').length;
          if (activeOwners<=1)
            return send(res,400,{error:'last_owner',
              message:'唔可以停用或者降級最後一個 owner。'});
        }
        if (target.id===admin.staff.id && b.status==='disabled')
          return send(res,400,{error:'cannot_disable_self',message:'唔可以停用自己。'});
        if (!changes.length) return send(res,400,{error:'no_changes'});
        if (b.role!==undefined) target.role=b.role;
        if (b.status!==undefined) target.status=b.status;
        if (target.status!=='active')
          for (const [k,s] of store.adminSessions)
            if (s.staffId===target.id) store.adminSessions.delete(k);
        recordAudit({type:'staff_update',admin:admin.admin,staffId:target.id,
          reason:String(b.reason||'更改員工帳戶').slice(0,500),changes});
        store.save();
        return send(res,200,{ok:true,staff:publicStaff(target)});
      }

      // ---- shop catalog (owner/admin edit; CS view) ----
      if (p==='/api/admin/products' && req.method==='GET'){
        ensureCatalog();
        return send(res,200,{products:[...store.shopProducts.values()]
          .sort((a,b)=>(a.sort||0)-(b.sort||0)).map(publicProduct),
          stripe:stripeConfig()});
      }
      if (p==='/api/admin/products' && req.method==='POST'){
        if (!canManageStaff(admin)) return send(res,403,{error:'forbidden',
          message:'客戶服務帳戶唔可以改商店產品。'});
        if (!csrfGuard()) return send(res,403,{error:'bad_csrf'});
        ensureCatalog();
        const b=await readBody(req);
        const v=validateProductBody(b,null);
        if (v.error) return send(res,400,{error:v.error,field:v.field||null,message:v.message||v.error});
        const pr={...v.product,createdAt:Date.now(),updatedAt:Date.now(),createdBy:admin.admin};
        store.shopProducts.set(pr.id,pr);
        recordAudit({type:'product_create',admin:admin.admin,
          reason:String(b.reason||'新增商店產品：'+pr.name).slice(0,500),
          changes:[{field:'product',old:null,new:pr.id}]});
        store.save();
        return send(res,201,{ok:true,product:publicProduct(pr)});
      }
      const prm=p.match(/^\/api\/admin\/products\/([A-Za-z0-9_-]+)$/);
      if (prm && req.method==='PATCH'){
        if (!canManageStaff(admin)) return send(res,403,{error:'forbidden',
          message:'客戶服務帳戶唔可以改商店產品。'});
        if (!csrfGuard()) return send(res,403,{error:'bad_csrf'});
        ensureCatalog();
        const existing=store.shopProducts.get(prm[1]);
        if (!existing) return send(res,404,{error:'product_not_found'});
        const b=await readBody(req);
        const v=validateProductBody(b,existing);
        if (v.error) return send(res,400,{error:v.error,field:v.field||null,message:v.message||v.error});
        Object.assign(existing,v.product,{updatedAt:Date.now()});
        recordAudit({type:'product_update',admin:admin.admin,
          reason:String(b.reason||'更改商店產品：'+existing.name).slice(0,500),
          changes:[{field:'product',old:prm[1],new:existing.name}]});
        store.save();
        return send(res,200,{ok:true,product:publicProduct(existing)});
      }
      // ---- orders (CS view; owner/admin refund/compensate) ----
      if (p==='/api/admin/orders' && req.method==='GET'){
        const q=String(url.searchParams.get('q')||'').trim().toLowerCase();
        const status=String(url.searchParams.get('status')||'').trim();
        const page=Math.max(1,parseInt(url.searchParams.get('page'))||1);
        const pageSize=Math.min(50,Math.max(5,parseInt(url.searchParams.get('pageSize'))||20));
        let rows=store.orders.map(publicOrder);
        if (status) rows=rows.filter(o=>o.status===status);
        if (q) rows=rows.filter(o=>[o.id,o.playerId,o.playerName,o.playerEmail,
          o.productId,o.productName,o.stripeSessionId,o.stripePaymentIntentId,o.couponCode]
          .join(' ').toLowerCase().includes(q));
        const total=rows.length;
        return send(res,200,{total,page,pageSize,
          pages:Math.max(1,Math.ceil(total/pageSize)),
          orders:rows.slice((page-1)*pageSize,page*pageSize)});
      }
      const orm=p.match(/^\/api\/admin\/orders\/([A-Za-z0-9_-]+)(\/(refund|compensate))?$/);
      if (orm && req.method==='GET' && !orm[2]){
        const order=store.orders.find(o=>o.id===orm[1]);
        if (!order) return send(res,404,{error:'order_not_found'});
        return send(res,200,{order:publicOrder(order)});
      }
      if (orm && req.method==='POST' && orm[2]){
        if (!canManageStaff(admin)) return send(res,403,{error:'forbidden',
          message:'客戶服務帳戶只可以睇訂單，退款／補償要 owner／admin 處理。'});
        if (!csrfGuard()) return send(res,403,{error:'bad_csrf'});
        const order=store.orders.find(o=>o.id===orm[1]);
        if (!order) return send(res,404,{error:'order_not_found'});
        const b=await readBody(req);
        const reason=String(b.reason||'').trim();
        if (!reason) return send(res,400,{error:'reason_required',message:'要填原因。'});
        if (orm[3]==='compensate'){
          const acct=store.getAccount(order.playerId);
          if (!acct) return send(res,404,{error:'player_not_found'});
          const r=grantToPlayer(acct,{tokens:b.tokens||0,energy:b.energy||0,
            reason:'訂單補償 '+order.id+'：'+reason},admin.admin);
          if (r.error) return send(res,r.status||400,{error:r.error,message:r.message||r.error});
          recordAudit({type:'order_compensate',admin:admin.admin,orderId:order.id,
            playerId:acct.id,playerName:acct.name,reason,changes:r.entry.changes});
          return send(res,200,{ok:true,order:publicOrder(order),player:r.player});
        }
        // refund
        if (b.confirm!==true) return send(res,400,{error:'confirm_required',
          message:'退款要喺後台確認先執行。'});
        if (order.status==='refunded') return send(res,409,{error:'already_refunded',
          message:'呢張訂單已經退款。'});
        if (order.status!=='paid') return send(res,409,{error:'order_not_paid',
          message:'只有已付款訂單先可以退款。'});
        let stripeRefundId=null, manual=true;
        if (!b.manual && stripeConfig().checkoutConfigured && order.stripePaymentIntentId){
          try{
            const refund=await stripeApi('/v1/refunds',
              {payment_intent:order.stripePaymentIntentId,
               metadata:{order_id:order.id,admin:admin.admin}});
            stripeRefundId=refund.id; manual=false;
          }catch(e){ console.error('stripe refund failed:',e.message);
            return send(res,502,{error:'refund_failed',
              message:'Stripe 退款失敗，未改訂單狀態，請查 Stripe 後台再試。'}); }
        }
        order.status='refunded'; order.refundedAt=Date.now(); order.updatedAt=Date.now();
        order.refund={manual,stripeRefundId,reason,admin:admin.admin,at:Date.now()};
        recordAudit({type:'order_refund',admin:admin.admin,orderId:order.id,
          playerId:order.playerId,reason,
          changes:[{field:'order_status',old:'paid',new:'refunded'},
                   {field:'refund_manual',old:null,new:manual}]});
        store.save();
        return send(res,200,{ok:true,order:publicOrder(order)});
      }
      // ---- players ----
      if (p==='/api/admin/players' && req.method==='GET'){
        const q=String(url.searchParams.get('q')||'').trim().toLowerCase();
        const provider=String(url.searchParams.get('provider')||'').trim().toLowerCase();
        const page=Math.max(1,parseInt(url.searchParams.get('page'))||1);
        const pageSize=Math.min(50,Math.max(5,parseInt(url.searchParams.get('pageSize'))||20));
        let rows=[...store.accounts.values()];
        if (provider) rows=rows.filter(a=>a.providers[provider]);
        if (q) rows=rows.filter(a=>{
          const hay=[a.id,a.name,a.email||'',
            ...Object.keys(a.providers),
            ...Object.values(a.providers).map(v=>(v&&v.email)||'')]
            .join(' ').toLowerCase();
          return hay.includes(q);
        });
        rows.sort((x,y)=>(y.lastLoginAt||0)-(x.lastLoginAt||0));
        const total=rows.length;
        return send(res,200,{ total, page, pageSize,
          pages:Math.max(1,Math.ceil(total/pageSize)),
          players:rows.slice((page-1)*pageSize,page*pageSize).map(adminPlayerSummary) });
      }
      if (p==='/api/admin/audit' && req.method==='GET'){
        if (!canManageStaff(admin)) return send(res,403,{error:'forbidden',
          message:'完整更改紀錄只限 owner／admin 睇。'});
        const page=Math.max(1,parseInt(url.searchParams.get('page'))||1);
        const pageSize=Math.min(50,Math.max(5,parseInt(url.searchParams.get('pageSize'))||20));
        const total=store.adminAudit.length;
        return send(res,200,{ total, page, pageSize,
          pages:Math.max(1,Math.ceil(total/pageSize)),
          entries:store.adminAudit.slice((page-1)*pageSize,page*pageSize) });
      }
      // ---- offers management ----
      if (p==='/api/admin/offers' && req.method==='GET'){
        return send(res,200,{offers:[...store.offers.values()]
          .sort((a,b)=>b.createdAt-a.createdAt).map(o=>publicOffer(o,null))});
      }
      if (p==='/api/admin/offers' && req.method==='POST'){
        if (!canManageStaff(admin)) return send(res,403,{error:'forbidden',
          message:'客戶服務帳戶唔可以開新優惠，只可以派現有優惠。'});
        if (!csrfGuard()) return send(res,403,{error:'bad_csrf'});
        const b=await readBody(req);
        const v=validateOfferBody(b,null);
        if (v.error) return send(res,400,{error:v.error,field:v.field||null,
          message:v.message||v.error});
        const offer={...v.offer,id:uid(),redemptionCount:0,
          createdBy:admin.admin,createdAt:Date.now()};
        store.offers.set(offer.id,offer);
        if (offer.target==='specific' && offer.targetPlayerId){
          store.offerClaims.push({id:uid(),offerId:offer.id,
            playerId:offer.targetPlayerId,assignedBy:admin.admin,
            assignedAt:Date.now(),status:'assigned'});
        }
        recordAudit({type:'offer_create',admin:admin.admin,offerId:offer.id,
          playerId:offer.targetPlayerId||null,
          reason:String(b.reason||'開新優惠：'+offer.name).slice(0,500),
          changes:[{field:'offer',old:null,new:offer.name}]});
        store.save();
        return send(res,201,{ok:true,offer:publicOffer(offer,null)});
      }
      const ofm=p.match(/^\/api\/admin\/offers\/([A-Za-z0-9_-]+)(\/assign)?$/);
      if (ofm && (req.method==='PATCH' || req.method==='POST')){
        const offer=store.offers.get(ofm[1]);
        if (!offer) return send(res,404,{error:'offer_not_found'});
        if (!csrfGuard()) return send(res,403,{error:'bad_csrf'});
        const b=await readBody(req);
        if (ofm[2]==='/assign'){
          const acct=store.getAccount(b.playerId);
          if (!acct) return send(res,404,{error:'player_not_found'});
          let claim=store.offerClaims.find(c=>c.offerId===offer.id&&c.playerId===acct.id);
          if (claim && claim.status==='claimed')
            return send(res,409,{error:'already_claimed',message:'玩家已經領取咗呢個優惠。'});
          if (!claim){ claim={id:uid(),offerId:offer.id,playerId:acct.id,
            assignedBy:admin.admin,assignedAt:Date.now(),status:'assigned'};
            store.offerClaims.push(claim); }
          recordAudit({type:'offer_assign',admin:admin.admin,offerId:offer.id,
            playerId:acct.id,playerName:acct.name,
            reason:String(b.reason||'派優惠俾玩家：'+offer.name).slice(0,500),
            changes:[{field:'offer',old:null,new:offer.name}]});
          store.save();
          return send(res,200,{ok:true,offer:publicOffer(offer,acct)});
        }
        if (!canManageStaff(admin)) return send(res,403,{error:'forbidden',
          message:'客戶服務帳戶唔可以改優惠。'});
        const v=validateOfferBody(b,offer);
        if (v.error) return send(res,400,{error:v.error,field:v.field||null,
          message:v.message||v.error});
        Object.assign(offer,v.offer);
        recordAudit({type:'offer_update',admin:admin.admin,offerId:offer.id,
          reason:String(b.reason||'更改優惠：'+offer.name).slice(0,500),
          changes:[{field:'status',old:null,new:offer.status}]});
        store.save();
        return send(res,200,{ok:true,offer:publicOffer(offer,null)});
      }
      const am=p.match(/^\/api\/admin\/players\/([A-Za-z0-9_-]+)(\/(grant|chats))?$/);
      if (am && req.method==='GET' && am[2]==='/chats'){
        // Supervisor-only: CS gets 403 and no chat content whatsoever.
        if (!canViewPlayerChats(admin)) return send(res,403,{error:'forbidden',
          message:'對話紀錄只限 owner／admin（supervisor）查看，一般客戶服務唔可以睇內容。'});
        const acct=store.getAccount(am[1]);
        if (!acct) return send(res,404,{error:'player_not_found'});
        const chats=adminPlayerChats(acct);
        recordAudit({type:'chat_view',admin:admin.admin,role:admin.role,
          playerId:acct.id,playerName:acct.name,
          reason:'查看玩家對話紀錄（安全／投訴處理）',
          changes:[{field:'chat_pairs_viewed',old:null,new:chats.length},
                   {field:'chat_messages_viewed',old:null,
                    new:chats.reduce((n,c)=>n+c.messages.length,0)}]});
        return send(res,200,{ playerId:acct.id, chats });
      }
      if (am && req.method==='GET' && !am[2]){
        const acct=store.getAccount(am[1]);
        if (!acct) return send(res,404,{error:'player_not_found'});
        const detail=adminPlayerDetail(acct);
        detail.canViewChats=canViewPlayerChats(admin);
        if (!canManageStaff(admin))
          detail.audit=detail.audit.filter(e=>e.admin===admin.admin);
        detail.offers=[...store.offers.values()]
          .filter(o=>o.status==='active').map(o=>publicOffer(o,acct));
        detail.coupons=store.offerClaims
          .filter(c=>c.playerId===acct.id&&c.coupon)
          .map(c=>({offerId:c.offerId,...c.coupon}));
        return send(res,200,{ player:detail });
      }
      if (am && am[2]!=='/chats' && (req.method==='PATCH' || req.method==='POST')){
        if (!csrfGuard()) return send(res,403,{ error:'bad_csrf',
          message:'安全驗證失敗，請重新整理後台再試。' });
        const acct=store.getAccount(am[1]);
        if (!acct) return send(res,404,{error:'player_not_found'});
        const b=await readBody(req);
        const r=am[2]==='/grant'
          ? grantToPlayer(acct,b,admin.admin)
          : adminEditPlayer(acct,b,admin.admin);
        if (r.error) return send(res,r.status||400,
          { error:r.error, field:r.field||null, message:r.message||r.error });
        return send(res,200,{ ok:true, audit:r.entry, player:r.player });
      }
      return send(res,404,{error:'not_found'});
    }
    if (p==='/api/auth/name' && req.method==='POST'){
      if (!sameOriginOk(req)) return send(res,403,{error:'bad_origin'});
      if (!me) return send(res,401,{error:'login_required'});
      const b=await readBody(req);
      const name=String(b.name||'').trim().slice(0,24);
      if (name) me.name=name;
      store.save();
      return send(res,200,{ok:true,user:publicAccount(me,true)});
    }
    if (p==='/api/auth/guest' && req.method==='POST'){
      if (!sameOriginOk(req)) return send(res,403,{error:'bad_origin'});
      const b=await readBody(req);
      const acct = me || getOrCreateGuestAccount(b.name, b.deviceId);
      acct.lastLoginAt=Date.now(); store.save();
      createSession(res, req, acct);
      return send(res,200,{ user:publicAccount(acct,true) });
    }
    if (p==='/api/auth/logout' && req.method==='POST'){
      clearSession(res, req);
      return send(res,200,{ ok:true });
    }
    if (p==='/api/auth/email/request' && req.method==='POST'){
      if (!sameOriginOk(req)) return send(res,403,{error:'bad_origin'});
      const b=await readBody(req);
      const email=String(b.email||'').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        return send(res,400,{error:'bad_email'});
      if (me && me.providers.email && me.providers.email.sub!==email)
        return send(res,409,{error:'provider_already_bound'});
      const cfg=providerConfig();
      if (!cfg.emailBrevo && !cfg.emailSmtp && IS_PROD)
        return send(res,501,{ error:'email_not_configured',
          message:'電郵登入未開放，請先用訪客模式。' });
      if (!magicRateOk(email) || !magicRateOk(req.socket.remoteAddress||''))
        return send(res,429,{error:'too_many_requests'});
      const token=randomToken();
      store.magicTokens.set(hashToken(token),
        { email, bindAccountId: me ? me.id : null, deviceId: b.deviceId || null, expiresAt:Date.now()+MAGIC_TTL_MS });
      store.save();
      const link=baseUrl(req)+'/auth/email/callback?token='+token;
      if (cfg.emailBrevo || cfg.emailSmtp){
        try{
          await sendEmail({ to:email,
            subject:'六角數字對戰《Hexa Clash：紅藍之境》登入連結',
            text:'撳呢條連結登入／綁定帳戶（30 分鐘內有效，只可以用一次）：\n'+link+
                 '\n\n如果唔係你要求登入，請忽略呢封電郵。',
            html:'<p>撳下面條連結登入／綁定帳戶（30 分鐘內有效，只可以用一次）：</p>'+
                 '<p><a href="'+escapeHtml(link)+'">登入／綁定 Hexa Clash 帳戶</a></p>'+
                 '<p>如果唔係你要求登入，請忽略呢封電郵。</p>' });
        }catch(e){
          store.magicTokens.delete(hashToken(token)); store.save();
          console.error('[email] magic link send failed: '+
            String(e && e.message || 'unknown').slice(0,120));
          return send(res,502,{ error:'email_send_failed',
            message:'暫時寄唔到登入連結，請等一陣再試，或者先用訪客模式玩。' });
        }
        return send(res,200,{ ok:true, sent:true });
      }
      console.log('[dev] magic link for '+email+': '+link);
      return send(res,200,{ ok:true, sent:false, devLink:link,
        message:'開發模式：電郵服務未設定，登入連結直接俾你（正式環境唔會咁做）。' });
    }
    if (p==='/auth/email/callback' && req.method==='GET'){
      const token=url.searchParams.get('token')||'';
      const rec=store.magicTokens.get(hashToken(token));
      store.magicTokens.delete(hashToken(token)); store.save();
      if (!rec || rec.expiresAt<Date.now())
        return redirect(res,'/?auth_error=magic_link_expired');
      const bindAccount = (rec.bindAccountId ? store.getAccount(rec.bindAccountId) : null) || me || guestAccountByDevice(rec.deviceId);
      return finishProviderLogin(req,res,'email',
        { sub:rec.email, email:rec.email, name:null }, bindAccount);
    }
    if (p==='/api/auth/merge/confirm' && req.method==='POST'){
      if (!sameOriginOk(req)) return send(res,403,{error:'bad_origin'});
      const b=await readBody(req);
      const rec=store.pendingMerges.get(b.mergeId);
      if (!rec || rec.expiresAt<Date.now())
        return send(res,410,{error:'merge_expired'});
      if (!me || me.id!==rec.fromAccountId)
        return send(res,403,{error:'merge_not_yours'});
      const to=store.getAccount(rec.toAccountId);
      store.pendingMerges.delete(b.mergeId);
      if (!to) return send(res,404,{error:'merge_target_gone'});
      const rewardClaimedBefore = !!(me.bindingRewardClaimed || to.bindingRewardClaimed);
      mergeAccounts(me, to);
      createSession(res, req, to);
      return send(res,200,{ user:publicAccount(to,true),
        bindingReward: (!rewardClaimedBefore && to.bindingRewardClaimed)
          ? BINDING_REWARD_TOKENS : 0 });
    }
    if (p==='/api/auth/merge/cancel' && req.method==='POST'){
      const b=await readBody(req);
      store.pendingMerges.delete(b.mergeId); store.save();
      return send(res,200,{ ok:true });
    }

    // ---- Google OAuth ----
    if (p==='/auth/google'){
      if (!providerConfig().google)
        return send(res,501,{ error:'google_not_configured',
          message:'Google 登入未設定：要填 GOOGLE_CLIENT_ID／GOOGLE_CLIENT_SECRET。' });
      const state=newOAuthState('google', me && me.id, url.searchParams.get('device'));
      const q=new URLSearchParams({ client_id:process.env.GOOGLE_CLIENT_ID,
        redirect_uri:baseUrl(req)+'/auth/google/callback', response_type:'code',
        scope:'openid email profile', state, prompt:'select_account' });
      return redirect(res,'https://accounts.google.com/o/oauth2/v2/auth?'+q);
    }
    if (p==='/auth/google/callback'){
      const st=takeOAuthState(url.searchParams.get('state')||'','google');
      if (!st || url.searchParams.get('error'))
        return redirect(res,'/?auth_error=google_cancelled_or_expired');
      try{
        const identity=await googleExchange(url.searchParams.get('code'),
          baseUrl(req)+'/auth/google/callback');
        const bindAccount = (st.bindAccountId ? store.getAccount(st.bindAccountId) : null) || me || guestAccountByDevice(st.deviceId);
        return finishProviderLogin(req,res,'google',identity,bindAccount);
      }catch(e){ console.error('google login failed:',e.message);
        return redirect(res,'/?auth_error=google_failed'); }
    }

    // ---- Apple Sign In ----
    if (p==='/auth/apple'){
      if (!providerConfig().apple)
        return send(res,501,{ error:'apple_not_configured',
          message:'Apple 登入未設定：要填 APPLE_CLIENT_ID／TEAM_ID／KEY_ID／PRIVATE_KEY。' });
      const state=newOAuthState('apple', me && me.id, url.searchParams.get('device'));
      const st=oauthStates.get(state);
      const q=new URLSearchParams({ client_id:process.env.APPLE_CLIENT_ID,
        redirect_uri:baseUrl(req)+'/auth/apple/callback', response_type:'code',
        scope:'name email', response_mode:'form_post', state, nonce:st.nonce });
      return redirect(res,'https://appleid.apple.com/auth/authorize?'+q);
    }
    if (p==='/auth/apple/callback' && req.method==='POST'){
      const b=await readBody(req);
      const st=takeOAuthState(b.state||'','apple');
      if (!st || b.error)
        return redirect(res,'/?auth_error=apple_cancelled_or_expired');
      try{
        const identity=await appleExchange(b.code,
          baseUrl(req)+'/auth/apple/callback', st.nonce, b.user);
        const bindAccount = (st.bindAccountId ? store.getAccount(st.bindAccountId) : null) || me || guestAccountByDevice(st.deviceId);
        return finishProviderLogin(req,res,'apple',identity,bindAccount);
      }catch(e){ console.error('apple login failed:',e.message);
        return redirect(res,'/?auth_error=apple_failed'); }
    }

    // ---- legacy account endpoint (device guest; session wins) ----
    if (p==='/api/account' && req.method==='POST'){
      const b=await readBody(req);
      const acct = me || getOrCreateGuestAccount(b.name, b.deviceId);
      if (!me) createSession(res, req, acct);
      return send(res,200,{ account:publicAccount(acct,true) });
    }
    // ---- legacy billing path ----
    if (p.startsWith('/api/billing/')){
      return send(res,501,{ error:'use_shop_api',
        message:'商店已經搬去 /api/shop/checkout。未設定 Stripe 之前唔會收錢。' });
    }

    // ---- friends / presence (formal accounts only) ----
    if (p==='/api/friends' && req.method==='GET'){
      if (!requireFormal(res,me)) return;
      return send(res,200,friendsPayload(me));
    }
    if (p==='/api/friends/request' && req.method==='POST'){
      if (!sameOriginOk(req)) return send(res,403,{error:'bad_origin'});
      if (!requireFormal(res,me)) return;
      const b=await readBody(req);
      let target=null;
      if (b.accountId) target=store.getAccount(String(b.accountId));
      else {
        const q=String(b.query||'').trim();
        if (!q) return send(res,400,{error:'query_required'});
        const matches=[...store.accounts.values()].filter(a=>
          (a.email && a.email.toLowerCase()===q.toLowerCase()) || a.name===q);
        const formal=matches.filter(a=>!isGuestOnly(a));
        if (formal.length>1)
          return send(res,409,{error:'multiple_matches',
            message:'有幾個玩家同名，請用電郵加好友。'});
        target=formal[0]||null;
      }
      if (!target || isGuestOnly(target))
        return send(res,404,{error:'player_not_found',
          message:'搵唔到呢位已登入玩家，請檢查名稱／電郵。'});
      if (target.id===me.id) return send(res,400,{error:'cannot_add_self'});
      normalizeAccount(me); normalizeAccount(target);
      if (me.friends.includes(target.id))
        return send(res,200,{ok:true,alreadyFriends:true,...friendsPayload(me)});
      if (me.friendReqIn.includes(target.id)){
        // They already asked us: accepting both ways makes us friends now.
        me.friendReqIn=me.friendReqIn.filter(id=>id!==target.id);
        target.friendReqIn=target.friendReqIn.filter(id=>id!==me.id);
        me.friends.push(target.id); target.friends.push(me.id);
        store.save();
        return send(res,200,{ok:true,friendsNow:true,...friendsPayload(me)});
      }
      if (!target.friendReqIn.includes(me.id)) target.friendReqIn.push(me.id);
      store.save();
      return send(res,200,{ok:true,requested:true,...friendsPayload(me)});
    }
    if (p==='/api/friends/respond' && req.method==='POST'){
      if (!sameOriginOk(req)) return send(res,403,{error:'bad_origin'});
      if (!requireFormal(res,me)) return;
      const b=await readBody(req);
      const from=store.getAccount(String(b.fromId||''));
      normalizeAccount(me);
      if (!from || !me.friendReqIn.includes(from.id))
        return send(res,404,{error:'request_not_found'});
      me.friendReqIn=me.friendReqIn.filter(id=>id!==from.id);
      if (b.accept && !isGuestOnly(from)){
        normalizeAccount(from);
        if (!me.friends.includes(from.id)) me.friends.push(from.id);
        if (!from.friends.includes(me.id)) from.friends.push(me.id);
        from.friendReqIn=from.friendReqIn.filter(id=>id!==me.id);
      }
      store.save();
      return send(res,200,{ok:true,...friendsPayload(me)});
    }
    if (p==='/api/friends/remove' && req.method==='POST'){
      if (!sameOriginOk(req)) return send(res,403,{error:'bad_origin'});
      if (!requireFormal(res,me)) return;
      const b=await readBody(req);
      const id=String(b.id||'');
      normalizeAccount(me);
      me.friends=me.friends.filter(x=>x!==id);
      const other=store.getAccount(id);
      if (other){ normalizeAccount(other);
        other.friends=other.friends.filter(x=>x!==me.id); }
      store.save();
      return send(res,200,{ok:true,...friendsPayload(me)});
    }

    // ---- permanent pair chat (100 tokens per side; only the payer keeps it) ----
    if (p==='/api/chat/permanent' && req.method==='POST'){
      if (!sameOriginOk(req)) return send(res,403,{error:'bad_origin'});
      if (!requireFormal(res,me)) return;
      const b=await readBody(req);
      const target=store.getAccount(String(b.accountId||''));
      if (!target || isGuestOnly(target))
        return send(res,404,{error:'player_not_found'});
      if (target.id===me.id) return send(res,400,{error:'cannot_chat_self'});
      pruneChatHistory();
      const rec=chatRecord(chatPairKey(me.id,target.id));
      if (rec.permanentBy.includes(me.id))
        return send(res,200,{ok:true,alreadyPermanent:true,chatPermanent:true,
          account:publicAccount(me,true)});
      if (me.tokens<CHAT_PERMANENT_COST)
        return send(res,402,{error:'not_enough_tokens',
          message:'代幣唔夠，要 100 代幣先可以永久保存對話。',
          account:publicAccount(me,true)});
      addTokens(me,-CHAT_PERMANENT_COST,'chat_permanent');
      rec.permanentBy.push(me.id);
      rec.permanentFrom[me.id]=Date.now()-CHAT_RETENTION_MS;
      rec.permanent=true; rec.permanentAt=rec.permanentAt||Date.now();
      store.save();
      return send(res,200,{ok:true,chatPermanent:true,account:publicAccount(me,true)});
    }

    // ---- battle-count refill: 500 tokens -> +1 對戰次數 ----
    if (p==='/api/tickets/buy' && req.method==='POST'){
      await readBody(req);
      if (!me) return send(res,401,{error:'login_required'});
      refreshEnergy(me);
      if (me.energy>=ENERGY_CAP)
        return send(res,409,{error:'tickets_full',account:publicAccount(me,true)});
      if (me.tokens<TICKET_TOKEN_COST)
        return send(res,402,{error:'not_enough_tokens',account:publicAccount(me,true)});
      addTokens(me,-TICKET_TOKEN_COST,'ticket_purchase');
      me.energy++;
      if (me.energy>=ENERGY_CAP) me.energyUpdatedAt=Date.now();
      store.save();
      return send(res,200,{ok:true,account:publicAccount(me,true)});
    }

    // ---- rooms ----
    const playerAccount = b => {
      const acct = me || getOrCreateGuestAccount(b.name, b.deviceId);
      if (b.name) acct.name=String(b.name).slice(0,24);
      // Starting a game as a guest must still leave a persistent session
      // cookie, so closing/reopening the page keeps the same guest account
      // (and its XP/history) instead of relying only on localStorage.
      if (!me) createSession(res, req, acct);
      return acct;
    };
    if (p==='/api/rooms' && req.method==='POST'){
      const b=await readBody(req);
      const acct=playerAccount(b);
      if (!spendEnergy(acct)) return send(res,402,{error:'out_of_energy',account:publicAccount(acct)});
      const mode=['room','ai','local'].includes(b.mode)?b.mode:'room';
      const level=levelFromXp(acct.xp); // server-authoritative; never trust client level
      const code=roomCode();
      const room={ code, mode, status: mode==='room'?'waiting':'playing',
        players:{ blue:{name:acct.name,accountId:acct.id,token:uid()},
                  red: mode==='ai'?{name:'電腦',accountId:null,token:uid()}
                     : mode==='local'?{name:'紅方（同機）',accountId:null,token:uid()}:null },
        game:newGame({sizeKey:b.sizeKey,specialMode:b.specialMode,level,unlockedSpecials:acct.unlockedSpecials}),
        poolLevel:level,poolUnlocked:(acct.unlockedSpecials||[]).slice(),
        creatorLevel:level,creatorUnlocked:(acct.unlockedSpecials||[]).slice(),
        reveal:{status:'none',requestedBy:null}, joinRequests:[], messages:[], spectators:[] };
      store.setRoom(code,room);
      return send(res,201,{ code, color:'blue', token:room.players.blue.token,
        localRedToken: mode==='local'?room.players.red.token:null,
        account:publicAccount(acct,true), state:publicState(room,'blue') });
    }
    const m = p.match(/^\/api\/rooms\/([A-Z0-9]{6})(\/(join|move|rematch|reveal|join-request|join-decision|chat|spectate|spectate-leave))?$/);
    if (m){
      const room=store.getRoom(m[1]);
      if (!room) return send(res,404,{error:'room_not_found'});
      const action=m[3];
      if (!action && req.method==='GET'){
        const token=url.searchParams.get('token');
        const color = room.players.blue&&room.players.blue.token===token?'blue'
                    : room.players.red&&room.players.red.token===token?'red':null;
        if (color){
          // Polling a live game counts as presence for the friends list.
          const acct=room.players[color].accountId &&
            store.getAccount(room.players[color].accountId);
          if (acct) touchPresence(acct);
          return send(res,200,{ state:publicState(room,color) });
        }
        const spec=(room.spectators||[]).find(sp=>sp.token===token);
        if (spec){
          const acct=store.getAccount(spec.accountId);
          if (acct) touchPresence(acct);
          return send(res,200,{ state:publicState(room,null) });
        }
        return send(res,403,{error:'bad_token'});
      }
      const b=await readBody(req);
      if (action==='join'){
        if (room.mode!=='room') return send(res,400,{error:'not_a_room_game'});
        if (room.players.red) return send(res,409,{error:'room_full'});
        const acct=playerAccount(b);
        if (!spendEnergy(acct)) return send(res,402,{error:'out_of_energy',account:publicAccount(acct)});
        room.players.red={name:acct.name,accountId:acct.id,token:uid()};
        // Fair pool: lower of the two players' levels; offer-unlocked
        // specials only if both have them. Game has not started (waiting),
        // so rebuild board/decks now with the agreed pool.
        const joinerLevel=levelFromXp(acct.xp);
        room.poolLevel=Math.min(room.creatorLevel||room.game.level,joinerLevel);
        room.poolUnlocked=(room.creatorUnlocked||[]).filter(id=>
          (acct.unlockedSpecials||[]).includes(id));
        room.game=newGame({sizeKey:room.game.sizeKey,
          specialMode:room.game.specialMode,level:room.poolLevel,
          firstPlayer:room.game.firstPlayer,unlockedSpecials:room.poolUnlocked});
        room.status='playing';
        for (const other of room.joinRequests||[])
          if (other.accountId!==acct.id)
            joinOutcomes.set(other.accountId,{status:'declined',code:room.code,
              hostName:playerDisplayName(room.players.blue),at:Date.now()});
        room.joinRequests=[];
        return send(res,200,{ code:room.code,color:'red',token:room.players.red.token,
          account:publicAccount(acct,true), state:publicState(room,'red') });
      }
      if (action==='join-request'){
        if (!requireFormal(res,me)) return;
        if (room.mode!=='room'||room.status!=='waiting'||room.players.red)
          return send(res,409,{error:'room_not_waiting'});
        const hostId=room.players.blue&&room.players.blue.accountId;
        if (!hostId||hostId===me.id)
          return send(res,400,{error:'cannot_join_own_room'});
        normalizeAccount(me);
        if (!me.friends.includes(hostId))
          return send(res,403,{error:'not_friends'});
        refreshEnergy(me);
        if (me.energy<1) return send(res,402,{error:'out_of_energy',
          account:publicAccount(me)});
        room.joinRequests=room.joinRequests||[];
        if (!room.joinRequests.some(r=>r.accountId===me.id))
          room.joinRequests.push({accountId:me.id,name:accountDisplayName(me),at:Date.now()});
        joinOutcomes.set(me.id,{status:'pending',code:room.code,
          hostName:playerDisplayName(room.players.blue),at:Date.now()});
        touchPresence(me);
        return send(res,200,{ok:true,pending:true});
      }
      if (action==='spectate'){
        if (!requireFormal(res,me)) return;
        if (room.mode!=='room'||room.status!=='playing'||
            !room.players.blue||!room.players.red)
          return send(res,409,{error:'room_not_in_game'});
        const playerIds=[room.players.blue.accountId,room.players.red.accountId];
        if (playerIds.includes(me.id))
          return send(res,400,{error:'cannot_spectate_own_game'});
        // Friend-only: must be friends with at least one of the players.
        // Knowing the room code alone is not enough.
        normalizeAccount(me);
        if (!playerIds.some(id=>id&&me.friends.includes(id)))
          return send(res,403,{error:'not_friends'});
        room.spectators=room.spectators||[];
        let spec=room.spectators.find(sp=>sp.accountId===me.id);
        if (!spec){
          if (room.spectators.length>=20)
            return send(res,409,{error:'spectators_full'});
          spec={accountId:me.id,name:me.name,token:uid(),at:Date.now()};
          room.spectators.push(spec);
        }
        touchPresence(me);
        return send(res,200,{ code:room.code, spectator:true, token:spec.token,
          state:publicState(room,null) });
      }
      if (action==='spectate-leave'){
        room.spectators=(room.spectators||[]).filter(sp=>sp.token!==b.token);
        return send(res,200,{ok:true});
      }
      const color = room.players.blue&&room.players.blue.token===b.token?'blue'
                  : room.players.red&&room.players.red.token===b.token?'red':null;
      if (!color) return send(res,403,{error:'bad_token'});
      if (action==='join-decision'){
        if (color!=='blue'||room.mode!=='room')
          return send(res,403,{error:'host_only'});
        room.joinRequests=room.joinRequests||[];
        const idx=room.joinRequests.findIndex(r=>r.accountId===String(b.accountId||''));
        if (idx<0) return send(res,404,{error:'join_request_not_found'});
        const [reqEntry]=room.joinRequests.splice(idx,1);
        if (!b.accept){
          joinOutcomes.set(reqEntry.accountId,{status:'declined',code:room.code,
            hostName:playerDisplayName(room.players.blue),at:Date.now()});
          return send(res,200,{ state:publicState(room,color) });
        }
        if (room.players.red||room.status!=='waiting')
          return send(res,409,{error:'room_full'});
        const acct=store.getAccount(reqEntry.accountId);
        if (!acct||isGuestOnly(acct))
          return send(res,404,{error:'player_not_found'});
        if (!spendEnergy(acct)){
          joinOutcomes.set(acct.id,{status:'declined',code:room.code,
            reason:'out_of_energy',hostName:playerDisplayName(room.players.blue),at:Date.now()});
          return send(res,402,{error:'out_of_energy'});
        }
        room.players.red={name:acct.name,accountId:acct.id,token:uid()};
        const joinerLevel=levelFromXp(acct.xp);
        room.poolLevel=Math.min(room.creatorLevel||room.game.level,joinerLevel);
        room.poolUnlocked=(room.creatorUnlocked||[]).filter(id=>
          (acct.unlockedSpecials||[]).includes(id));
        room.game=newGame({sizeKey:room.game.sizeKey,
          specialMode:room.game.specialMode,level:room.poolLevel,
          firstPlayer:room.game.firstPlayer,unlockedSpecials:room.poolUnlocked});
        room.status='playing';
        for (const other of room.joinRequests)
          joinOutcomes.set(other.accountId,{status:'declined',code:room.code,
            hostName:playerDisplayName(room.players.blue),at:Date.now()});
        room.joinRequests=[];
        joinOutcomes.set(acct.id,{status:'approved',code:room.code,color:'red',
          token:room.players.red.token,hostName:playerDisplayName(room.players.blue),at:Date.now()});
        return send(res,200,{ state:publicState(room,color) });
      }
      if (action==='chat'){
        if (room.mode!=='room'||!room.players.blue||!room.players.red)
          return send(res,409,{error:'chat_unavailable'});
        const text=String(b.text||'').trim().slice(0,200);
        if (!text) return send(res,400,{error:'empty_message'});
        recordChatMessage(room,color,text);
        return send(res,200,{ state:publicState(room,color) });
      }
      if (action==='move'){
        const g=room.game;
        if (room.status!=='playing') return send(res,409,{error:'waiting_for_opponent'});
        if (g.status!=='playing') return send(res,409,{error:'game_finished'});
        if (g.turn!==color) return send(res,409,{error:'not_your_turn'});
        const idx=g.hands[color].findIndex(c=>c.id===b.cardId);
        if (idx<0) return send(res,400,{error:'card_not_in_hand'});
        const [card]=g.hands[color].splice(idx,1);
        const err=applyMove(g,color,card,parseInt(b.q),parseInt(b.r),b.copyChoice);
        if (err){ g.hands[color].splice(idx,0,card); return send(res,400,{error:err}); }
        if (room.mode==='ai') runAiTurns(g);
        awardIfFinished(room);
        return send(res,200,{ state:publicState(room,color) });
      }
      if (action==='rematch'){
        // A rematch is a brand-new game: every human player pays 1 battle
        // count (對戰次數) again — both players in a room, the host in
        // AI/local. Only from a finished game, so a double-click or both
        // players tapping at once cannot start (and charge for) two games.
        if (room.status!=='playing'||room.game.status!=='finished')
          return send(res,409,{error:'game_not_finished'});
        const payerColors=room.mode==='room'?['blue','red']:['blue'];
        const payers=[]; const seenAcct=new Set();
        for (const c of payerColors){
          const pl=room.players[c];
          if (!pl||!pl.accountId) continue;
          if (seenAcct.has(pl.accountId)) continue;
          seenAcct.add(pl.accountId);
          const acct=store.getAccount(pl.accountId);
          if (acct) payers.push({color:c,acct});
        }
        for (const {acct} of payers) refreshEnergy(acct);
        const lacking=payers.find(({acct})=>acct.energy<1);
        if (lacking){
          const mine=payers.find(x=>x.color===color);
          // Nobody is charged when either side cannot pay.
          return send(res,402,{
            error:lacking.color===color?'out_of_energy':'opponent_out_of_energy',
            outOfEnergyColor:lacking.color,
            account:mine?publicAccount(mine.acct,true):undefined});
        }
        for (const {acct} of payers) spendEnergy(acct);
        const nextFirst = room.game.firstPlayer==='blue'?'red':'blue';
        room.game=newGame({sizeKey:room.game.sizeKey,specialMode:room.game.specialMode,
          level:room.poolLevel||room.game.level,firstPlayer:nextFirst,
          unlockedSpecials:room.poolUnlocked||[]});
        room.reveal={status:'none',requestedBy:null}; room.status='playing';
        room.joinRequests=[]; room.messages=[];
        if (room.mode==='ai') runAiTurns(room.game);
        const mine=payers.find(x=>x.color===color);
        return send(res,200,{ state:publicState(room,color),
          account:mine?publicAccount(mine.acct,true):undefined });
      }
      if (action==='reveal'){
        if (room.mode==='local'){
          room.reveal={status:'accepted',requestedBy:color};
          return send(res,200,{ state:publicState(room,color) });
        }
        if (room.mode==='ai' && b.op==='request'){
          // Computer opponent consents immediately; requester pays as usual.
          const reqPlayer=room.players[color];
          const acct=reqPlayer&&reqPlayer.accountId?store.getAccount(reqPlayer.accountId):null;
          if (acct){
            if ((acct.revealCredits||0)>0){ acct.revealCredits--; store.save(); }
            else if(acct.tokens<REVEAL_COST) return send(res,402,{error:'not_enough_tokens'});
            else { addTokens(acct,-REVEAL_COST,'reveal_hand'); store.save(); } }
          room.reveal={status:'accepted',requestedBy:color};
          return send(res,200,{ state:publicState(room,color) });
        }
        if (b.op==='request'){ room.reveal={status:'requested',requestedBy:color}; }
        else if (b.op==='cancel' && room.reveal.requestedBy===color){ room.reveal={status:'none',requestedBy:null}; }
        else if (b.op==='accept' && room.reveal.status==='requested' && room.reveal.requestedBy!==color){
          const reqPlayer=room.players[room.reveal.requestedBy];
          const acct=reqPlayer&&reqPlayer.accountId?store.getAccount(reqPlayer.accountId):null;
          if (acct){
            if ((acct.revealCredits||0)>0){ acct.revealCredits--; store.save(); }
            else if(acct.tokens<REVEAL_COST) return send(res,402,{error:'not_enough_tokens'});
            else { addTokens(acct,-REVEAL_COST,'reveal_hand'); store.save(); } }
          room.reveal.status='accepted';
        } else return send(res,400,{error:'bad_reveal_op'});
        return send(res,200,{ state:publicState(room,color) });
      }
    }
    // static files
    const file = p==='/' ? 'index.html' : p.slice(1);
    const full = path.join(PUBLIC_DIR, path.normalize(file));
    if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory())
      return send(res,404,{error:'not_found'});
    return send(res,200,fs.readFileSync(full),MIME[path.extname(full)]||'application/octet-stream');
  }catch(e){ console.error(e); return send(res,500,{error:'server_error'}); }
});
if (require.main===module){
  store.ready.then(() => server.listen(PORT, () =>
    console.log('hex-number-battle listening on '+PORT+' persistence='+store.mode)))
    .catch(e => { console.error('store init failed:', e); process.exit(1); });
}
module.exports={ server, store, PersistentStore, newGame, applyMove, scores, copyEffectOptions, aiMove,
  _test:{ resolveProviderLogin, mergeAccounts, awardIfFinished, createAccount,
    grantBindingReward, BINDING_REWARD_TOKENS,
    getOrCreateGuestAccount, publicAccount, levelFromXp, accountHasProgress, appleClientSecret,
    adminConfig, adminEditPlayer, adminPlayerSummary, adminPlayerChats,
    canViewPlayerChats, createStaffAccount,
    ensureBootstrapStaff, claimOffer, grantToPlayer, validateOfferBody,
    ensureCatalog, stripeConfig, verifyStripeSignature, processPaidSession,
    validateProductBody, findCoupon, discountedAmount, providerConfig,
    parseEmailAddress, sendEmail, brevoSend, magicRate,
    presence, joinOutcomes, friendsPayload, normalizeAccount, accountDisplayName, playerDisplayName, publicState,
    chatPairKey, pruneChatHistory, CHAT_RETENTION_MS, CHAT_PERMANENT_COST } };
