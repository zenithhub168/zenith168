import { getAdmin, verifyUser } from "./_firebase.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const decoded = await verifyUser(req);
    const uid = decoded.uid;
    const pid = String(req.body?.pid || "").trim();
    const qty = Math.max(1, Math.min(20, Math.floor(Number(req.body?.qty) || 1)));

    if (!pid) {
      return res.status(400).json({ error: "ไม่พบรหัสสินค้า" });
    }

    const { db, FieldValue } = getAdmin();
    const productRef = db.collection("products").doc(pid);
    const userRef = db.collection("users").doc(uid);

    const result = await db.runTransaction(async (tx) => {
      const [pSnap, uSnap] = await Promise.all([tx.get(productRef), tx.get(userRef)]);
      if (!pSnap.exists) throw new Error("ไม่พบสินค้านี้");

      const pData = pSnap.data();
      if (!pData.open) throw new Error("สินค้านี้ปิดการขายชั่วคราว");

      const next = Number(pData.next) || 0;
      const total = Number(pData.total) || 0;
      const left = Math.max(0, total - next);
      if (left <= 0) throw new Error("สินค้านี้หมดสต็อกแล้ว");
      if (qty > left) throw new Error(`สินค้าเหลือเพียง ${left} ชิ้น`);

      const unitPrice = Math.round((Number(pData.price) || 0) * 100) / 100;
      const totalPrice = Math.round((unitPrice * qty) * 100) / 100;
      const balance = uSnap.exists ? (Number(uSnap.data().balance) || 0) : 0;

      if (balance < totalPrice) {
        throw new Error(`ยอดเงินไม่เพียงพอ (ขาดอีก ${(totalPrice - balance).toFixed(2)} บาท)`);
      }

      const keyRefs = Array.from({ length: qty }, (_, idx) => productRef.collection("keys").doc(String(next + idx)));
      const keySnaps = await Promise.all(keyRefs.map((ref) => tx.get(ref)));
      if (keySnaps.some((s) => !s.exists)) {
        throw new Error("ไม่พบคีย์ในสต็อก กรุณาติดต่อแอดมิน");
      }

      const deliveredKey = keySnaps.map((s) => s.data().v).join("\n");
      const newBalance = Math.round((balance - totalPrice) * 100) / 100;

      tx.update(productRef, { next: next + qty });
      tx.set(userRef, {
        balance: newBalance,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });

      const inboxRef = userRef.collection("inbox").doc();
      tx.set(inboxRef, {
        type: "purchase",
        pid,
        qty,
        title: `[ซื้อ${qty > 1 ? ` x${qty}` : ""}] ${pData.title || "Product Key"}`,
        price: totalPrice,
        key: deliveredKey,
        at: FieldValue.serverTimestamp()
      });

      const orderRef = db.collection("orders").doc();
      tx.set(orderRef, {
        uid,
        pid,
        qty,
        title: pData.title || "Product Key",
        price: totalPrice,
        at: FieldValue.serverTimestamp()
      });

      return { key: deliveredKey, qty, newBalance, title: pData.title };
    });

    return res.status(200).json({ ok: true, ...result });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message || "สั่งซื้อไม่สำเร็จ" });
  }
}
