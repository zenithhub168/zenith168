import { getAdmin, verifyUser, getZenithKeyApiConfig } from "./_firebase.js";

const ADMIN_EMAIL = "zenithhub42@gmail.com";

async function verifyAdmin(req) {
  const decoded = await verifyUser(req);
  const isPassAdmin = decoded.email === ADMIN_EMAIL && decoded.firebase?.sign_in_provider === "password";
  if (isPassAdmin || decoded.admin === true) return decoded;

  if (decoded.discordId) {
    const { db } = getAdmin();
    const sSnap = await db.collection("site").doc("settings").get();
    const adminIds = sSnap.exists && Array.isArray(sSnap.data().adminDiscordIds)
      ? sSnap.data().adminDiscordIds.map((x) => String(x).trim())
      : [];
    if (adminIds.includes(String(decoded.discordId))) return decoded;
  }

  const err = new Error("ไม่มีสิทธิ์เข้าถึงคำสั่งผู้ดูแลระบบ");
  err.status = 403;
  throw err;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    await verifyAdmin(req);
    const { action, transRef, amount, reason } = req.body || {};
    const { db, FieldValue } = getAdmin();

    // 1. อนุมัติ / ปฏิเสธสลิป
    if (action === "approve" || action === "reject") {
      const refId = String(transRef || "").trim();
      if (!refId) return res.status(400).json({ error: "ไม่พบรหัสอ้างอิงสลิป" });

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
          const statsRef = db.collection("site").doc("stats");
          const [userSnap, stSnap] = await Promise.all([tx.get(userRef), tx.get(statsRef)]);
          const prevBal = userSnap.exists ? (Number(userSnap.data().balance) || 0) : 0;
          const prevTopup = userSnap.exists ? (Number(userSnap.data().totalTopup) || 0) : 0;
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
            totalTopup: Math.round((prevTopup + approveAmount) * 100) / 100,
            updatedAt: FieldValue.serverTimestamp()
          }, { merge: true });
          tx.set(statsRef, {
            totalTopupVolume: Math.round(((stSnap.exists ? (Number(stSnap.data().totalTopupVolume) || 0) : 0) + approveAmount) * 100) / 100,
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

    // 2. เสกเงิน / ปรับยอดเงินลูกค้า
    if (action === "adjustBalance") {
      const targetRaw = String(req.body?.uid || "").trim();
      const mode = req.body?.mode === "set" ? "set" : "add";
      const val = Math.round(Number(req.body?.amount) * 100) / 100;
      if (!targetRaw) return res.status(400).json({ error: "กรุณาระบุ UID หรือ Discord ID" });
      if (!Number.isFinite(val)) return res.status(400).json({ error: "จำนวนเงินไม่ถูกต้อง" });

      const targetUid = targetRaw.includes(":") ? targetRaw : `discord:${targetRaw}`;
      const userRef = db.collection("users").doc(targetUid);

      const out = await db.runTransaction(async (tx) => {
        const uSnap = await tx.get(userRef);
        const prevBal = uSnap.exists ? (Number(uSnap.data().balance) || 0) : 0;
        const nextBal = mode === "set"
          ? Math.max(0, val)
          : Math.max(0, Math.round((prevBal + val) * 100) / 100);

        tx.set(userRef, {
          balance: nextBal,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });

        tx.set(userRef.collection("topups").doc(), {
          method: "admin_adjust",
          ref: String(req.body?.note || "แอดมินปรับยอดเงิน").slice(0, 120),
          amount: Math.round((nextBal - prevBal) * 100) / 100,
          at: FieldValue.serverTimestamp()
        });

        return { uid: targetUid, prevBal, newBalance: nextBal };
      });

      return res.status(200).json({ ok: true, ...out });
    }

    // 3. แบน / ปลดแบนลูกค้า
    if (action === "toggleBan") {
      const targetUid = String(req.body?.uid || "").trim();
      const banned = Boolean(req.body?.banned);
      if (!targetUid) return res.status(400).json({ error: "ไม่พบ UID ผู้ใช้" });
      await db.collection("users").doc(targetUid).set({
        banned,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      return res.status(200).json({ ok: true, uid: targetUid, banned });
    }

    // 4. จัดการแจ้งปัญหา / ส่งคีย์เคลมทดแทน
    if (action === "resolveReport") {
      const reportId = String(req.body?.reportId || "").trim();
      const status = req.body?.status === "rejected" ? "rejected" : "resolved";
      const replacementKey = String(req.body?.replacementKey || "").trim();
      const adminNote = String(req.body?.adminNote || "").trim().slice(0, 300);

      if (!reportId) return res.status(400).json({ error: "ไม่พบรหัสคำร้อง" });
      if (status === "resolved" && !replacementKey) {
        return res.status(400).json({ error: "กรุณากรอกคีย์ทดแทนก่อนอนุมัติเคลม" });
      }

      const reportRef = db.collection("reports").doc(reportId);
      await db.runTransaction(async (tx) => {
        const rSnap = await tx.get(reportRef);
        if (!rSnap.exists) throw new Error("ไม่พบคำร้องแจ้งปัญหานี้");
        const rData = rSnap.data();
        if (rData.status !== "pending") throw new Error("คำร้องนี้ถูกจัดการไปแล้ว");

        tx.update(reportRef, {
          status,
          replacementKey: status === "resolved" ? replacementKey : "",
          adminNote,
          resolvedAt: FieldValue.serverTimestamp()
        });

        if (rData.uid && rData.inboxId) {
          const inboxItemRef = db.collection("users").doc(rData.uid).collection("inbox").doc(rData.inboxId);
          tx.set(inboxItemRef, {
            reportStatus: status,
            replacementKey: status === "resolved" ? replacementKey : "",
            adminNote
          }, { merge: true });
        }
      });

      return res.status(200).json({ ok: true, status });
    }

    // 5. ทดสอบ & ดึงรายชื่อสคริปต์จาก Zenith Key API (zenith-auth)
    if (action === "fetchZenithScripts") {
      const { baseUrl, apiKey } = await getZenithKeyApiConfig(db);
      if (!baseUrl || !apiKey) {
        return res.status(400).json({ error: "กรุณากรอกและบันทึก Zenith Key API URL และ API Key ก่อน" });
      }
      const resp = await fetch(`${baseUrl}/api/v1/shop/scripts`, {
        method: "GET",
        headers: { "x-api-key": apiKey }
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data?.ok) {
        return res.status(resp.status || 400).json({ error: data?.error || `เชื่อมต่อ Key API ไม่สำเร็จ (${resp.status})` });
      }
      return res.status(200).json({ ok: true, scripts: Array.isArray(data.scripts) ? data.scripts : [] });
    }

    // 6. ลบรีวิวสแปม
    if (action === "deleteReview") {
      const reviewId = String(req.body?.reviewId || "").trim();
      if (!reviewId) return res.status(400).json({ error: "ไม่พบรหัสรีวิว" });
      await db.collection("reviews").doc(reviewId).delete();
      return res.status(200).json({ ok: true, deleted: reviewId });
    }

    return res.status(400).json({ error: "คำสั่งไม่ถูกต้อง" });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message || "ดำเนินการไม่สำเร็จ" });
  }
}
