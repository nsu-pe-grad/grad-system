/* สำรองข้อมูลอัตโนมัติทุกวันอาทิตย์ 03:00 น. (เวลาไทย) */
import { backupToDrive, backupFailed } from "../lib/backup.mjs";
export default async () => {
  try { await backupToDrive("auto") } catch (e) { console.error(e); await backupFailed(e, "auto") }
  return new Response("ok");
};
export const config = { schedule: "0 20 * * 6" };
