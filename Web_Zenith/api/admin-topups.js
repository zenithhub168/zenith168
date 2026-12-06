import { getAdmin, verifyUser } from "./_firebase.js";

const ADMIN_EMAIL = "zenithhub42@gmail.com";

async function verifyAdmin(req) {
  const decoded = await verifyUser(req);
  if (
    decoded.email !== ADMIN_EMAIL ||
    decoded.firebase?.sign_in_provider !== "password"
  ) {
    const err = new Error("ไม่มีสิทธิ์เข้าถึงคำสั่งผู้ดูแลระบบ");
    err.status = 403;
    throw err;
  }
  return decoded;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    await verifyAdmin(req);
    const { action, transRef, amount, reason } = req.body || {};
    const refId = String(transRef || "").trim();

    if (!refId) {
      return res.status(400).json({ error: "ไม่พบรหัสอ้างอิงสลิป" });
    }

    const { db, FieldValue } = getAdmin();
    const pendingRef = db.collection("pending_slips").doc(refId);
    const usedRef = db.collection("used_slips").doc(refId);

    if (action === "approve") {
      const approveAmount = Math.round(Number(amount) * 100) / 100;
      if (!Number.isFinite(approveAmount) || approveAmount <= 0 || approveAmount > 100000) {
        return res.status(400).json({ error: "จำนวนเงินที่อนุมัติไม่ถูกต้อง" });
      }

      const result = await db.runTransaction(async (tx) => {
        const [pSnap, uUsedSnap] = await Promise.all([tx.get(pendingRef), tx.get(usedRef)]);
        if (!pSnap.exists) throw new Error("ไม่พบรายการสลิปนี้");
        const pData = pSnap.data();
        if (pData.status !== "pending") throw new Error("รายการนี้ถูกดำเนินการไปแล้ว");
        if (uUsedSnap.exists) throw new Error("รหัสอ้างอิงสลิปนี้ถูกใช้งานไปแล้ว");

        const userRef = db.collection("users").doc(pData.uid);
        const userSnap = await tx.get(userRef);
        const prevBal = userSnap.exists ? (Number(userSnap.data().balance) || 0) : 0;
        const newBalance = Math.round((prevBal + approveAmount) * 100) / 100;

        tx.set(usedRef, {
          uid: pData.uid,
          amount: approveAmount,
          payload: pData.payload || "",
          approvedBy: ADMIN_EMAIL,
          at: FieldValue.serverTimestamp()
        });
        tx.update(pendingRef, {
          status: "approved",
          amount: approveAmount,
          slipPreview: "",
          approvedAt: FieldValue.serverTimestamp()
        });
        tx.set(userRef, {
          balance: newBalance,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        tx.set(userRef.collection("topups").doc(), {
          method: "promptpay_manual",
          ref: refId,
          amount: approveAmount,
          at: FieldValue.serverTimestamp()
        });

        return { uid: pData.uid, username: pData.username, amount: approveAmount, newBalance };
      });

      return res.status(200).json({ ok: true, ...result });
    }

    if (action === "reject") {
      await db.runTransaction(async (tx) => {
        const pSnap = await tx.get(pendingRef);
        if (!pSnap.exists) throw new Error("ไม่พบรายการสลิปนี้");
        if (pSnap.data()?.status !== "pending") throw new Error("รายการนี้ถูกดำเนินการไปแล้ว");
        tx.update(pendingRef, {
          status: "rejected",
          reason: String(reason || "สลิปไม่ถูกต้องหรือยอดเงินไม่ตรง").slice(0, 200),
          slipPreview: "",
          rejectedAt: FieldValue.serverTimestamp()
        });
      });

      return res.status(200).json({ ok: true, rejected: true });
    }

    return res.status(400).json({ error: "คำสั่งไม่ถูกต้อง" });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message || "ดำเนินการไม่สำเร็จ" });
  }
}
