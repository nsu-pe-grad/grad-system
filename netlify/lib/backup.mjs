/* สำรองข้อมูลทั้งหมดของระบบ (ยกเว้นรหัสลับ) และส่งไปเก็บใน Google Drive ผ่าน Apps Script */
import { getStore } from "@netlify/blobs";
const STORES = ["users", "db", "reports", "msgs", "config", "audit"];
const store = n => getStore({ name: n, consistency: "strong" });

export async function dumpAll() {
  const out = { v: 1, at: new Date().toISOString(), stores: {} };
  for (const n of STORES) {
    const st = store(n), { blobs } = await st.list(), o = {};
    for (const b of blobs) {
      if (n === "config" && b.key === "mail") continue;
      o[b.key] = await st.get(b.key);
    }
    out.stores[n] = o;
  }
  return out;
}
export async function restoreAll(d) {
  if (!d || d.v !== 1 || !d.stores) throw new Error("ไฟล์สำรองไม่ถูกต้อง");
  let n = 0;
  for (const s of STORES) {
    const st = store(s), o = d.stores[s] || {};
    for (const [k, v] of Object.entries(o)) { if (s === "config" && k === "mail") continue; await st.set(k, String(v)); n++ }
  }
  return n;
}
export async function backupToDrive(by) {
  const c = (await store("config").get("mail", { type: "json" })) || {};
  if (!c.url || !c.secret) throw new Error("ยังไม่ได้เชื่อม Apps Script จึงสำรองลง Google Drive ไม่ได้");
  const d = await dumpAll(), body = JSON.stringify(d);
  const r = await fetch(c.url, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ secret: c.secret, action: "backup", name: "grad-system-backup-" + d.at.slice(0, 10) + ".json", content: body }), redirect: "follow" });
  let j; try { j = JSON.parse(await r.text()) } catch (e) { throw new Error("Apps Script ตอบกลับไม่ถูกต้อง (อัปเดตโค้ด Apps Script เป็นรุ่นล่าสุดหรือยัง)") }
  if (j.error) throw new Error("Apps Script: " + j.error);
  const log = { at: d.at, ok: true, size: body.length, file: j.url || "", by: by || "auto" };
  await store("config").setJSON("backup", log);
  return log;
}
export async function backupFailed(e, by, site) {
  const rec = { at: new Date().toISOString(), ok: false, msg: String(e.message || e).slice(0, 200), by: by || "auto" };
  await store("config").setJSON("backup", rec);
  /* แจ้งผู้ดูแลทางอีเมล (ถ้าเชื่อม Apps Script แล้ว) */
  try {
    const c = (await store("config").get("mail", { type: "json" })) || {};
    const to = String(process.env.ADMIN_EMAILS || "med.spb01@gmail.com").toLowerCase().split(/[,\s]+/).filter(Boolean).slice(0, 5);
    if (!c.url || !c.secret || !to.length) return rec;
    const when = new Date(rec.at).toLocaleString("th-TH", { timeZone: "Asia/Bangkok" });
    const body = `ระบบบัณฑิตศึกษาสำรองข้อมูลไม่สำเร็จ\n\nเวลา: ${when}\nสั่งโดย: ${rec.by === "auto" ? "ระบบอัตโนมัติ (ทุกวันอาทิตย์)" : rec.by}\nสาเหตุ: ${rec.msg}\n\nวิธีแก้: เข้า ${site || process.env.URL || "เว็บระบบ"} ด้วยบัญชีผู้ดูแล ดูกล่อง "สำรองข้อมูล" แล้วกด "สำรองลง Drive ตอนนี้" ถ้ายังไม่สำเร็จ ให้ตรวจ Apps Script (กล่อง "ส่งอีเมลจาก Gmail ของงานบัณฑิต" → ทดสอบการเชื่อมต่อ)`;
    await fetch(c.url, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ secret: c.secret, action: "send", to, subject: "⚠ สำรองข้อมูลระบบบัณฑิตศึกษาไม่สำเร็จ", body }), redirect: "follow" });
    rec.mailed = true; await store("config").setJSON("backup", rec);
  } catch (x) { console.error("notify", x.message) }
  return rec;
}
