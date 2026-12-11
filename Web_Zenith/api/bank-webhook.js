import { getAdmin } from "./_firebase.js";

function extractBahtAmount(text) {
  const str = String(text || "").replace(/,/g, "");
  // จับตัวเลขยอดเงินจากข้อความแจ้งเตือนธนาคาร เช่น "100.00 บาท", "THB 100.00", "จำนวน 100.00"
  const m = str.match(/(?:เงินเข้า|รับโอน|จำนวน|THB|฿|\+)\s*([0-9]+(?:\.[0-9]{1,2})?)/i)
    || str.match(/([0-9]+\.[0-9]{2})\s*(?:บาท|THB)/i)
    || str.match(/([0-9]+(?:\.[0-9]{1,2})?)/);
  if (!m) return 0;
  const val = Math.round(Number(m[1]) * 100) / 100;
  return Number.isFinite(val) && val > 0 && val <= 100000 ? val : 0;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const body = req.body || {};
    const secret = String(body.secret || req.headers["x-webhook-secret"] || "").trim();
    const { db, FieldValue } = getAdmin();

    const cfgSnap = await db.collection("admin").doc("config").get();
    const expectedSecret = String(
      process.env.BANK_WEBHOOK_SECRET || (cfgSnap.exists ? cfgSnap.data().bankWebhookSecret : "") || ""
    ).trim();

    if (!expectedSecret || secret !== expectedSecret) {
      return res.status(401).json({ error: "Invalid webhook secret" });
    }

    const rawText = String(body.text || body.message || body.title || "");
    const amount = body.amount !== undefined && body.amount !== ""
      ? Math.round(Number(String(body.amount).replace(/,/g, "")) * 100) / 100
      : extractBahtAmount(rawText);

    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) {
      return res.status(400).json({ error: "ไม่พบยอดเงินในข้อความแจ้งเตือน" });
    }

    const ref = await db.collection("bank_deposits").add({
      amount,
      rawText: rawText.slice(0, 300),
      source: String(body.app || body.source || "android").slice(0, 50),
      status: "unmatched",
      createdAtMs: Date.now(),
      createdAt: FieldValue.serverTimestamp()
    });

    return res.status(200).json({ ok: true, id: ref.id, amount });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Webhook error" });
  }
}
