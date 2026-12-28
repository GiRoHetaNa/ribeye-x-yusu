// LINE bridge test: QR login (backup account) + tiny web UI
// Features (test phase 1 & 2):
//  1. Web page shows messages, filterable by designated sender / chat
//  2. Web page can send a message to a chosen chat via the logged-in session
// Read/sent data stays in this folder. Binds 0.0.0.0:8787 (LAN/Tailscale only on NAS).
import http from "node:http";
import fs from "node:fs";
import QRCode from "qrcode";
import { loginWithQR, loginWithAuthToken } from "@evex-dev/linejs";
import { FileStorage } from "@evex-dev/linejs/storage";

const PORT = 8787;
const state = {
  status: "starting", // starting | waiting_qr | waiting_pin | logged_in | error
  qrUrl: null,
  pin: null,
  profileName: null,
  myMid: null,
  error: null,
};
const messages = []; // {time, chatMid, chatName, fromMid, fromName, text, isMine}
const chatNames = new Map();
const seenMsgIds = new Set();
const midStr = (x) => (x && typeof x === "object") ? (x.id ?? String(x)) : String(x ?? "");
const senderNames = new Map();
const knownChats = new Map(); // every chat the account belongs to (loaded at login, incl. silent ones)
let client = null;

function isTarget(rec) {
  // Flow rule (user, 2026-12-28): pick source group first, then the person.
  // Before BOTH are set, nothing is captured/forwarded.
  if (!config.sourceChatId || !config.targetFromMid) return false;
  return rec.chatMid === config.sourceChatId && rec.fromMid === config.targetFromMid;
}

function pushMessage(rec) {
  if (rec.id) {
    if (seenMsgIds.has(rec.id)) return;
    seenMsgIds.add(rec.id);
    if (seenMsgIds.size > 2000) { const it = seenMsgIds.values(); for (let i = 0; i < 500; i++) seenMsgIds.delete(it.next().value); }
  }
  messages.push(rec);
  if (messages.length > 500) messages.splice(0, messages.length - 500);
  fs.appendFileSync("./messages.jsonl", JSON.stringify(rec) + "\n");
  // Phase 1: designated capture — by sender and/or by group chat
  if (!rec.isMine && isTarget(rec)) {
    fs.appendFileSync("./target-messages.jsonl", JSON.stringify(rec) + "\n");
  }
}

async function resolveChatName(mid) {
  if (chatNames.has(mid)) return chatNames.get(mid);
  try {
    const chat = await client.getChat(mid);
    const name = (chat && typeof chat.name === "string" && chat.name) ? chat.name : mid;
    chatNames.set(mid, name);
    return name;
  } catch { return mid; }
}

async function resolveUserName(mid) {
  if (senderNames.has(mid)) return senderNames.get(mid);
  try {
    let name = null;
    const talk = client && client.base && client.base.talk;
    if (talk && typeof talk.getContact === "function") { const c = await talk.getContact({ mid }); name = (c && c.displayName) || null; }
    if (!name && typeof client.getProfile === "function") { const p = await client.getProfile(mid); name = (p && p.displayName) || null; }
    if (name) senderNames.set(mid, name);
    return name;
  } catch { return null; }
}

async function onLoggedIn() {
  const profile = await client.getMyProfile();
  state.profileName = profile.displayName;
  state.myMid = midStr(profile.mid);
  state.status = "logged_in";
  try {
    fs.writeFileSync("./token.txt", client.authToken, { mode: 0o600 });
  } catch (e) { console.log("[login] token save failed:", e.message); }
  console.log("[login] OK as", profile.displayName);
  client.on("message", async (m) => {
    try {
      if (typeof m.text !== "string") return;
      const chatMid = midStr(m.to);
      const chatName = await resolveChatName(chatMid);
      pushMessage({
        id: m.id ? midStr(m.id) : null,
        time: Date.now(),
        chatMid,
        chatName,
        fromMid: midStr(m.from),
        fromName: m.isMyMessage ? state.profileName : await resolveUserName(midStr(m.from)),
        text: m.text,
        isMine: !!m.isMyMessage,
      });
    } catch (e) { console.log("[message] handler error:", e.message); }
  });
  client.listen({ talk: true });
  loadAllChats();
}

