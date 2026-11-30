import { getAdmin, verifyUser } from "./_firebase.js";

async function verifyWithEasySlip(payload, apiKey) {
  // ลองเรียก EasySlip API v2 ก่อน
  const v2Res = await fetch("https://api.easyslip.com/v2/verify/bank", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ payload, checkDuplicate: true })
  });

  if (v2Res.status !== 404) {
    const v2Json = await v2Res.json().catch(() => ({}));
    if (v2Res.ok && (v2Json.success || v2Json.data)) {
      return { version: 2, body: v2Json };
    }
    // ถ้าเป็นคีย์ v1 บางกรณี v2 อาจคืน 401/403 ให้ลอง fallback ไป v1
    if (v2Res.status !== 401 && v2Res.status !== 403) {
      throw new Error(v2Json?.message || "สลิปไม่ถูกต้อง หรือถูกใช้งานไปแล้ว");
    }
  }

  // Fallback: EasySlip API v1
  const v1Res = await fetch(`https://developer.easyslip.com/api/v1/verify?payload=${encodeURIComponent(payload)}`, {
    method: "GET",
    headers: { "Authorization": `Bearer ${apiKey}` }
  });
  const v1Json = await v1Res.json().catch(() => ({}));
  if (!v1Res.ok || Number(v1Json.status) !== 200) {
    throw new Error(v1Json?.message || "ตรวจสอบสลิปกับ EasySlip ไม่ผ่าน");
  }
  return { version: 1, body: v1Json };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const decoded = await verifyUser(req);
    const uid = decoded.uid;
    const payload = String(req.body?.payload || "").trim();

    if (!payload || payload.length < 15 || payload.length > 300) {
      return res.status(400).json({ error: "ไม่พบข้อมูล QR Code ที่ถูกต้องจากสลิป" });
    }

    const apiKey = process.env.EASYSLIP_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "แอดมินยังไม่ได้ตั้งค่า EASYSLIP_API_KEY ใน Vercel" });
    }

    const { db, FieldValue } = getAdmin();
    const paySnap = await db.collection("site").doc("payment").get();
    const payConf = paySnap.exists ? paySnap.data() : {};
    const expectedName = String(process.env.PROMPTPAY_RECEIVER_NAME || payConf.receiverName || "").trim().toLowerCase();

    const { body } = await verifyWithEasySlip(payload, apiKey);
    if (body?.data?.isDuplicate === true) {
      return res.status(400).json({ error: "สลิปใบนี้ถูกใช้งานไปแล้ว" });
    }

    const raw = body?.data?.rawSlip || body?.data || {};
    const transRef = String(raw.transRef || "").trim();
    const amount = Math.round(Number(body?.data?.amountInSlip ?? raw?.amount?.amount ?? 0) * 100) / 100;

    if (!transRef || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: "ข้อมูลยอดเงินหรือรหัสอ้างอิงในสลิปไม่ถูกต้อง" });
    }

    // ตรวจสอบชื่อบัญชีผู้รับ (ถ้าแอดมินตั้งค่าชื่อผู้รับไว้)
    if (expectedName) {
      const rcvTh = String(raw?.receiver?.account?.name?.th || body?.data?.matchedAccount?.nameTh || "").toLowerCase();
      const rcvEn = String(raw?.receiver?.account?.name?.en || body?.data?.matchedAccount?.nameEn || "").toLowerCase();
      if (!rcvTh.includes(expectedName) && !rcvEn.includes(expectedName)) {
        return res.status(400).json({ error: "ชื่อผู้รับเงินในสลิปไม่ตรงกับบัญชีของทางร้าน" });
      }
    }

    const slipRef = db.collection("used_slips").doc(transRef);
    let newBalance = 0;

    await db.runTransaction(async (tx) => {
      const sSnap = await tx.get(slipRef);
      if (sSnap.exists) {
        throw new Error("สลิปใบนี้ถูกเติมเงินไปแล้ว (ห้ามใช้สลิปซ้ำ)");
      }
      const userRef = db.collection("users").doc(uid);
      const uSnap = await tx.get(userRef);
      const prevBal = uSnap.exists ? (Number(uSnap.data().balance) || 0) : 0;
      newBalance = Math.round((prevBal + amount) * 100) / 100;

      tx.set(slipRef, {
        uid,
        amount,
        payload,
        at: FieldValue.serverTimestamp()
      });
      tx.set(userRef, {
        balance: newBalance,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      tx.set(userRef.collection("topups").doc(), {
        method: "promptpay_slip",
        ref: transRef,
        amount,
        at: FieldValue.serverTimestamp()
      });
    });

    return res.status(200).json({ ok: true, amount, newBalance, transRef });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message || "ตรวจสอบสลิปไม่สำเร็จ" });
  }
}
