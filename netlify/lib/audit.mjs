/* บันทึกการกระทำของเจ้าหน้าที่ (audit log)
   เก็บใน Blobs store "audit" ตลอด จนกว่าผู้ดูแลหลักจะลบ · ดูได้เฉพาะผู้ดูแลหลัก (ADMIN_EMAILS)
   ไม่เก็บเนื้อหาข้อมูล เก็บเฉพาะ ใคร ทำอะไร กับอะไร เมื่อไร */
import { getStore } from "@netlify/blobs";
import { randomBytes } from "node:crypto";

const store = () => getStore({ name: "audit", consistency: "strong" });
const clip = (v, n) => String(v == null ? "" : v).slice(0, n);
const RECENT = new Map(); // ลดรายการซ้ำ: แก้ข้อมูลเดิมซ้ำภายใน 15 นาทีนับเป็นครั้งเดียว
const DEDUP_MS = 15 * 60 * 1000;

export async function audit(me, act, target, detail, dedup) {
  try {
    if (!me || me.role !== "staff") return;
    if (dedup) {
      const k = me.id + "|" + act + "|" + target, t = RECENT.get(k);
      if (t && Date.now() - t < DEDUP_MS) return;
      if (RECENT.size > 2000) RECENT.clear();
      RECENT.set(k, Date.now());
    }
    const at = new Date().toISOString();
    await store().setJSON(at + "_" + randomBytes(3).toString("hex"), { at, by: clip(me.email, 120), act: clip(act, 60), target: clip(target, 300), detail: clip(detail, 300) });
  } catch (e) { console.error("audit", e.message) }
}

export async function auditApi(body, me, method, J, err) {
  if (!me.admin) return err(403, "ดูได้เฉพาะผู้ดูแลหลัก");
  const st = store();
  if (method === "GET") {
    const { blobs } = await st.list();
    const items = (await Promise.all(blobs.map(b => st.get(b.key, { type: "json" })))).filter(Boolean).sort((a, b) => b.at.localeCompare(a.at));
    return J(200, { items });
  }
  if (body.action === "delete") {
    const before = String(body.before || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(before)) return err(400, "ระบุวันที่ไม่ถูกต้อง");
    const lim = new Date(before + "T00:00:00+07:00").toISOString();
    const { blobs } = await st.list();
    let n = 0;
    for (const b of blobs) if (b.key < lim) { await st.delete(b.key); n++ }
    await audit(me, "ลบบันทึกการกระทำ", "", `ก่อนวันที่ ${before} · ${n} รายการ`);
    return J(200, { ok: true, n });
  }
  return err(400, "คำสั่งไม่ถูกต้อง");
}
