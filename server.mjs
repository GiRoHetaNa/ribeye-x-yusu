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
let client = null;

function isTarget(rec) {
  const bySender = config.targetFromMid && rec.fromMid === config.targetFromMid;
  const byChat = config.targetChatId && rec.chatMid === config.targetChatId;
  return !!(bySender || byChat);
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
        fromName: m.isMyMessage ? state.profileName : null,
        text: m.text,
        isMine: !!m.isMyMessage,
      });
    } catch (e) { console.log("[message] handler error:", e.message); }
  });
  client.listen({ talk: true });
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
<title>LINE 派單橋接測試</title>
<style>body{font-family:sans-serif;margin:16px;max-width:860px} .big{font-size:28px;letter-spacing:4px}
.msg{border:1px solid #ccc;border-radius:8px;padding:8px;margin:6px 0;white-space:pre-wrap}
small{color:#666} select,input,textarea,button{font-size:16px;padding:6px;margin:4px 0;width:100%}
button{background:#06c755;color:#fff;border:0;border-radius:8px;padding:12px}</style></head>
<body><h2>LINE 派單橋接測試</h2><div id="login"></div>
<div id="main" style="display:none">
<label>指定人物（發訊者）<select id="fromSel"><option value="">全部</option></select></label>
<button id="targetBtn">把上面選的人設為「指定人物」（階段一擷取對象）</button>
<button id="targetChatBtn">把下面選的聊天室設為「指定群組」（群內所有人訊息都擷取）</button>
<div id="targetInfo"></div>
<label>聊天室<select id="chatSel"><option value="">全部</option></select></label>
<div id="list"></div>
<h3>指定擷取清單（階段一）</h3>
<div id="targetList">尚未設定指定人物</div>
<p><a href="/fucktaxi" target="_blank">開啟 fucktaxi（已接入擷取面板）</a></p>
<h3>固定出發地點（測試3）</h3>
<input id="originAddr" placeholder="例如：桃園市鶯歌區鳳吉一街">
<button id="originBtn">儲存出發地點</button>
<div id="estResult"></div>
<h3>發訊息</h3>
<label>送到聊天室<select id="sendChat"></select></label>
<textarea id="sendText" rows="3" placeholder="輸入訊息"></textarea>
<button id="sendBtn">送出</button><div id="sendResult"></div>
</div>
<script>
async function refresh(){
  const st = await (await fetch('/api/state')).json();
  const login = document.getElementById('login');
  if(st.status==='logged_in'){
    login.innerHTML = '已登入：' + st.profileName;
    document.getElementById('main').style.display='block';
  } else if(st.status==='waiting_pin'){
    login.innerHTML = '請在備用手機的 LINE 輸入 PIN 碼：<div class="big">'+st.pin+'</div>';
  } else if(st.status==='waiting_qr'){
    login.innerHTML = '用備用手機 LINE 掃 QR 登入：<br><img src="/qr.png?t='+Date.now()+'" width="240">';
  } else {
    login.textContent = '狀態：'+st.status+(st.error?(' / '+st.error):'');
  }
  if(st.status!=='logged_in') return;
  const data = await (await fetch('/api/meta')).json();
  const fill=(id,items,cur)=>{const s=document.getElementById(id);const v=s.value;
    s.innerHTML='<option value="">全部</option>'+items.map(i=>'<option value="'+i.id+'">'+i.name+'</option>').join('');
    s.value=[...s.options].some(o=>o.value===v)?v:'';};
  fill('fromSel', data.senders); fill('chatSel', data.chats);
  const sc=document.getElementById('sendChat'); const sv=sc.value;
  sc.innerHTML=data.chats.map(i=>'<option value="'+i.id+'">'+i.name+'</option>').join('');
  if([...sc.options].some(o=>o.value===sv)) sc.value=sv;
  const q=new URLSearchParams({from:document.getElementById('fromSel').value, chat:document.getElementById('chatSel').value});
  const msgs = await (await fetch('/api/messages?'+q)).json();
  document.getElementById('list').innerHTML = msgs.slice().reverse().map((m,i)=>
    '<div class="msg"><small>'+new Date(m.time).toLocaleTimeString()+'｜'+(m.chatName||'')+'｜'+(m.isMine?'我':(m.fromName||m.fromMid))+'</small><br>'+m.text.replace(/</g,'&lt;')+
    '<br><button onclick="estimate('+i+')">試算喊單（固定出發地）</button></div>').join('') || '尚無訊息';
  window.__msgs = msgs.slice().reverse();
  const cfg = await (await fetch('/api/config')).json();
  const oa=document.getElementById('originAddr'); if(document.activeElement!==oa) oa.value = cfg.originAddress||'';
  const tp=[]; if(cfg.targetFromMid) tp.push('指定人物：'+(cfg.targetFromName||cfg.targetFromMid)); if(cfg.targetChatId) tp.push('指定群組：'+(cfg.targetChatName||cfg.targetChatId));
  document.getElementById('targetInfo').textContent = tp.length ? ('目前擷取對象 — '+tp.join('；')) : '目前尚未設定擷取對象';
  const td = await (await fetch('/api/target-messages')).json();
  document.getElementById('targetList').innerHTML = td.target ? (td.messages.slice().reverse().map(m=>'<div class="msg"><small>'+new Date(m.time).toLocaleTimeString()+'｜'+(m.chatName||'')+'</small><br>'+String(m.text).replace(/</g,'&lt;')+'</div>').join('') || '已設定，尚無訊息') : '尚未設定擷取對象';
}
window.estimate = async (i)=>{
  const m = window.__msgs[i]; if(!m) return;
  const r = await (await fetch('/api/estimate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:m.text})})).json();
  const box=document.getElementById('estResult');
  if(!r.ok){ box.textContent='試算失敗：'+r.error; return; }
  box.innerHTML='地址：'+r.address+'｜約 '+r.km+' km｜'+r.minutes+' 分鐘<br>喊單文字：<b>'+r.shout+'</b>（已帶入下方發送區，可改）<br>送出此喊單成功後，會自動開啟 Google 導航到上車點';
  window.__nav = { shout: r.shout, navUrl: r.navUrl };
  document.getElementById('sendText').value = r.shout;
  const sc=document.getElementById('sendChat'); if(m.chatMid) sc.value=m.chatMid;
};
document.getElementById('targetBtn').onclick = async ()=>{
  const sel=document.getElementById('fromSel');
  if(!sel.value){alert('先在上面選一位發訊者');return;}
  const name=sel.options[sel.selectedIndex].text;
  const r=await (await fetch('/api/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({targetFromMid:sel.value,targetFromName:name})})).json();
  alert(r.ok?('已設定指定人物：'+name):'設定失敗');
  refresh();
};
document.getElementById('targetChatBtn').onclick = async ()=>{
  const sel=document.getElementById('chatSel');
  if(!sel.value){alert('先在下面選一個聊天室');return;}
  const name=sel.options[sel.selectedIndex].text;
  const r=await (await fetch('/api/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({targetChatId:sel.value,targetChatName:name})})).json();
  alert(r.ok?('已設定指定群組：'+name):'設定失敗');
  refresh();
};
document.getElementById('originBtn').onclick = async ()=>{
  const originAddress=document.getElementById('originAddr').value.trim();
  const r=await (await fetch('/api/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({originAddress})})).json();
  alert(r.ok?'已儲存':'儲存失敗');
};
document.getElementById('sendBtn').onclick = async ()=>{
  const chatMid=document.getElementById('sendChat').value;
  const text=document.getElementById('sendText').value.trim();
  if(!chatMid||!text){alert('先選聊天室、輸入訊息');return;}
  if(!confirm('確定送出到這個聊天室？')) return;
  const r = await (await fetch('/api/send',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chatMid,text})})).json();
  document.getElementById('sendResult').textContent = r.ok ? '已送出' : ('失敗：'+r.error);
  if(r.ok && window.__nav && text===window.__nav.shout){ window.open(window.__nav.navUrl,'_blank'); window.__nav=null; }
  if(r.ok) document.getElementById('sendText').value='';
  refresh();
};
setInterval(refresh, 3000); refresh();
</script></body></html>`;

// ---- Test 3: fixed origin -> estimate driving time to an address in a message -> shout text
let config = { originAddress: "", targetFromMid: "", targetFromName: "", targetChatId: "", targetChatName: "" };
try { config = { ...config, ...JSON.parse(fs.readFileSync("./config.json", "utf8")) }; } catch {}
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
      if (!m.isMine) senders.set(m.fromMid, m.fromName || m.fromMid);
      chats.set(m.chatMid, m.chatName || m.chatMid);
    }
    return json({ senders: [...senders].map(([id, name]) => ({ id, name })), chats: [...chats].map(([id, name]) => ({ id, name })) });
  }
  if (url.pathname === "/api/messages") {
    const from = url.searchParams.get("from"), chat = url.searchParams.get("chat");
    return json(messages.filter(m => (!from || m.fromMid === from) && (!chat || m.chatMid === chat)));
  }
  if (url.pathname === "/api/target-messages") {
    if (!config.targetFromMid && !config.targetChatId) return json({ target: null, messages: [] });
    return json({ target: { mid: config.targetFromMid, name: config.targetFromName, chatId: config.targetChatId, chatName: config.targetChatName, label: [config.targetFromName, config.targetChatName].filter(Boolean).join(" ＋ ") }, messages: messages.filter(m => !m.isMine && isTarget(m)) });
  }
  if (url.pathname === "/fucktaxi") {
    if (!fs.existsSync("./fucktaxi.html")) { res.writeHead(404); res.end("fucktaxi.html not deployed"); return; }
    let html = fs.readFileSync("./fucktaxi.html", "utf8");
    const panel = `<script>(function(){var box=document.createElement('div');box.style.cssText='position:fixed;right:8px;bottom:8px;z-index:99999;width:min(92vw,380px);background:#111;color:#fff;border-radius:10px;padding:10px;font-family:sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.4)';box.innerHTML='<div style="display:flex;justify-content:space-between;align-items:center"><b>派單擷取（階段一）</b><button id="ftToggle" style="background:#06c755;color:#fff;border:0;border-radius:6px;padding:4px 10px">收合</button></div><div id="ftBody" style="max-height:40vh;overflow:auto;margin-top:6px;font-size:14px;white-space:pre-wrap">載入中…</div>';document.body.appendChild(box);var open=true;box.querySelector('#ftToggle').onclick=function(){open=!open;box.querySelector('#ftBody').style.display=open?'block':'none';this.textContent=open?'收合':'展開';};async function poll(){try{var d=await(await fetch('/api/target-messages')).json();var b=box.querySelector('#ftBody');if(!d.target){b.textContent='尚未設定擷取對象（到橋接頁設定指定人物或群組）';return;}b.innerHTML='<small>擷取對象：'+(d.target.label||d.target.name||d.target.chatName||'')+'｜共 '+d.messages.length+' 則</small>'+(d.messages.slice().reverse().map(function(m){return '<div style="border-top:1px solid #333;padding:6px 0"><small>'+new Date(m.time).toLocaleTimeString()+'｜'+(m.chatName||'')+'</small><br>'+String(m.text).replace(/</g,'&lt;')+'</div>';}).join('')||'<br>尚無訊息');}catch(e){}}setInterval(poll,3000);poll();})();</script>`;
    html = html.includes("</body>") ? html.replace("</body>", panel + "</body>") : html + panel;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(html); return;
  }
  if (url.pathname === "/api/config") {
    if (req.method === "POST") {
      let body = ""; req.on("data", c => body += c); req.on("end", () => {
        try { const b = JSON.parse(body); if ("originAddress" in b) config.originAddress = b.originAddress || ""; if ("targetFromMid" in b) config.targetFromMid = b.targetFromMid || ""; if ("targetFromName" in b) config.targetFromName = b.targetFromName || ""; if ("targetChatId" in b) config.targetChatId = b.targetChatId || ""; if ("targetChatName" in b) config.targetChatName = b.targetChatName || ""; fs.writeFileSync("./config.json", JSON.stringify(config)); return json({ ok: true }); }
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
