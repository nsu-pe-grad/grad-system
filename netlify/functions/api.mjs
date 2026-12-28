/* API ระบบบัณฑิตศึกษา: สมาชิก ฐานข้อมูล รายงานความก้าวหน้า
   ทุกคำขอต้องมี Authorization: Bearer <token ของ Netlify Identity> */
import { getStore } from "@netlify/blobs";
import { randomBytes, generateKeyPairSync } from "node:crypto";
import { dumpAll, restoreAll, backupToDrive, backupFailed } from "../lib/backup.mjs";
import { audit, auditApi } from "../lib/audit.mjs";

let PILOT = false;
const ADMINS = () => String(process.env.ADMIN_EMAILS || "med.spb01@gmail.com").toLowerCase().split(/[,\s]+/).filter(Boolean);
const store = n => getStore({ name: n, consistency: "strong" });
const J = (code, body, extra) => ({ statusCode: code, headers: Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, extra || {}), body: JSON.stringify(body) });
const err = (code, msg) => J(code, { error: msg });
const PATH_OK = /^[A-Za-z0-9_\-ก-๙.]+(\/[A-Za-z0-9_\-ก-๙.]+)*$/;
const MAX_DOC = 2 * 1024 * 1024;
const clip = (v, n) => String(v == null ? "" : v).slice(0, n);
const CODE_RE = /^[A-Z0-9]{5,20}$/;

async function meOf(user) {
  const users = store("users");
  const id = user.sub;
  let rec = await users.get(id, { type: "json" });
  const email = String(user.email || "").toLowerCase();
  const isAdmin = ADMINS().includes(email);
  if (!rec) {
    const m = user.user_metadata || {};
    rec = {
      id, email,
      prefix: clip(m.prefix, 40), first: clip(m.first || m.full_name, 80), last: clip(m.last, 80),
      code: CODE_RE.test(String(m.code || "").toUpperCase()) ? String(m.code).toUpperCase() : "",
      phone: clip(m.phone, 20), group: /^[1-9]$/.test(String(m.group || "")) ? String(m.group) : "",
      role: isAdmin ? "staff" : "student",
      status: isAdmin ? "approved" : "pending",
      at: new Date().toISOString()
    };
    await users.setJSON(id, rec);
  } else if (isAdmin && (rec.role !== "staff" || rec.status !== "approved")) {
    rec.role = "staff"; rec.status = "approved"; await users.setJSON(id, rec);
  }
  if (rec.email !== email && email) { rec.email = email; await users.setJSON(id, rec); }
  rec.admin = isAdmin;
  return rec;
}

/* แปลงเส้นทางของแอปเป็นคีย์ในที่เก็บ แยกพื้นที่นักศึกษาแต่ละคน กับพื้นที่งานบัณฑิต */
function keyFor(app, me, path) {
  if (!PATH_OK.test(path) || path.length > 300) return null;
  if (app === "stu") return me.status === "approved" && me.role === "student" ? `s/${me.id}/${path}` : null;
  if (app === "grad") return me.role === "staff" && me.status === "approved" ? `g/${path}` : null;
  return null;
}
const depth = k => k.split("/").length;

async function dbOp(body, me) {
  const db = store("db");
  const { op, app, path } = body || {};
  const key = keyFor(app, me, String(path || ""));
  if (!key) return err(403, "ไม่มีสิทธิ์เข้าถึงข้อมูลนี้");
  if (op === "get") {
    if (key === "g/data/users/staff/sig") { const d = await ensureSig(); return J(200, { exists: true, data: { sk: d.sk } }) }
    const d = await db.get(key, { type: "json" });
    return J(200, { exists: d != null, data: d == null ? null : d });
  }
  if (op === "set") {
    const s = JSON.stringify(body.data == null ? null : body.data);
    if (s.length > MAX_DOC) return err(413, "ข้อมูลใหญ่เกินไป");
    await db.set(key, s);
    if (app === "grad") await audit(me, "แก้ข้อมูล", path, "", true);
    return J(200, { ok: true });
  }
  if (op === "delete") { await db.delete(key); if (app === "grad") await audit(me, "ลบข้อมูล", path); return J(200, { ok: true }); }
  if (op === "list") {
    const pre = key + "/";
    const { blobs } = await db.list({ prefix: pre });
    const keys = blobs.map(b => b.key).filter(k => depth(k) === depth(key) + 1).slice(0, 2000);
    const docs = await Promise.all(keys.map(async k => ({ id: k.split("/").pop(), data: await db.get(k, { type: "json" }) })));
    return J(200, { docs: docs.filter(d => d.data != null) });
  }
  return err(400, "คำสั่งไม่ถูกต้อง");
}

