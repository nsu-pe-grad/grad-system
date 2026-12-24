/* API ระบบบัณฑิตศึกษา: สมาชิก ฐานข้อมูล รายงานความก้าวหน้า
   ทุกคำขอต้องมี Authorization: Bearer <token ของ Netlify Identity> */
const { connectLambda, getStore } = require("@netlify/blobs");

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
      phone: clip(m.phone, 20),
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
    const d = await db.get(key, { type: "json" });
    return J(200, { exists: d != null, data: d == null ? null : d });
  }
  if (op === "set") {
    const s = JSON.stringify(body.data == null ? null : body.data);
    if (s.length > MAX_DOC) return err(413, "ข้อมูลใหญ่เกินไป");
    await db.set(key, s);
    return J(200, { ok: true });
  }
  if (op === "delete") { await db.delete(key); return J(200, { ok: true }); }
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
  const out = [REP_HEAD.join(",")].concat(L.map(r => [tsTH(new Date(r.at)), r.acct, r.code, r.prefix, r.first, r.last, r.cohort, r.phone, r.email, r.type, r.note, r.data, ""].map(csvCell).join(",")));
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
  return J(200, { ok: true, user: rec });
}
async function updateMe(body, me) {
  const users = store("users");
  const rec = await users.get(me.id, { type: "json" });
  ["prefix", "first", "last", "phone"].forEach(k => { if (body[k] !== undefined) rec[k] = clip(body[k], k === "phone" ? 20 : 80); });
  if (body.code !== undefined && rec.status !== "approved") {
    const c = String(body.code).toUpperCase().replace(/\s/g, "");
    if (c && !CODE_RE.test(c)) return err(400, "รหัสนักศึกษาไม่ถูกต้อง");
    rec.code = c;
  }
  if (rec.status === "rejected" && body.again) rec.status = "pending";
  await users.setJSON(me.id, rec);
  return J(200, Object.assign(rec, { admin: me.admin }));
}

exports.handler = async (event, context) => {
  connectLambda(event);
  const user = context.clientContext && context.clientContext.user;
  if (!user || !user.sub) return err(401, "กรุณาเข้าสู่ระบบ");
  const route = String(event.path || "").replace(/^.*\/(api|functions\/api)\/?/, "").replace(/\/$/, "");
  let body = null;
  if (event.body) { try { body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body) } catch (e) { return err(400, "ข้อมูลไม่ถูกต้อง") } }
  try {
    const me = await meOf(user);
    const M = event.httpMethod;
    if (route === "me" && M === "GET") return J(200, me);
    if (route === "me" && M === "POST") return updateMe(body || {}, me);
    if (route === "db" && M === "POST") return dbOp(body, me);
    if (route === "report" && M === "POST") return postReport(body, me);
    if (route === "reports.csv" && M === "GET") return reportsCsv(me);
    if (route === "users" && M === "GET") return listUsers(me);
    if (route === "users" && M === "POST") return setUser(body || {}, me);
    return err(404, "ไม่พบ");
  } catch (e) {
    console.error(e);
    return err(500, "ระบบขัดข้อง ลองใหม่อีกครั้ง");
  }
};