const memberCache = new Map(); // chatMid -> [{id, name}]
async function loadMembers(chatMid) {
  if (memberCache.has(chatMid)) return memberCache.get(chatMid);
  const chat = await client.getChat(chatMid);
  const ge = chat && chat.raw && chat.raw.extra && chat.raw.extra.groupExtra;
  let mids = [];
  const rawMids = ge && ge.memberMids;
  if (Array.isArray(rawMids)) mids = rawMids;
  else if (rawMids && typeof rawMids === "object") mids = Object.keys(rawMids); // thrift map: {mid: joinedTime}
  else if (rawMids) { try { mids = [...rawMids]; } catch {} }
  mids = mids.map(midStr).filter(Boolean);
  const talk = client.base.talk;
  const out = [];
  for (let i = 0; i < mids.length; i += 50) {
    const chunk = mids.slice(i, i + 50);
    try {
      const cs = await talk.getContacts({ mids: chunk });
      for (const c of cs || []) out.push({ id: midStr(c.mid), name: c.displayName || midStr(c.mid) });
    } catch { for (const id of chunk) out.push({ id, name: id }); }
  }
  out.sort((a, b) => a.name.localeCompare(b.name, "zh-Hant"));
  memberCache.set(chatMid, out);
  return out;
}

async function loadAllChats() {
  try {
    const talk = client && client.base && client.base.talk;
    if (!talk || typeof talk.getAllChatMids !== "function") return;
    const r = await talk.getAllChatMids({ request: { withMemberChats: true, withInvitedChats: false } });
    const list = [...((r && r.memberChatMids) || []), ...((r && r.invitedChatMids) || [])];
    for (const raw of list) {
      const mid = midStr(raw);
      const name = await resolveChatName(mid);
      knownChats.set(mid, name);
    }
    console.log("[chats] loaded", knownChats.size, "chats");
  } catch (e) { console.log("[chats] load failed:", e.message); }
}

async function startLogin() {
  // Prefer the saved auth token (survives restarts); fall back to QR only if it fails.
  try {
    const saved = fs.existsSync("./token.txt") ? fs.readFileSync("./token.txt", "utf8").trim() : "";
    if (saved) {
      state.status = "token_login";
      client = await loginWithAuthToken(saved, { device: "IOSIPAD", storage: new FileStorage("./storage.json") });
      await onLoggedIn();
      return;
    }
  } catch (e) {
    console.log("[login] token login failed, falling back to QR:", e.message);
    client = null;
  }
  state.status = "waiting_qr";
  try {
    client = await loginWithQR(
      {
        async onReceiveQRUrl(url) {
          state.qrUrl = url;
          state.status = "waiting_qr";
          await QRCode.toFile("./qr.png", url, { width: 360, margin: 2 });
          console.log("[login] QR ready");
        },
        onPincodeRequest(pin) {
          state.pin = pin;
          state.status = "waiting_pin";
          console.log("[login] PIN:", pin);
        },
      },
      { device: "IOSIPAD", storage: new FileStorage("./storage.json") }
    );
    await onLoggedIn();
  } catch (e) {
    state.status = "error";
    state.error = String(e && e.message || e);
    console.log("[login] failed:", state.error);
    // QR codes expire in ~30s: keep regenerating a fresh QR until login succeeds
    if (state.status !== "logged_in") {
      state.qrUrl = null; state.pin = null;
      console.log("[login] retrying in 2s (fresh QR)...");
      setTimeout(() => { if (state.status !== "logged_in") startLogin(); }, 2000);
    }
  }
}

