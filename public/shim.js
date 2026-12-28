/* การเข้าสู่ระบบ (Netlify Identity) และตัวเชื่อมแทน claude.ai สำหรับแอปผู้ช่วยวิทยานิพนธ์และระบบงานบัณฑิต */
(function () {
  const ID = "/.netlify/identity";
  const KEY = "gs-auth";
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || "null") } catch (e) { return null } };
  const save = t => { try { t ? localStorage.setItem(KEY, JSON.stringify(t)) : localStorage.removeItem(KEY) } catch (e) { } };
  const withExp = t => Object.assign({}, t, { expires_at: Date.now() + ((+t.expires_in || 3600) - 60) * 1000 });
  const TH = {
    "Invalid login credentials": "อีเมลหรือรหัสผ่านไม่ถูกต้อง",
    "No user found with that email, or password invalid.": "อีเมลหรือรหัสผ่านไม่ถูกต้อง",
    "Email not confirmed": "ยังไม่ได้ยืนยันอีเมล ตรวจกล่องจดหมายแล้วกดลิงก์ยืนยันก่อน",
    "A user with this email address has already been registered": "อีเมลนี้สมัครไว้แล้ว ให้เข้าสู่ระบบ หรือกดลืมรหัสผ่าน",
    "User not found": "ไม่พบบัญชีนี้",
    "Signups not allowed for this instance": "ยังไม่เปิดรับสมัคร ติดต่องานบัณฑิตศึกษา"
  };
  const thErr = m => { m = String(m || ""); for (const k in TH) if (m.indexOf(k) >= 0) return TH[k]; if (/expired|invalid.*token/i.test(m)) return "ลิงก์หมดอายุหรือใช้ไปแล้ว ขอลิงก์ใหม่อีกครั้ง"; if (/password.*(short|least)/i.test(m)) return "รหัสผ่านสั้นเกินไป (อย่างน้อย 8 ตัวอักษร)"; return m || "ไม่สำเร็จ ลองใหม่อีกครั้ง" };
  async function call(path, opt) {
    const r = await fetch(ID + path, opt);
    let j = null; try { j = await r.json() } catch (e) { }
    if (!r.ok) throw new Error(thErr(j && (j.error_description || j.msg || j.message || j.error)));
    return j;
  }
  const form = o => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
  const json = (m, o, tok) => ({ method: m, headers: Object.assign({ "Content-Type": "application/json" }, tok ? { Authorization: "Bearer " + tok } : {}), body: JSON.stringify(o) });

  let refreshing = null;
  async function token() {
    const t = load();
    if (!t) return null;
    if (Date.now() < t.expires_at) return t.access_token;
    if (!refreshing) refreshing = call("/token", form({ grant_type: "refresh_token", refresh_token: t.refresh_token }))
      .then(n => { save(withExp(n)); return n.access_token })
      .catch(() => { save(null); return null })
      .finally(() => { refreshing = null });
    return refreshing;
  }
  async function api(path, opt) {
    const tok = await token();
    if (!tok) throw Object.assign(new Error("กรุณาเข้าสู่ระบบ"), { status: 401 });
    const o = Object.assign({}, opt || {});
    o.headers = Object.assign({ Authorization: "Bearer " + tok }, o.body ? { "Content-Type": "application/json" } : {}, o.headers || {});
    if (o.body && typeof o.body !== "string") o.body = JSON.stringify(o.body);
    const r = await fetch("/api/" + path, o);
    const ct = r.headers.get("content-type") || "";
    const out = ct.indexOf("json") >= 0 ? await r.json().catch(() => ({})) : await r.text();
    if (!r.ok) throw Object.assign(new Error((out && out.error) || "ระบบขัดข้อง"), { status: r.status });
    return out;
  }

  const GS = window.GS = {
    token, api, thErr,
    loggedIn: () => !!load(),
    async login(email, password) { save(withExp(await call("/token", form({ grant_type: "password", username: email, password })))) },
    async signup(email, password, data) { return call("/signup", json("POST", { email, password, data })) },
    async verify(tok, type) { const t = await call("/verify", json("POST", { token: tok, type })); if (t && t.access_token) save(withExp(t)); return t },
    async recover(email) { return call("/recover", json("POST", { email })) },
    async setPassword(password) { const tok = await token(); return call("/user", json("PUT", { password }, tok)) },
    async settings() { try { return await call("/settings", { method: "GET" }) } catch (e) { return {} } },
    google(back) { location.href = ID + "/authorize?provider=google&redirect_to=" + encodeURIComponent(back || location.origin + "/") },
    fromHash() {
      const h = new URLSearchParams(location.hash.replace(/^#/, ""));
      if (h.get("access_token")) { save(withExp({ access_token: h.get("access_token"), refresh_token: h.get("refresh_token"), expires_in: h.get("expires_in") })); history.replaceState(null, "", location.pathname); return { kind: "login" } }
      for (const k of ["confirmation_token", "recovery_token", "invite_token", "email_change_token"]) if (h.get(k)) { history.replaceState(null, "", location.pathname); return { kind: k, token: h.get(k) } }
      if (h.get("error_description") || h.get("error")) { history.replaceState(null, "", location.pathname); return { kind: "error", msg: thErr(h.get("error_description") || h.get("error")) } }
      return null;
    },
    async logout() { const tok = await token().catch(() => null); if (tok) fetch(ID + "/logout", { method: "POST", headers: { Authorization: "Bearer " + tok } }).catch(() => { }); save(null); location.href = "/" },
    me: () => api("me"),
    /* ข้อความเตือนเรื่องสำรองข้อมูล: ล้มเหลว หรือไม่ได้สำรองเกิน 8 วัน (ปกติสำรองทุกวันอาทิตย์) */
    bkWarn(b) {
      if (/pilot/i.test(location.hostname)) return "";
      if (!b || !b.at) return "ระบบยังไม่เคยสำรองข้อมูล เชื่อม Apps Script แล้วกด สำรองลง Drive ตอนนี้";
      const when = new Date(b.at).toLocaleString("th-TH");
      if (!b.ok) return `สำรองข้อมูลไม่สำเร็จ (${when}): ${b.msg || ""}`;
      if (Date.now() - Date.parse(b.at) > 8 * 864e5) return `ระบบไม่ได้สำรองข้อมูลมาเกิน 8 วันแล้ว (ล่าสุด ${when})`;
      return "";
    }
  };

  /* ---------- หน้าแอป: แทนที่ claude.use ---------- */
  const tag = document.currentScript;
  const APP = tag && tag.dataset.app;
  if (!APP) return;
  if (APP === "grad") { try { sessionStorage.setItem("grad2-ok-staff", "1") } catch (e) { } }
  const PILOT = /pilot/i.test(location.hostname);

  const READY = (async () => {
    if (!GS.loggedIn()) { location.replace("/"); return new Promise(() => { }) }
    let me;
    try { me = await GS.me() } catch (e) { location.replace("/"); return new Promise(() => { }) }
    const want = APP === "grad" ? "staff" : "student";
    if (me.status !== "approved" || me.role !== want) { location.replace("/"); return new Promise(() => { }) }
    bar(me);
    window.__GSME = { code: me.code || "", role: me.role };
    if (APP === "grad") api("backup").then(b => { const w = GS.bkWarn(b); if (!w) return; const d = document.createElement("div"); d.id = "gsbk"; d.setAttribute("role", "alert"); d.style.cssText = "background:#b3261e;color:#fff;font:14px Sarabun,system-ui,sans-serif;padding:6px 14px"; d.innerHTML = `⚠ ${esc(w)} <a href="/#bkc" style="color:#ffd76a">ไปที่กล่องสำรองข้อมูล</a>`; const bb = document.getElementById("gsbar"); bb ? bb.after(d) : document.body.prepend(d) }).catch(() => { });
    if (APP === "stu") { try { window.__SIGPUB = (await api("sigpub")).pk } catch (e) { } }
    return me;
  })();

  function bar(me) {
    const b = document.createElement("div");
    b.id = "gsbar";
    b.style.cssText = "background:#0b3d2a;color:#e6f2ec;font:14px Sarabun,system-ui,sans-serif;padding:6px 14px;display:flex;gap:12px;align-items:center;flex-wrap:wrap";
    const nm = `${me.prefix || ""}${me.first || ""} ${me.last || ""}`.trim() || me.email;
    b.innerHTML = `<span>👤 ${esc(nm)} <span style="opacity:.75">(${esc(me.email)})</span></span><span style="margin-left:auto"></span>${me.role === "staff" ? `<a href="/" style="color:#ffd76a">จัดการสมาชิก</a>` : ""}<button type="button" style="background:#ffd76a;color:#0b3d2a;border:0;border-radius:6px;padding:3px 10px;font:inherit;cursor:pointer">ออกจากระบบ</button>`;
    b.querySelector("button").onclick = () => GS.logout();
    if (PILOT) b.insertAdjacentHTML("afterbegin", `<span style="background:#ffd76a;color:#0b3d2a;border-radius:6px;padding:1px 8px;font-weight:600">เว็บทดลองใช้</span>`);
    document.body.prepend(b);
    if (PILOT) fbButton();
  }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])) }
  function note(msg, bad) {
    let n = document.getElementById("gsnote");
    if (!n) { n = document.createElement("div"); n.id = "gsnote"; n.setAttribute("role", "status"); n.style.cssText = "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:9999;padding:10px 18px;border-radius:10px;font:15px Sarabun,system-ui,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.2)"; document.body.appendChild(n) }
    n.textContent = msg; n.style.background = bad ? "#b3261e" : "#0b3d2a"; n.style.color = "#fff"; n.hidden = false;
    clearTimeout(note.t); note.t = setTimeout(() => { n.hidden = true }, 4500);
  }

  /* ฐานข้อมูล: รูปแบบเดียวกับ claude.ai (doc/collection) แต่เก็บบน Netlify */
  const dbCall = (op, path, data) => api("db", { method: "POST", body: { op, app: APP, path, data } });
  const subs = new Set();
  const fire = () => subs.forEach(f => { try { f() } catch (e) { } });
  const snap = (path, r) => ({ id: path.split("/").pop(), exists: !!r.exists, data: () => r.data, metadata: { fromCache: false } });
  function docRef(path) {
    return {
      id: path.split("/").pop(), path,
      get: async () => snap(path, await dbCall("get", path)),
      set: async d => { await dbCall("set", path, JSON.parse(JSON.stringify(d))); setTimeout(fire, 5) },
      delete: async () => { await dbCall("delete", path); setTimeout(fire, 5) },
      onSnapshot: (next, onErr) => { const f = () => dbCall("get", path).then(r => next(snap(path, r))).catch(e => onErr && onErr(e)); subs.add(f); f(); return () => subs.delete(f) },
      collection: c => colRef(path + "/" + c)
    };
  }
  function colRef(path) {
    const q = async () => { const r = await dbCall("list", path); return { docs: (r.docs || []).map(d => snap(path + "/" + d.id, { exists: true, data: d.data })), size: (r.docs || []).length, empty: !(r.docs || []).length } };
    return { path, doc: id => docRef(path + "/" + id), get: q, onSnapshot: (next, onErr) => { const f = () => q().then(next).catch(e => onErr && onErr(e)); subs.add(f); f(); return () => subs.delete(f) } };
  }
  const DB = { doc: docRef, collection: colRef };

  const DL = {
    save: async ({ filename, data }) => {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const u = URL.createObjectURL(blob), a = document.createElement("a");
      a.href = u; a.download = filename || "file"; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(u), 4000);
    }
  };

  /* ระบบงานบัณฑิต: แทนการอ่าน Google Sheet ด้วยข้อมูลจากฐานข้อมูลกลาง */
  const PET_SHEET = "1dxvbl8jgcSLggJx7rO6fkXJptM8wQwtCoG6pAWbh4t0";
  const MCP = {
    callTool: async (server, tool, args) => {
      args = args || {};
      if (tool === "download_file_content" || tool === "read_file_content") {
        const text = args.fileId === PET_SHEET ? await api("sheet?id=" + PET_SHEET) : await api("reports.csv");
        return { content: [{ type: "text", text }] };
      }
      if (tool === "send_message" || tool === "create_draft") {
        const r = await api("mail", { method: "POST", body: { tool, to: args.to, subject: args.subject, body: args.body } });
        return { content: [{ type: "text", text: r.web ? "ส่งเข้ากล่องข้อความในเว็บแล้ว" : "ส่งแล้ว" }] };
      }
      throw Object.assign(new Error("เครื่องมือนี้ไม่มีในเว็บ"), { code: "not_available" });
    }
  };
  /* นักศึกษา: กล่องข้อความจากงานบัณฑิต (แทน Gmail) */
  let BOX = null;
  const STU_MCP = {
    callTool: async (server, tool, args) => {
      if (tool === "search_threads") { BOX = (await api("inbox")).msgs || []; return { threads: BOX.map(m => ({ id: m.id })) } }
      if (tool === "get_thread") { const m = (BOX || []).find(x => x.id === (args || {}).threadId); return { messages: m ? [{ subject: m.subject, plaintextBody: m.body }] : [] } }
      throw Object.assign(new Error("เครื่องมือนี้ไม่มีในเว็บ"), { code: "not_available" });
    }
  };

  /* ผู้ช่วย AI: ส่งคำสั่งให้ Claude (claude.ai หรือ Claude in Chrome) แล้ววางคำตอบกลับ */
  function relay(prompt, wantJson, signal) {
    return new Promise((resolve, reject) => {
      const full = wantJson ? prompt + "\n\nตอบกลับเป็น JSON ตามรูปแบบที่กำหนดเท่านั้น ไม่ต้องมีคำอธิบายหรือ ``` ครอบ" : prompt;
      const ov = document.createElement("div");
      ov.id = "gsAI"; ov.setAttribute("role", "dialog"); ov.setAttribute("aria-modal", "true"); ov.setAttribute("aria-label", "ส่งคำสั่งให้ Claude");
      ov.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:10000;display:flex;align-items:center;justify-content:center;padding:12px;font:15px/1.6 Sarabun,system-ui,sans-serif";
      const short = full.length < 6000;
      ov.innerHTML = `<div style="background:#fff;border-radius:14px;max-width:760px;width:100%;max-height:94vh;overflow:auto;padding:18px;color:#1d2b24">
<h2 style="margin:0 0 6px;font:600 19px Prompt,Sarabun,sans-serif;color:#0b3d2a">🤖 ส่งคำสั่งให้ Claude</h2>
<ol style="margin:0 0 8px 18px;padding:0"><li>กด <b>คัดลอกคำสั่ง</b> แล้ววางในแชท Claude (claude.ai ใช้บัญชีฟรีได้)${short ? ` หรือกด <b>เปิด Claude พร้อมคำสั่ง</b>` : ""}</li><li>คัดลอกคำตอบของ Claude ทั้งหมด มาวางในช่อง <b>คำตอบของ Claude</b> แล้วกด <b>ใช้คำตอบนี้</b></li><li>ถ้าใช้ <b>Claude in Chrome</b>: สั่งว่า “ทำตามคำสั่งในกล่องคำสั่งบนหน้านี้ แล้ววางคำตอบลงช่องคำตอบของ Claude” จากนั้นกด ใช้คำตอบนี้ เอง</li></ol>
<label for="gsPrompt" style="font-weight:600">คำสั่ง</label><textarea id="gsPrompt" readonly style="width:100%;height:150px;font:13px/1.5 monospace;border:1px solid #d7e3dc;border-radius:8px;padding:8px"></textarea>
<div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0"><button type="button" id="gsCopy" style="font:inherit;font-weight:600;padding:7px 14px;border-radius:8px;border:1px solid #0b6b3a;background:#0b6b3a;color:#fff;cursor:pointer">คัดลอกคำสั่ง</button>${short ? `<a id="gsOpen" target="_blank" rel="noopener" style="font-weight:600;padding:7px 14px;border-radius:8px;border:1px solid #d7e3dc;color:#0b6b3a;text-decoration:none">เปิด Claude พร้อมคำสั่ง ↗</a>` : `<a href="https://claude.ai/new" target="_blank" rel="noopener" style="font-weight:600;padding:7px 14px;border-radius:8px;border:1px solid #d7e3dc;color:#0b6b3a;text-decoration:none">เปิด Claude ↗</a>`}</div>
<label for="gsAnswer" style="font-weight:600">คำตอบของ Claude</label><textarea id="gsAnswer" style="width:100%;height:150px;font:14px/1.5 Sarabun,sans-serif;border:1px solid #d7e3dc;border-radius:8px;padding:8px" placeholder="วางคำตอบของ Claude ที่นี่"></textarea>
<div id="gsErr" style="color:#b3261e;min-height:1.2em"></div>
<p style="color:#5b6e65;font-size:13px;margin:4px 0">ห้ามใส่ข้อมูลส่วนบุคคลของผู้เข้าร่วมวิจัยในแชท · AI ช่วยคิดและตรวจ เนื้อหาวิทยานิพนธ์ต้องเป็นของคุณ · ตรวจแหล่งอ้างอิงจริงทุกครั้ง</p>
<div style="display:flex;gap:8px;justify-content:flex-end"><button type="button" id="gsCancel" style="font:inherit;padding:7px 14px;border-radius:8px;border:1px solid #d7e3dc;background:#fff;cursor:pointer">ยกเลิก</button><button type="button" id="gsUse" style="font:inherit;font-weight:600;padding:7px 14px;border-radius:8px;border:1px solid #e9c14f;background:#ffd76a;color:#0b3d2a;cursor:pointer">ใช้คำตอบนี้</button></div></div>`;
      document.body.appendChild(ov);
      const $q = id => ov.querySelector("#" + id);
      $q("gsPrompt").value = full;
      if ($q("gsOpen")) $q("gsOpen").href = "https://claude.ai/new?q=" + encodeURIComponent(full);
      const done = (fn, v) => { ov.remove(); document.removeEventListener("keydown", esc); fn(v) };
      const esc = e => { if (e.key === "Escape") done(reject, Object.assign(new Error("ยกเลิกแล้ว"), { name: "AbortError" })) };
      document.addEventListener("keydown", esc);
      if (signal) signal.addEventListener("abort", () => { if (ov.isConnected) done(reject, Object.assign(new Error("ยกเลิกแล้ว"), { name: "AbortError" })) });
      $q("gsCopy").onclick = async () => { try { await navigator.clipboard.writeText(full) } catch (e) { $q("gsPrompt").select(); document.execCommand("copy") } $q("gsCopy").textContent = "คัดลอกแล้ว ✓" };
      $q("gsCancel").onclick = () => done(reject, Object.assign(new Error("ยกเลิกแล้ว"), { name: "AbortError" }));
      $q("gsUse").onclick = () => {
        const t = $q("gsAnswer").value.trim();
        if (!t) { $q("gsErr").textContent = "วางคำตอบของ Claude ก่อน"; return }
        if (!wantJson) return done(resolve, { text: t, sources: [] });
        const m = t.replace(/```(?:json)?/gi, "").match(/[\[{][\s\S]*[\]}]/);
        try { done(resolve, JSON.parse(m ? m[0] : t)) } catch (e) { $q("gsErr").textContent = "คำตอบไม่ใช่ JSON ที่อ่านได้ ให้ขอ Claude ตอบใหม่เป็น JSON เท่านั้น แล้ววางอีกครั้ง" }
      };
      setTimeout(() => $q("gsCopy").focus(), 50);
    });
  }
  const SAMPLE = Object.assign(async (messages, opts) => {
    const L = Array.isArray(messages) ? messages : [{ role: "user", content: String(messages) }];
    const txt = L.length === 1 ? String(L[0].content) : L.map((m, i) => i === L.length - 1 ? `คำถามล่าสุดของนักศึกษา:\n${m.content}` : `${m.role === "user" ? "นักศึกษา" : "ผู้ช่วย"}: ${m.content}`).join("\n\n");
    return relay(txt, false, opts && opts.signal);
  }, {
    json: (prompt, opts) => relay(String(prompt), true, opts && opts.signal),
    limits: async () => ({ webSearch: true })
  });

  window.claude = {
    use: async n => {
      await READY;
      if (n === "db") return DB;
      if (n === "user") return { id: async () => APP === "grad" ? "staff" : "u_" + (await READY).id, isOwner: async () => true };
      if (n === "downloads") return DL;
      if (n === "mcp") return APP === "grad" ? MCP : STU_MCP;
      if (n === "sample") return SAMPLE;
      return null;
    }
  };

  /* ระบบงานบัณฑิต: ปุ่มออกจากระบบในเมนู → ออกจากบัญชีของเว็บ */
  if (APP === "grad") document.addEventListener("click", e => {
    const b = e.target.closest && e.target.closest("#logout");
    if (!b) return;
    e.preventDefault(); e.stopImmediatePropagation(); GS.logout();
  }, true);


  /* ทดลองใช้: ปุ่มแจ้งปัญหา และกันการยื่นคำร้องจริง */
  function fbButton() {
    const f = document.createElement("button");
    f.type = "button"; f.textContent = "🐞 แจ้งปัญหา / ข้อเสนอแนะ";
    f.style.cssText = "position:fixed;right:14px;bottom:14px;z-index:9998;background:#0b3d2a;color:#fff;border:0;border-radius:22px;padding:9px 16px;font:600 14px Sarabun,system-ui,sans-serif;box-shadow:0 3px 12px rgba(0,0,0,.25);cursor:pointer";
    f.onclick = () => {
      const ov = document.createElement("div");
      ov.setAttribute("role", "dialog"); ov.setAttribute("aria-modal", "true");
      ov.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:10001;display:flex;align-items:center;justify-content:center;padding:12px;font:15px/1.6 Sarabun,system-ui,sans-serif";
      ov.innerHTML = `<div style="background:#fff;border-radius:14px;max-width:520px;width:100%;padding:18px"><h2 style="margin:0 0 8px;font:600 18px Prompt,Sarabun,sans-serif;color:#0b3d2a">แจ้งปัญหา / ข้อเสนอแนะ</h2>
<label for="fbK" style="font-weight:600">ประเภท</label><select id="fbK" style="width:100%;font:inherit;padding:7px;border:1px solid #d7e3dc;border-radius:8px"><option>ใช้งานไม่ได้/ผิดพลาด</option><option>ใช้ยาก/ไม่เข้าใจ</option><option>ผู้ช่วย AI</option><option>ข้อเสนอแนะ</option></select>
<label for="fbT" style="font-weight:600;display:block;margin-top:8px">รายละเอียด (ทำอะไรอยู่ เกิดอะไรขึ้น)</label><textarea id="fbT" style="width:100%;height:120px;font:inherit;border:1px solid #d7e3dc;border-radius:8px;padding:8px"></textarea>
<div id="fbE" style="color:#b3261e;min-height:1.2em"></div><div style="display:flex;gap:8px;justify-content:flex-end"><button type="button" id="fbX" style="font:inherit;padding:7px 14px;border-radius:8px;border:1px solid #d7e3dc;background:#fff;cursor:pointer">ยกเลิก</button><button type="button" id="fbS" style="font:inherit;font-weight:600;padding:7px 14px;border-radius:8px;border:0;background:#0b6b3a;color:#fff;cursor:pointer">ส่ง</button></div></div>`;
      document.body.appendChild(ov);
      ov.querySelector("#fbX").onclick = () => ov.remove();
      ov.querySelector("#fbS").onclick = async () => {
        try { await api("feedback", { method: "POST", body: { text: ov.querySelector("#fbT").value, kind: ov.querySelector("#fbK").value, page: APP + (location.hash || "") } }); ov.remove(); note("ส่งแล้ว ขอบคุณที่ช่วยปรับปรุงระบบ") }
        catch (e) { ov.querySelector("#fbE").textContent = e.message }
      };
      setTimeout(() => ov.querySelector("#fbT").focus(), 50);
    };
    document.body.appendChild(f);
  }
  if (PILOT) document.addEventListener("click", e => {
    const a = e.target.closest && e.target.closest("a[href]");
    if (!a || a.href.indexOf("https://docs.google.com/forms/") !== 0 || a.href.indexOf("1FAIpQLSctqgRFXsctLMZdyXfjPuOwZDFmzu75z6r0RCx-vxTx_iA7cQ") >= 0) return;
    e.preventDefault(); e.stopImmediatePropagation();
    note("เว็บทดลองใช้: ไม่ต้องยื่นคำร้องหรือแบบฟอร์มจริง");
  }, true);
  /* นักศึกษา: ปุ่มส่งรายงาน (เดิมเปิด Google Form) → ส่งเข้าฐานข้อมูลกลางโดยตรง */
  const FORM = "https://docs.google.com/forms/d/e/1FAIpQLSctqgRFXsctLMZdyXfjPuOwZDFmzu75z6r0RCx-vxTx_iA7cQ/viewform";
  const FE = { 1533529466: "code", 295168535: "prefix", 484241585: "first", 2008114866: "last", 286447160: "cohort", 205872777: "phone", 1848394784: "email", 1585339835: "type", 1610798711: "note", 439789795: "data" };
  if (APP === "stu") document.addEventListener("click", e => {
    const a = e.target.closest && e.target.closest("a[href]");
    if (!a || a.href.indexOf(FORM) !== 0) return;
    e.preventDefault();
    const u = new URL(a.href), fields = {};
    u.searchParams.forEach((v, k) => { const m = /^entry\.(\d+)$/.exec(k); if (m && FE[m[1]]) fields[FE[m[1]]] = v });
    note("กำลังส่งรายงานถึงงานบัณฑิต…");
    api("report", { method: "POST", body: { fields } }).then(() => note("ส่งรายงานถึงงานบัณฑิตแล้ว")).catch(er => note("ส่งไม่สำเร็จ: " + er.message, true));
  }, true);
})();
