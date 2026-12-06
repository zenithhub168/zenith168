import { getAdmin, verifyUser } from "./_firebase.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const decoded = await verifyUser(req);
    const uid = decoded.uid;
    const pid = String(req.body?.pid || "").trim();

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
      if (next >= total) throw new Error("สินค้านี้หมดสต็อกแล้ว");

      const price = Math.round((Number(pData.price) || 0) * 100) / 100;
      const balance = uSnap.exists ? (Number(uSnap.data().balance) || 0) : 0;

      if (balance < price) {
        throw new Error(`ยอดเงินไม่เพียงพอ (ขาดอีก ${(price - balance).toFixed(2)} บาท)`);
      }

      const keyRef = productRef.collection("keys").doc(String(next));
      const keySnap = await tx.get(keyRef);
      if (!keySnap.exists) throw new Error("ไม่พบคีย์ในสต็อก กรุณาติดต่อแอดมิน");

      const deliveredKey = keySnap.data().v;
      const newBalance = Math.round((balance - price) * 100) / 100;

      tx.update(productRef, { next: next + 1 });
      tx.set(userRef, {
        balance: newBalance,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });

      const inboxRef = userRef.collection("inbox").doc();
      tx.set(inboxRef, {
        type: "purchase",
        pid,
        title: `[ซื้อ] ${pData.title || "Product Key"}`,
        price,
        key: deliveredKey,
        at: FieldValue.serverTimestamp()
      });

      const orderRef = db.collection("orders").doc();
      tx.set(orderRef, {
        uid,
        pid,
        title: pData.title || "Product Key",
        price,
        at: FieldValue.serverTimestamp()
      });

      return { key: deliveredKey, newBalance, title: pData.title };
    });

    return res.status(200).json({ ok: true, ...result });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message || "สั่งซื้อไม่สำเร็จ" });
  }
}