const page = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LINE 派單橋接</title>
<style>body{font-family:sans-serif;margin:16px;max-width:860px;background:#fafafa}
.big{font-size:28px;letter-spacing:4px}
.card{background:#fff;border:1px solid #ddd;border-radius:10px;padding:12px;margin:10px 0}
.step{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.stepnum{background:#06c755;color:#fff;border-radius:50%;width:26px;height:26px;display:inline-flex;align-items:center;justify-content:center;font-weight:bold;flex:none}
.msg{border:1px solid #ccc;border-radius:8px;padding:8px;margin:6px 0;white-space:pre-wrap;background:#fff}
small{color:#666} select,input,textarea{font-size:16px;padding:6px;margin:4px 0}
select{flex:1;min-width:180px} textarea{width:100%}
button{background:#06c755;color:#fff;border:0;border-radius:8px;padding:10px 14px;font-size:15px}
button.gray{background:#888}
h2{margin:4px 0} h3{margin:6px 0}
.ok{color:#06c755;font-weight:bold}.warn{color:#d2691e;font-weight:bold}
#statusbar{position:sticky;top:0;background:#111;color:#fff;padding:8px 12px;border-radius:8px;z-index:10}
</style></head>
<body>
<div id="statusbar">載入中…</div>
<div id="login"></div>
<div id="main" style="display:none">

<div class="card">
<h3>設定流程（照順序）</h3>
<div class="step"><span class="stepnum">1</span><b>來源群組</b><select id="srcSel"></select><button id="srcBtn">設定</button><span id="srcState"></span></div>
<small>派單整合單從哪個群來（例：年青人派單主群）</small>
<div class="step" style="margin-top:10px"><span class="stepnum">2</span><b>指定人物</b><input id="personInput" placeholder="打名字的一部分，例：小" style="flex:1;min-width:160px"><span id="personState"></span></div>
<div id="personResults" style="margin:6px 0 0 34px"></div>
<small>只抓這個人在來源群組發的訊息。<span class="warn">選定人物前，不擷取、不轉發任何訊息。</span>（名單是來源群組的全體成員，不用等他發言；打字後點名字就設定）</small>
<div class="step" style="margin-top:10px"><span class="stepnum">3</span><b>搶單群組</b><select id="claimSel"></select><button id="claimBtn">設定</button><span id="claimState"></span></div>
<small>喊單、接單、回報客人目的地上車／下車等資訊，送到這個群</small>
<div class="step" style="margin-top:10px"><span class="stepnum">4</span><b>回報群組</b><select id="reportSel"></select><button id="reportBtn">設定</button><span id="reportState"></span></div>
<small>客人金額回報送到這個群（可以跟搶單群組不同）</small>
</div>

<div class="card">
<h3>擷取清單（指定人物的派單）</h3>
<div id="targetList">…</div>
<p><a href="/fucktaxi" target="_blank">開啟 fucktaxi（已接入擷取面板）</a></p>
</div>

<div class="card">
<h3>全部訊息（查看用）</h3>
<label>發訊者<select id="fromSel"><option value="">全部</option></select></label>
<label>聊天室<select id="chatSel"><option value="">全部</option></select></label>
<div id="list"></div>
</div>

<div class="card">
<h3>固定出發地點（試算用）</h3>
<input id="originAddr" style="width:100%" placeholder="例如：桃園市鶯歌區鳳吉一街">
<button id="originBtn">儲存出發地點</button>
<div id="estResult"></div>
</div>

<div class="card">
<h3>發訊息（測試）</h3>
<label>送到聊天室<select id="sendChat"></select></label>
<small>預設帶入「搶單群組」，可在這裡改</small>
<textarea id="sendText" rows="3" placeholder="輸入訊息"></textarea>
<button id="sendBtn">送出</button><div id="sendResult"></div>
</div>

</div>
<script>
var CFG = {};
function esc(t){return String(t).replace(/</g,'&lt;');}
function setOpts(id, items, keepVal){
  var s=document.getElementById(id); var v = keepVal!==undefined?keepVal:s.value;
  s.innerHTML = items.map(function(i){return '<option value="'+i.id+'">'+esc(i.name)+'</option>';}).join('');
  if([].some.call(s.options,function(o){return o.value===v;})) s.value=v;
}
function stateSpan(id, val, name){
  var el=document.getElementById(id);
  if(val){ el.innerHTML='<span class="ok">✓ ' + esc(name||val) + '</span>'; }
  else { el.innerHTML='<span class="warn">未設定</span>'; }
}
async function postCfg(obj){
  var r = await (await fetch('/api/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(obj)})).json();
  if(!r.ok) alert('設定失敗');
  refresh();
}
async function refresh(){
  var st = await (await fetch('/api/state')).json();
  var login = document.getElementById('login');
  var bar = document.getElementById('statusbar');
  if(st.status==='logged_in'){
    login.innerHTML = '';
    document.getElementById('main').style.display='block';
    bar.textContent = '已登入：' + st.profileName;
  } else if(st.status==='waiting_pin'){
    bar.textContent = '等待 PIN 輸入';
    login.innerHTML = '請在備用手機的 LINE 輸入 PIN 碼：<div class="big">'+st.pin+'</div>';
    return;
  } else if(st.status==='waiting_qr'){
    bar.textContent = '等待掃 QR 登入';
    login.innerHTML = '用備用手機 LINE 掃 QR 登入：<br><img src="/qr.png?t='+Date.now()+'" width="240">';
    return;
  } else {
    bar.textContent = '狀態：'+st.status+(st.error?(' / '+st.error):'');
    return;
  }
  CFG = await (await fetch('/api/config')).json();
  var data = await (await fetch('/api/meta')).json();
  var chats = data.chats;
  setOpts('srcSel', chats); setOpts('claimSel', chats); setOpts('reportSel', chats); setOpts('chatSel', [{id:'',name:'全部'}].concat(chats));
  var fromItems = [{id:'',name:'全部'}].concat(data.senders.map(function(x){return {id:x.id,name:x.name};}));
  setOpts('fromSel', fromItems);
  // person dropdown: only senders seen in the source group
  window.__personNames = window.__personNames || {};
  if (CFG.sourceChatId && (window.__membersFor !== CFG.sourceChatId || (window.__members && window.__members.length === 0 && Date.now() - (window.__membersAt || 0) > 10000))) {
    window.__membersFor = CFG.sourceChatId;
    window.__membersAt = Date.now();
    fetch('/api/members?chat='+encodeURIComponent(CFG.sourceChatId)).then(function(r){return r.json();}).then(function(d){ window.__members = d.members || []; window.__membersAt = Date.now(); renderPersonResults(); }).catch(function(){ window.__members = []; });
  }
  if(CFG.sourceChatId) document.getElementById('srcSel').value = CFG.sourceChatId;
  if(CFG.claimChatId) document.getElementById('claimSel').value = CFG.claimChatId;
  if(CFG.reportChatId) document.getElementById('reportSel').value = CFG.reportChatId;
  stateSpan('srcState', CFG.sourceChatId, CFG.sourceChatName);
  stateSpan('personState', CFG.targetFromMid, CFG.targetFromName);
  stateSpan('claimState', CFG.claimChatId, CFG.claimChatName);
  stateSpan('reportState', CFG.reportChatId, CFG.reportChatName);
  var sc=document.getElementById('sendChat');
  setOpts('sendChat', chats, window.__sendTouched ? undefined : (CFG.claimChatId || undefined));
  var oa=document.getElementById('originAddr'); if(document.activeElement!==oa) oa.value = CFG.originAddress||'';
  var q=new URLSearchParams({from:document.getElementById('fromSel').value, chat:document.getElementById('chatSel').value});
  var msgs = await (await fetch('/api/messages?'+q)).json();
  document.getElementById('list').innerHTML = msgs.slice().reverse().map(function(m,i){
    return '<div class="msg"><small>'+new Date(m.time).toLocaleTimeString()+'｜'+esc(m.chatName||'')+'｜'+(m.isMine?'我':esc(m.fromName||m.fromMid))+'</small><br>'+esc(m.text)+
    '<br><button class="gray" onclick="estimate('+i+')">試算喊單</button></div>';}).join('') || '尚無訊息';
  window.__msgs = msgs.slice().reverse();
  var td = await (await fetch('/api/target-messages')).json();
  var tl = document.getElementById('targetList');
  if(!td.target){
    tl.innerHTML = td.pending==='person' ? '<span class="warn">已選來源群組，尚未選定人物 — 不擷取、不轉發。</span>' : '<span class="warn">尚未選來源群組 — 不擷取、不轉發。</span>';
  } else {
    tl.innerHTML = '<small>擷取：'+esc(td.target.label)+'｜共 '+td.messages.length+' 則</small>' +
      (td.messages.slice().reverse().map(function(m){return '<div class="msg"><small>'+new Date(m.time).toLocaleTimeString()+'｜'+esc(m.chatName||'')+'</small><br>'+esc(m.text)+'</div>';}).join('') || '<br>已設定，尚無訊息');
  }
}
window.estimate = async function(i){
  var m = window.__msgs[i]; if(!m) return;
  var r = await (await fetch('/api/estimate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:m.text})})).json();
  var box=document.getElementById('estResult');
  if(!r.ok){ box.textContent='試算失敗：'+r.error; return; }
  box.innerHTML='地址：'+esc(r.address)+'｜約 '+r.km+' km｜'+r.minutes+' 分鐘<br>喊單文字：<b>'+esc(r.shout)+'</b>（已帶入下方發送區，預設送到搶單群組，可改）<br>送出此喊單成功後，會自動開啟 Google 導航到上車點';
  window.__nav = { shout: r.shout, navUrl: r.navUrl };
  document.getElementById('sendText').value = r.shout;
  var sc=document.getElementById('sendChat'); if(CFG.claimChatId) sc.value = CFG.claimChatId; else if(m.chatMid) sc.value = m.chatMid;
};
function selName(id){ var s=document.getElementById(id); return s.options[s.selectedIndex] ? s.options[s.selectedIndex].text : ''; }
document.getElementById('srcBtn').onclick = function(){ var s=document.getElementById('srcSel'); if(!s.value){alert('先選群組');return;} postCfg({sourceChatId:s.value, sourceChatName:selName('srcSel')}); };
window.renderPersonResults = function(){
  var box = document.getElementById('personResults'); if(!box) return;
  var input = document.getElementById('personInput');
  var q = input ? input.value.trim() : '';
  var list = window.__members || [];
  if (q) list = list.filter(function(x){ return x.name.indexOf(q) >= 0; });
  list = list.slice(0, 12);
  if (!window.__members) { box.innerHTML = '<small>成員名單載入中…</small>'; return; }
  if (window.__members.length === 0) { box.innerHTML = '<small>成員名單讀不到，稍後自動重試</small>'; return; }
  if (list.length === 0) { box.innerHTML = '<small>找不到符合的人</small>'; return; }
  box.innerHTML = list.map(function(x){ return '<button class="gray" style="margin:2px" onclick="pickPerson(\''+x.id+'\')">'+esc(x.name)+'</button>'; }).join('');
};
window.pickPerson = function(id){
  var m = (window.__members || []).filter(function(x){ return x.id === id; })[0];
  if(!m) return;
  postCfg({targetFromMid: m.id, targetFromName: m.name});
  document.getElementById('personInput').value = '';
};
document.getElementById('claimBtn').onclick = function(){ var s=document.getElementById('claimSel'); if(!s.value){alert('先選群組');return;} postCfg({claimChatId:s.value, claimChatName:selName('claimSel')}); };
document.getElementById('reportBtn').onclick = function(){ var s=document.getElementById('reportSel'); if(!s.value){alert('先選群組');return;} postCfg({reportChatId:s.value, reportChatName:selName('reportSel')}); };
document.getElementById('personInput').addEventListener('input', function(){ renderPersonResults(); });
document.getElementById('sendChat').onchange = function(){ window.__sendTouched = true; };
document.getElementById('originBtn').onclick = async function(){
  var originAddress=document.getElementById('originAddr').value.trim();
  var r=await (await fetch('/api/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({originAddress:originAddress})})).json();
  alert(r.ok?'已儲存':'儲存失敗');
};
document.getElementById('sendBtn').onclick = async function(){
  var chatMid=document.getElementById('sendChat').value;
  var text=document.getElementById('sendText').value.trim();
  if(!chatMid||!text){alert('先選聊天室、輸入訊息');return;}
  if(!confirm('確定送出到這個聊天室？')) return;
  var r = await (await fetch('/api/send',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chatMid:chatMid,text:text})})).json();
  document.getElementById('sendResult').textContent = r.ok ? '已送出' : ('失敗：'+r.error);
  if(r.ok && window.__nav && text===window.__nav.shout){ window.open(window.__nav.navUrl,'_blank'); window.__nav=null; }
  if(r.ok) document.getElementById('sendText').value='';
  refresh();
};
setInterval(refresh, 3000); refresh();
</script></body></html>`;

// ---- Test 3: fixed origin -> estimate driving time to an address in a message -> shout text
let config = { originAddress: "", targetFromMid: "", targetFromName: "", targetChatId: "", targetChatName: "", sourceChatId: "", sourceChatName: "", claimChatId: "", claimChatName: "", reportChatId: "", reportChatName: "" };
try { config = { ...config, ...JSON.parse(fs.readFileSync("./config.json", "utf8")) }; } catch {}
// Migration: the earlier "designated group" becomes the source group in the new flow.
if (!config.sourceChatId && config.targetChatId) { config.sourceChatId = config.targetChatId; config.sourceChatName = config.targetChatName; }
const geoCache = new Map();
async function geocode(addr) {
  if (geoCache.has(addr)) return geoCache.get(addr);
  const r = await fetch("https://nominatim.openstreetmap.org/search?format=json&limit=1&q=" + encodeURIComponent(addr), { headers: { "user-agent": "line-bridge-test/0.1" } });
  const j = await r.json();
  const out = j && j[0] ? { lat: parseFloat(j[0].lat), lon: parseFloat(j[0].lon), name: j[0].display_name } : null;
  geoCache.set(addr, out);
  return out;
}
async function routeMinutes(from, to) {
  const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${from.lon},${from.lat};${to.lon},${to.lat}?overview=false`);
  const j = await r.json();
  if (!j || !j.routes || !j.routes[0]) return null;
  return { minutes: Math.round(j.routes[0].duration / 60), km: Math.round(j.routes[0].distance / 100) / 10 };
}
function extractAddress(text) {
  // Simple TW address grab: optional city/district, road/street, optional section/lane/alley, number
  const m = text.match(/[\u4e00-\u9fa5]{2,3}[市縣]?[\u4e00-\u9fa5]{1,3}[區鄉鎮市]?[\u4e00-\u9fa5]{1,6}(?:路|街|大道|道)(?:[一二三四五六七八九十\d]段)?(?:\d+巷)?(?:\d+弄)?\d+(?:-\d+)?號/);
  return m ? m[0] : null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const json = (obj, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  if (url.pathname === "/") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(page); return; }
  if (url.pathname === "/qr.png") {
    if (fs.existsSync("./qr.png")) { res.writeHead(200, { "content-type": "image/png" }); res.end(fs.readFileSync("./qr.png")); }
    else { res.writeHead(404); res.end(); }
    return;
  }
  if (url.pathname === "/api/state") return json({ status: state.status, pin: state.pin, profileName: state.profileName, error: state.error });
  if (url.pathname === "/api/meta") {
    const senders = new Map(), chats = new Map();
    for (const m of messages) {
      if (!m.isMine) {
        const cur = senders.get(m.fromMid) || { name: m.fromName || m.fromMid, chats: new Set(), lastText: "" };
        if (m.fromName) cur.name = m.fromName;
        cur.chats.add(m.chatMid);
        cur.lastText = (m.text || "").slice(0, 24);
        senders.set(m.fromMid, cur);
      }
      chats.set(m.chatMid, m.chatName || m.chatMid);
    }
    for (const [id, name] of knownChats) if (!chats.has(id)) chats.set(id, name);
    return json({ senders: [...senders].map(([id, v]) => ({ id, name: v.name, chats: [...v.chats], lastText: v.lastText })), chats: [...chats].map(([id, name]) => ({ id, name })) });
  }
  if (url.pathname === "/api/members") {
    const chat = url.searchParams.get("chat");
    if (!chat) return json({ members: [] });
    if (!client || state.status !== "logged_in") return json({ members: [], error: "not logged in" }, 400);
    try { return json({ members: await loadMembers(chat) }); }
    catch (e) { return json({ members: [], error: String(e && e.message || e) }, 500); }
  }
  if (url.pathname === "/api/messages") {
    const from = url.searchParams.get("from"), chat = url.searchParams.get("chat");
    return json(messages.filter(m => (!from || m.fromMid === from) && (!chat || m.chatMid === chat)));
  }
  if (url.pathname === "/api/target-messages") {
    const pending = !config.sourceChatId ? "group" : (!config.targetFromMid ? "person" : null);
    if (pending) return json({ target: null, pending, messages: [] });
    return json({ target: { mid: config.targetFromMid, name: config.targetFromName, chatId: config.sourceChatId, chatName: config.sourceChatName, claimChatId: config.claimChatId, claimChatName: config.claimChatName, reportChatId: config.reportChatId, reportChatName: config.reportChatName, label: (config.sourceChatName || "") + "｜" + (config.targetFromName || config.targetFromMid) }, messages: messages.filter(m => !m.isMine && isTarget(m)) });
  }
  if (url.pathname === "/fucktaxi") {
    if (!fs.existsSync("./fucktaxi.html")) { res.writeHead(404); res.end("fucktaxi.html not deployed"); return; }
    let html = fs.readFileSync("./fucktaxi.html", "utf8");
    const panel = `<script>(function(){var box=document.createElement('div');box.style.cssText='position:fixed;right:8px;bottom:8px;z-index:99999;width:min(92vw,380px);background:#111;color:#fff;border-radius:10px;padding:10px;font-family:sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.4)';box.innerHTML='<div style="display:flex;justify-content:space-between;align-items:center"><b>派單擷取（階段一）</b><button id="ftToggle" style="background:#06c755;color:#fff;border:0;border-radius:6px;padding:4px 10px">收合</button></div><div id="ftBody" style="max-height:40vh;overflow:auto;margin-top:6px;font-size:14px;white-space:pre-wrap">載入中…</div>';document.body.appendChild(box);var open=true;box.querySelector('#ftToggle').onclick=function(){open=!open;box.querySelector('#ftBody').style.display=open?'block':'none';this.textContent=open?'收合':'展開';};async function poll(){try{var d=await(await fetch('/api/target-messages')).json();var b=box.querySelector('#ftBody');if(!d.target){b.textContent = d.pending==='person' ? '已選來源群組，尚未選定人物 — 依設定不擷取、不轉發' : '尚未選來源群組（到橋接頁依步驟設定）';return;}b.innerHTML='<small>擷取：'+(d.target.label||'')+'｜共 '+d.messages.length+' 則</small>'+(d.messages.slice().reverse().map(function(m){return '<div style="border-top:1px solid #333;padding:6px 0"><small>'+new Date(m.time).toLocaleTimeString()+'｜'+(m.chatName||'')+'</small><br>'+String(m.text).replace(/</g,'&lt;')+'</div>';}).join('')||'<br>尚無訊息');}catch(e){}}setInterval(poll,3000);poll();})();</script>`;
    html = html.includes("</body>") ? html.replace("</body>", panel + "</body>") : html + panel;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(html); return;
  }
  if (url.pathname === "/api/config") {
    if (req.method === "POST") {
      let body = ""; req.on("data", c => body += c); req.on("end", () => {
        try { const b = JSON.parse(body); if ("originAddress" in b) config.originAddress = b.originAddress || ""; if ("targetFromMid" in b) config.targetFromMid = b.targetFromMid || ""; if ("targetFromName" in b) config.targetFromName = b.targetFromName || ""; if ("targetChatId" in b) { config.targetChatId = b.targetChatId || ""; config.sourceChatId = config.targetChatId; } if ("targetChatName" in b) { config.targetChatName = b.targetChatName || ""; config.sourceChatName = config.targetChatName; } if ("sourceChatId" in b) config.sourceChatId = b.sourceChatId || ""; if ("sourceChatName" in b) config.sourceChatName = b.sourceChatName || ""; if ("claimChatId" in b) config.claimChatId = b.claimChatId || ""; if ("claimChatName" in b) config.claimChatName = b.claimChatName || ""; if ("reportChatId" in b) config.reportChatId = b.reportChatId || ""; if ("reportChatName" in b) config.reportChatName = b.reportChatName || ""; fs.writeFileSync("./config.json", JSON.stringify(config)); return json({ ok: true }); }
        catch (e) { return json({ ok: false, error: String(e.message || e) }, 400); }
      });
      return;
    }
    return json(config);
  }
  if (url.pathname === "/api/estimate" && req.method === "POST") {
    let body = ""; req.on("data", c => body += c); req.on("end", async () => {
      try {
        const { text } = JSON.parse(body);
        if (!config.originAddress) return json({ ok: false, error: "尚未設定固定出發地點" }, 400);
        const addr = extractAddress(text || "");
        if (!addr) return json({ ok: false, error: "訊息裡抓不到完整地址" }, 400);
        const from = await geocode(config.originAddress);
        const to = await geocode(addr);
        if (!from) return json({ ok: false, error: "出發地點查不到座標：" + config.originAddress }, 400);
        if (!to) return json({ ok: false, error: "地址查不到座標：" + addr }, 400);
        const rt = await routeMinutes(from, to);
        if (!rt) return json({ ok: false, error: "路程計算失敗" }, 500);
        const road = (addr.match(/(?:區|鄉|鎮|市)([\u4e00-\u9fa5]{1,6}(?:路|街|大道|道))/) || [])[1] || addr;
        return json({ ok: true, address: addr, minutes: rt.minutes, km: rt.km, shout: `${road} ${rt.minutes}分到`, destLat: to.lat, destLon: to.lon, navUrl: `https://www.google.com/maps/dir/?api=1&destination=${to.lat},${to.lon}&travelmode=driving` });
      } catch (e) { return json({ ok: false, error: String(e && e.message || e) }, 500); }
    });
    return;
  }
  if (url.pathname === "/api/send" && req.method === "POST") {
    let body = ""; req.on("data", c => body += c); req.on("end", async () => {
      try {
        const { chatMid, text } = JSON.parse(body);
        if (!client || state.status !== "logged_in") return json({ ok: false, error: "not logged in" }, 400);
        const chat = await client.getChat(chatMid);
        await chat.sendMessage({ text, e2ee: true });
        pushMessage({ time: Date.now(), chatMid, chatName: chatNames.get(chatMid) || chatMid, fromMid: state.myMid, fromName: state.profileName, text, isMine: true });
        return json({ ok: true });
      } catch (e) { return json({ ok: false, error: String(e && e.message || e) }, 500); }
    });
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(PORT, "0.0.0.0", () => console.log("web UI on :" + PORT));
startLogin();