/* รายงานความก้าวหน้า: นักศึกษาส่ง → งานบัณฑิตอ่านเป็น CSV รูปแบบเดียวกับ Google Form เดิม */
const REP_COLS = ["code", "prefix", "first", "last", "cohort", "phone", "email", "type", "note", "data"];
const REP_HEAD = ["ประทับเวลา", "ที่อยู่อีเมล", "รหัสนักศึกษา", "คำนำหน้า", "ชื่อ", "นามสกุล", "รุ่น", "โทรศัพท์", "อีเมล", "ประเภทงาน", "ข้อความถึงงานบัณฑิต", "ข้อมูลความก้าวหน้า", "ไฟล์แนบ"];
function tsTH(d) {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Bangkok", year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(d);
  const g = t => p.find(x => x.type === t).value;
  return `${+g("day")}/${+g("month")}/${g("year")}, ${g("hour")}:${g("minute")}:${g("second")}`;
}
const csvCell = v => { const s = String(v == null ? "" : v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

async function postReport(body, me) {
  if (me.role !== "student" || me.status !== "approved") return err(403, "ส่งรายงานได้เฉพาะนักศึกษาที่ได้รับอนุมัติ");
  const f = (body && body.fields) || {};
  const r = {};
  REP_COLS.forEach(k => { r[k] = clip(f[k], k === "data" ? 20000 : k === "note" ? 2000 : 300); });
  if (me.code) r.code = me.code;
  if (PILOT && me.group) r.cohort = me.group;
  if (!r.code) return err(400, "ยังไม่มีรหัสนักศึกษา");
  r.uid = me.id; r.acct = me.email; r.at = new Date().toISOString();
  await store("reports").setJSON(`${r.at}_${me.id}`, r);
  return J(200, { ok: true, at: r.at });
}
async function reportsCsv(me) {
  if (me.role !== "staff") return err(403, "เฉพาะงานบัณฑิต");
  const st = store("reports");
  const { blobs } = await st.list();
  const rows = await Promise.all(blobs.map(b => st.get(b.key, { type: "json" })));
  const L = rows.filter(Boolean).sort((a, b) => a.at.localeCompare(b.at));
  let old = [];
  try { if ((await mailCfg()).url) old = sheetToRep((await gas("sheet", { id: OLD_REP })).rows) } catch (e) { console.error("old sheet", e.message) }
  const out = [REP_HEAD.join(",")].concat(old.map(r => r.map(csvCell).join(","))).concat(L.map(r => [tsTH(new Date(r.at)), r.acct, r.code, r.prefix, r.first, r.last, r.cohort, r.phone, r.email, r.type, r.note, r.data, ""].map(csvCell).join(",")));
  return { statusCode: 200, headers: { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "no-store" }, body: out.join("\n") };
}

/* สมาชิก: งานบัณฑิตดู อนุมัติ ปฏิเสธ หรือกำหนดเป็นเจ้าหน้าที่ */
async function listUsers(me) {
  if (me.role !== "staff") return err(403, "เฉพาะงานบัณฑิต");
  const users = store("users");
  const { blobs } = await users.list();
  const L = (await Promise.all(blobs.map(b => users.get(b.key, { type: "json" })))).filter(Boolean);
  const db = store("db");
  let reg = [];
  try {
    const { blobs: sb } = await db.list({ prefix: "g/stu/" });
    const docs = await Promise.all(sb.filter(b => depth(b.key) === 3).map(b => db.get(b.key, { type: "json" })));
    reg = docs.filter(Boolean).map(s => ({ code: String(s.code || "").toUpperCase(), name: `${s.prefix || ""}${s.first || ""} ${s.last || ""}`.trim() })).filter(x => x.code);
  } catch (e) { }
  return J(200, { users: L.sort((a, b) => String(b.at).localeCompare(String(a.at))), reg, admins: ADMINS() });
}
async function setUser(body, me) {
  if (me.role !== "staff") return err(403, "เฉพาะงานบัณฑิต");
  const users = store("users");
  const rec = await users.get(String(body.id || ""), { type: "json" });
  if (!rec) return err(404, "ไม่พบสมาชิก");
  if (ADMINS().includes(rec.email)) return err(400, "บัญชีผู้ดูแลหลักแก้ไขไม่ได้");
  const a = body.action;
  if (a === "approve") rec.status = "approved";
  else if (a === "reject") rec.status = "rejected";
  else if (a === "pending") rec.status = "pending";
  else if (a === "staff") { if (!me.admin) return err(403, "เฉพาะผู้ดูแลหลัก"); rec.role = "staff"; rec.status = "approved"; }
  else if (a === "student") { if (!me.admin) return err(403, "เฉพาะผู้ดูแลหลัก"); rec.role = "student"; }
  else return err(400, "คำสั่งไม่ถูกต้อง");
  if (body.code !== undefined) { const c = String(body.code).toUpperCase().replace(/\s/g, ""); if (c && !CODE_RE.test(c)) return err(400, "รหัสนักศึกษาไม่ถูกต้อง"); rec.code = c; }
  rec.by = me.email; rec.byAt = new Date().toISOString();
  await users.setJSON(rec.id, rec);
  await audit(me, { approve: "อนุมัติสมาชิก", reject: "ไม่อนุมัติสมาชิก", pending: "ตั้งสมาชิกเป็นรออนุมัติ", staff: "ตั้งเป็นเจ้าหน้าที่", student: "ตั้งเป็นนักศึกษา" }[a], rec.email, rec.code ? "รหัส " + rec.code : "");
  if (a === "approve" && body.origin) {
    const nm = `${rec.prefix || ""}${rec.first || ""} ${rec.last || ""}`.trim();
    try { await gas("send", { to: [rec.email], subject: "บัญชีระบบบัณฑิตศึกษาได้รับอนุมัติแล้ว", body: `เรียน ${nm}\n\nงานบัณฑิตศึกษาอนุมัติบัญชีของคุณแล้ว เข้าใช้งานผู้ช่วยวิทยานิพนธ์ได้ที่ ${String(body.origin).slice(0, 80)}\n\nงานบัณฑิตศึกษา คณะพลศึกษา มหาวิทยาลัยการกีฬาแห่งชาติ วิทยาเขตสุพรรณบุรี` }) } catch (e) { }
  }
  return J(200, { ok: true, user: rec });
}
async function updateMe(body, me) {
  const users = store("users");
  const rec = await users.get(me.id, { type: "json" });
  ["prefix", "first", "last", "phone"].forEach(k => { if (body[k] !== undefined) rec[k] = clip(body[k], k === "phone" ? 20 : 80); });
  if (body.group !== undefined && /^[1-9]?$/.test(String(body.group))) rec.group = String(body.group);
  if (body.code !== undefined && rec.status !== "approved") {
    const c = String(body.code).toUpperCase().replace(/\s/g, "");
    if (c && !CODE_RE.test(c)) return err(400, "รหัสนักศึกษาไม่ถูกต้อง");
    rec.code = c;
  }
  if (rec.status === "rejected" && body.again) rec.status = "pending";
  await users.setJSON(me.id, rec);
  return J(200, Object.assign(rec, { admin: me.admin }));
}


/* ---------- อีเมลผ่าน Google Apps Script ของบัญชีงานบัณฑิต ---------- */
const PET_SHEET = "1dxvbl8jgcSLggJx7rO6fkXJptM8wQwtCoG6pAWbh4t0", OLD_REP = "1BN6NuoOzTmsyIuCJoLtabjIHB90QQxywvrrmekC4jSs";
const AUTO_SUB = "อัปเดตจากงานบัณฑิตศึกษา คณะพลศึกษา";
const mailCfg = async () => (await store("config").get("mail", { type: "json" })) || {};
async function gas(action, extra) {
  const c = await mailCfg();
  if (!c.url || !c.secret) throw Object.assign(new Error("ยังไม่ได้ตั้งค่าการส่งอีเมล (Apps Script) ในหน้าจัดการสมาชิก"), { code: "no_mail" });
  const r = await fetch(c.url, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(Object.assign({ secret: c.secret, action }, extra || {})), redirect: "follow" });
  const t = await r.text();
  let j; try { j = JSON.parse(t) } catch (e) { throw new Error("Apps Script ตอบกลับไม่ถูกต้อง ตรวจว่า Deploy เป็น Web app และตั้ง Who has access เป็น Anyone") }
  if (j.error) throw new Error("Apps Script: " + j.error);
  return j;
}
const rowsCsv = rows => rows.map(r => r.map(csvCell).join(",")).join("\n");
function sheetToRep(rows) {
  if (!rows || rows.length < 2) return [];
  const H = rows[0].map(h => String(h).trim()), col = re => H.findIndex(h => re.test(h));
  const ix = [col(/ประทับเวลา|timestamp/i), col(/ที่อยู่อีเมล|email address/i), col(/รหัส/), col(/คำนำหน้า/), col(/^ชื่อ/), col(/นามสกุล/), col(/^รุ่น/), col(/โทร/), col(/^อีเมล/), col(/ประเภทงาน/), col(/ข้อความถึง/), col(/ข้อมูลความก้าวหน้า/), col(/ไฟล์/)];
  return rows.slice(1).filter(r => r.some(c => String(c).trim())).map(r => ix.map(i => i >= 0 ? r[i] : ""));
}
async function sheetCsv(me, id) {
  if (me.role !== "staff") return err(403, "เฉพาะงานบัณฑิต");
  if (id !== PET_SHEET && id !== OLD_REP) return err(400, "ไม่อนุญาตชีตนี้");
  try { const j = await gas("sheet", { id }); return { statusCode: 200, headers: { "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "no-store" }, body: rowsCsv(j.rows || []) } }
  catch (e) { return err(e.code === "no_mail" ? 409 : 502, e.message) }
}
const EMAIL_RE = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;
function codeInBody(body) {
  const m = /GS2-([A-Za-z0-9_-]+)\./.exec(body || "");
  if (!m) return "";
  try { const o = JSON.parse(Buffer.from(m[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")); return String(o.c || "").toUpperCase() } catch (e) { return "" }
}
async function keepMsg(to, subject, body) {
  const st = store("msgs"), at = new Date().toISOString(), code = codeInBody(body);
  const rec = { at, subject: clip(subject, 200), body: clip(body, 12000), code, to };
  const id = at.replace(/[^0-9]/g, "") + randomBytes(3).toString("hex");
  for (const e of to) await st.setJSON(`e/${e.toLowerCase()}/${id}`, rec);
  if (code) await st.setJSON(`c/${code}/${id}`, rec);
}
async function postMail(body, me) {
  if (me.role !== "staff") return err(403, "เฉพาะงานบัณฑิต");
  const to = (Array.isArray(body.to) ? body.to : [body.to]).map(x => String(x || "").trim()).filter(Boolean);
  if (!to.length || to.length > 5 || !to.every(x => EMAIL_RE.test(x))) return err(400, "อีเมลผู้รับไม่ถูกต้อง (ส่งได้ครั้งละไม่เกิน 5 คน)");
  const subject = clip(body.subject, 200), text = clip(body.body, 12000), tool = body.tool === "create_draft" ? "draft" : "send";
  if (subject === AUTO_SUB) { await keepMsg(to, subject, text); await audit(me, "ส่งข้อความในเว็บ", to.join(", "), subject); return J(200, { ok: true, web: true }) }
  try {
    const j = await gas(tool, { to, subject, body: text });
    if (tool === "send") await keepMsg(to, subject, text);
    await audit(me, tool === "send" ? "ส่งอีเมล" : "สร้างร่างอีเมล", to.join(", "), subject);
    return J(200, { ok: true, quota: j.quota });
  } catch (e) { return err(e.code === "no_mail" ? 409 : 502, e.message) }
}
async function inbox(me) {
  if (me.role !== "student" || me.status !== "approved") return err(403, "เฉพาะนักศึกษา");
  const st = store("msgs"), seen = new Map();
  for (const pre of [`e/${me.email}/`, me.code ? `c/${me.code}/` : null].filter(Boolean)) {
    const { blobs } = await st.list({ prefix: pre });
    const keys = blobs.map(b => b.key).sort().slice(-20);
    for (const k of keys) { const id = k.split("/").pop(); if (!seen.has(id)) { const r = await st.get(k, { type: "json" }); if (r) seen.set(id, Object.assign({ id }, r)) } }
  }
  return J(200, { msgs: [...seen.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 20) });
}
const GAS_CODE = secret => `/* ระบบบัณฑิตศึกษา คณะพลศึกษา: ส่งอีเมลจาก Gmail ของบัญชีนี้ และอ่านชีตคำร้องให้เว็บ grad-system */
const SECRET = "${secret}";
const SHEETS = ["${PET_SHEET}", "${OLD_REP}"];
const FOLDER = "ระบบบัณฑิตศึกษา - สำรองข้อมูล";
function doPost(e) {
  let q; try { q = JSON.parse(e.postData.contents) } catch (x) { return out({ error: "bad request" }) }
  if (q.secret !== SECRET) return out({ error: "forbidden" });
  try {
    if (q.action === "ping") return out({ ok: true, email: Session.getEffectiveUser().getEmail(), quota: MailApp.getRemainingDailyQuota() });
    if (q.action === "send" || q.action === "draft") {
      const to = (q.to || []).join(","), opt = { name: "งานบัณฑิตศึกษา คณะพลศึกษา มกช. สุพรรณบุรี" };
      if (q.action === "send") GmailApp.sendEmail(to, q.subject, q.body, opt); else GmailApp.createDraft(to, q.subject, q.body, opt);
      return out({ ok: true, quota: MailApp.getRemainingDailyQuota() });
    }
    if (q.action === "backup") {
      const it = DriveApp.getFoldersByName(FOLDER), f = it.hasNext() ? it.next() : DriveApp.createFolder(FOLDER);
      const file = f.createFile(q.name, q.content, "application/json");
      const all = []; const fi = f.getFiles(); while (fi.hasNext()) all.push(fi.next());
      all.sort((a, b) => b.getDateCreated() - a.getDateCreated()).slice(12).forEach(x => x.setTrashed(true));
      return out({ ok: true, url: file.getUrl() });
    }
    if (q.action === "sheet") {
      if (SHEETS.indexOf(q.id) < 0) return out({ error: "sheet not allowed" });
      return out({ ok: true, rows: SpreadsheetApp.openById(q.id).getSheets()[0].getDataRange().getDisplayValues() });
    }
    return out({ error: "unknown action" });
  } catch (x) { return out({ error: String(x && x.message || x) }) }
}
function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON) }
/* กด Run ฟังก์ชันนี้ 1 ครั้งเพื่ออนุญาตสิทธิ์ */
function setup() { Logger.log(MailApp.getRemainingDailyQuota()); GmailApp.getDrafts(); DriveApp.getRootFolder(); SHEETS.forEach(id => { try { SpreadsheetApp.openById(id).getName() } catch (x) { Logger.log(id + ": " + x) } }) }
`;
async function mailSetup(body, me, method) {
  if (me.role !== "staff") return err(403, "เฉพาะงานบัณฑิต");
  const cfgSt = store("config"), c = await mailCfg();
  if (method === "GET") return J(200, { configured: !!(c.url && c.secret), email: c.email || "", quota: c.quota, at: c.at || "" });
  if (!me.admin) return err(403, "เฉพาะผู้ดูแลหลัก");
  if (body.action === "gen") { if (!c.secret) { c.secret = randomBytes(24).toString("hex"); await cfgSt.setJSON("mail", c) } await audit(me, "สร้างโค้ด Apps Script", "", ""); return J(200, { code: GAS_CODE(c.secret) }) }
  if (body.action === "url") {
    const u = String(body.url || "").trim();
    if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(u)) return err(400, "ลิงก์ต้องเป็น https://script.google.com/macros/s/…/exec");
    if (!c.secret) return err(400, "กด สร้างโค้ด ก่อน");
    c.url = u; await cfgSt.setJSON("mail", c); await audit(me, "ตั้งลิงก์ Apps Script", "", "");
  }
  if (body.action === "url" || body.action === "test") {
    try { const j = await gas("ping"); c.email = j.email; c.quota = j.quota; c.at = new Date().toISOString(); await cfgSt.setJSON("mail", c); return J(200, { ok: true, email: j.email, quota: j.quota }) }
    catch (e) { return err(502, e.message) }
  }
  return err(400, "คำสั่งไม่ถูกต้อง");
}
/* กุญแจลงนามรหัสอัปเดต: สร้างครั้งแรกบนเซิร์ฟเวอร์ เก็บในพื้นที่งานบัณฑิต */
const b64u = b => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function ensureSig() {
  const db = store("db"), k = "g/data/users/staff/sig";
  let d = await db.get(k, { type: "json" });
  if (!d || !d.sk) {
    const { privateKey } = generateKeyPairSync("ed25519");
    const j = privateKey.export({ format: "jwk" });
    const seed = Buffer.from(j.d, "base64url"), pub = Buffer.from(j.x, "base64url");
    d = { sk: b64u(Buffer.concat([seed, pub])), pk: b64u(pub), at: new Date().toISOString() };
    await db.setJSON(k, d);
  }
  return d;
}


async function backupApi(body, me, method) {
  if (me.role !== "staff") return err(403, "เฉพาะงานบัณฑิต");
  if (method === "GET") return J(200, (await store("config").get("backup", { type: "json" })) || {});
  if (!me.admin) return err(403, "เฉพาะผู้ดูแลหลัก");
  if (body.action === "drive") { await audit(me, "สำรองลง Drive", "", ""); try { return J(200, await backupToDrive(me.email)) } catch (e) { await backupFailed(e, me.email); return err(502, e.message) } }
  if (body.action === "download") { await audit(me, "ดาวน์โหลดไฟล์สำรองทั้งระบบ", "", ""); return J(200, await dumpAll()) }
  if (body.action === "restore") { try { const n = await restoreAll(body.data); await audit(me, "กู้คืนจากไฟล์สำรอง", "", `${n} รายการ (สำรองเมื่อ ${clip(body.data && body.data.at, 30)})`); return J(200, { ok: true, n }) } catch (e) { return err(400, e.message) } }
  return err(400, "คำสั่งไม่ถูกต้อง");
}


/* ---------- ทดลองใช้: แจ้งปัญหา และลบข้อมูลทดลองทั้งหมด ---------- */
async function feedback(body, me, method) {
  const st = store("feedback");
  if (method === "POST") {
    if (me.status !== "approved") return err(403, "ยังไม่ได้รับอนุมัติ");
    const t = clip(body.text, 2000).trim(); if (!t) return err(400, "พิมพ์รายละเอียดก่อน");
    const at = new Date().toISOString();
    await st.setJSON(at + "_" + me.id, { at, text: t, page: clip(body.page, 80), kind: clip(body.kind, 20), role: me.role, group: me.group || "" });
    return J(200, { ok: true });
  }
  if (me.role !== "staff") return err(403, "เฉพาะผู้ดูแล");
  const { blobs } = await st.list();
  const L = (await Promise.all(blobs.map(b => st.get(b.key, { type: "json" })))).filter(Boolean).sort((a, b) => b.at.localeCompare(a.at));
  return J(200, { items: L });
}
async function pilotWipe(me) {
  if (!PILOT) return err(400, "ใช้ได้เฉพาะเว็บทดลอง");
  if (!me.admin) return err(403, "เฉพาะผู้ดูแลหลัก");
  let n = 0;
  for (const name of ["db", "reports", "msgs", "feedback", "users", "audit"]) {
    const st = store(name), { blobs } = await st.list();
    for (const b of blobs) { if (name === "users" && b.key === me.id) continue; await st.delete(b.key); n++ }
  }
  await audit(me, "ลบข้อมูลทดลองทั้งหมด", "", n + " รายการ");
  return J(200, { ok: true, n });
}

/* ตรวจโทเค็นกับ Netlify Identity ของเว็บเอง (จำผลไว้ 5 นาที) */
const TOK = new Map();
async function userOf(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") || "");
  if (!m) return null;
  const t = m[1], c = TOK.get(t);
  if (c && c.exp > Date.now()) return c.user;
  const origin = new URL(req.url).origin;
  const r = await fetch(origin + "/.netlify/identity/user", { headers: { Authorization: "Bearer " + t } });
  if (!r.ok) return null;
  const u = await r.json();
  const user = { sub: u.id, email: u.email, user_metadata: u.user_metadata || {}, app_metadata: u.app_metadata || {} };
  if (TOK.size > 500) TOK.clear();
  TOK.set(t, { user, exp: Date.now() + 5 * 60 * 1000 });
  return user;
}
const toRes = r => new Response(r.body, { status: r.statusCode, headers: r.headers });

export default async (req) => {
  PILOT = /pilot/i.test(new URL(req.url).hostname);
  let user = null;
  try { user = await userOf(req) } catch (e) { console.error(e) }
  if (!user || !user.sub) return toRes(err(401, "กรุณาเข้าสู่ระบบ"));
  const route = new URL(req.url).pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");
  let body = null;
  const raw = req.method === "POST" ? await req.text() : "";
  if (raw) { try { body = JSON.parse(raw) } catch (e) { return toRes(err(400, "ข้อมูลไม่ถูกต้อง")) } }
  try {
    const me = await meOf(user);
    const M = req.method;
    let r;
    if (route === "me" && M === "GET") r = J(200, me);
    else if (route === "me" && M === "POST") r = await updateMe(body || {}, me);
    else if (route === "db" && M === "POST") r = await dbOp(body, me);
    else if (route === "report" && M === "POST") r = await postReport(body, me);
    else if (route === "reports.csv" && M === "GET") r = await reportsCsv(me);
    else if (route === "users" && M === "GET") r = await listUsers(me);
    else if (route === "users" && M === "POST") r = await setUser(body || {}, me);
    else if (route === "sheet" && M === "GET") r = await sheetCsv(me, new URL(req.url).searchParams.get("id"));
    else if (route === "mail" && M === "POST") r = await postMail(body || {}, me);
    else if (route === "mailcfg") r = await mailSetup(body || {}, me, M);
    else if (route === "inbox" && M === "GET") r = await inbox(me);
    else if (route === "sigpub" && M === "GET") r = me.status === "approved" ? J(200, { pk: (await ensureSig()).pk }) : err(403, "ยังไม่ได้รับอนุมัติ");
    else if (route === "backup") r = await backupApi(body || {}, me, M);
    else if (route === "feedback") r = await feedback(body || {}, me, M);
    else if (route === "pilotwipe" && M === "POST") r = await pilotWipe(me);
    else if (route === "audit") r = await auditApi(body || {}, me, M, J, err);
    else r = err(404, "ไม่พบ");
    return toRes(r);
  } catch (e) {
    console.error(e);
    return toRes(err(500, "ระบบขัดข้อง ลองใหม่อีกครั้ง"));
  }
};

export const config = { path: "/api/*" };
