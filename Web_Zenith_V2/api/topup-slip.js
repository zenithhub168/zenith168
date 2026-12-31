import { getAdmin, verifyUser, checkRateLimit } from "./_firebase.js";

const BANK_NAMES = {
  "002": "ธนาคารกรุงเทพ (BBL)",
  "004": "ธนาคารกสิกรไทย (KBank)",
  "006": "ธนาคารกรุงไทย (KTB)",
  "011": "ทหารไทยธนชาต (ttb)",
  "014": "ไทยพาณิชย์ (SCB)",
  "017": "ซิตี้แบงก์ (Citibank)",
  "020": "สแตนดาร์ดชาร์เตอร์ด (SCBT)",
  "022": "ซีไอเอ็มบี ไทย (CIMBT)",
  "024": "ยูโอบี (UOB)",
  "025": "กรุงศรีอยุธยา (BAY)",
  "030": "ออมสิน (GSB)",
  "033": "อาคารสงเคราะห์ (GHB)",
  "034": "ธ.ก.ส. (BAAC)",
  "067": "ทิสโก้ (TISCO)",
  "069": "เกียรตินาคินภัทร (KKP)",
  "070": "ไอซีบีซี (ICBC)",
  "071": "ไทยเครดิต (TCRB)",
  "073": "แลนด์ แอนด์ เฮ้าส์ (LHB)"
};

function crc16Ccitt(str) {
  let crc = 0xffff;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
      crc &= 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

function parseTlv(str) {
  const tags = {};
  let i = 0;
  while (i + 4 <= str.length) {
    const id = str.slice(i, i + 2);
    const len = parseInt(str.slice(i + 2, i + 4), 10);
    if (!Number.isFinite(len) || len < 0 || i + 4 + len > str.length) {
      return null;
    }
    tags[id] = str.slice(i + 4, i + 4 + len);
    i += 4 + len;
  }
  return i === str.length ? tags : null;
}

function parseThaiSlipQr(payload) {
  if (!payload || payload.length < 20 || payload.length > 300) return null;
  const crcIdx = payload.lastIndexOf("6304");
  if (crcIdx === -1 || crcIdx + 8 !== payload.length) return null;
  const expectedCrc = payload.slice(crcIdx + 4).toUpperCase();
  const computedCrc = crc16Ccitt(payload.slice(0, crcIdx + 4));
  if (expectedCrc !== computedCrc) return null;

  const root = parseTlv(payload);
  if (!root || !root["00"]) return null;

  const sub = parseTlv(root["00"]);
  if (!sub) return null;

  const bankCode = String(sub["01"] || "").trim();
  const transRef = String(sub["02"] || "").trim();
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(transRef)) return null;

  return {
    bankCode,
    bankName: BANK_NAMES[bankCode] || (bankCode ? `ธนาคารรหัส ${bankCode}` : "ธนาคารไทย"),
    transRef
  };
}

function dataUrlToBlob(dataUrl) {
  const m = String(dataUrl || "").match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!m) throw new Error("รูปแบบรูปสลิปไม่ถูกต้อง");
  const mime = m[1];
  const ext = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : "jpg";
  const buf = Buffer.from(m[2], "base64");
  return { blob: new Blob([buf], { type: mime }), filename: `slip.${ext}` };
}

async function verifyWithXepht({ image_base64, amount, receiver_account, receiver_name, customer_id }) {
  const headers = {};
  const fd = new FormData();
  const { blob, filename } = dataUrlToBlob(image_base64);
  fd.append("file", blob, filename);

  if (amount > 0) fd.append("amount", String(amount));
  if (receiver_account) fd.append("receiver_account", receiver_account);
  if (receiver_name) fd.append("receiver_name", receiver_name);
  if (customer_id) fd.append("customer_id", customer_id);

  if (process.env.XEPHT_API_KEY) {
    headers["X-Api-Key"] = process.env.XEPHT_API_KEY;
  } else {
    try {
      const tRes = await fetch("https://slip.xepht.com/api/v1/demo/ticket", { cache: "no-store" });
      const tJson = await tRes.json().catch(() => ({}));
      if (tJson?.ticket) fd.append("demo_ticket", String(tJson.ticket));
    } catch {
      // ส่งต่อโดยไม่มี ticket เพื่อให้ API ตอบข้อความ error ที่ชัดเจน
    }
  }

  const res = await fetch("https://slip.xepht.com/api/v1/slips/verify", {
    method: "POST",
    headers,
    body: fd
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.code !== "VERIFIED") {
    throw new Error(json?.message || `ตรวจสอบสลิปไม่ผ่าน (${json?.code || res.status})`);
  }
  return json;
}

async function verifyWithEasySlip(payload, apiKey) {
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
    if (v2Res.status !== 401 && v2Res.status !== 403) {
      throw new Error(v2Json?.message || "สลิปไม่ถูกต้อง หรือถูกใช้งานไปแล้ว");
    }
  }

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

async function notifyDiscordSlip(db, info) {
  try {
    const cfgSnap = await db.collection("admin").doc("config").get();
    const webhookUrl = cfgSnap.exists ? String(cfgSnap.data().webhookUrl || "").trim() : "";
    if (!webhookUrl) return;

    await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [{
          title: "มีสลิปเติมเงินรอตรวจสอบ (Zenith Hub)",
          color: 11032055,
          fields: [
            { name: "ผู้ใช้ Discord", value: `@${info.username} (${info.discordId || info.uid})`, inline: true },
            { name: "ยอดที่แจ้ง", value: `฿${info.amount.toFixed(2)}`, inline: true },
            { name: "ธนาคาร", value: info.bankName, inline: true },
            { name: "รหัสอ้างอิง (QR)", value: `\`${info.transRef}\``, inline: false }
          ],
          footer: { text: "เข้าหน้า #admin เพื่อดูรูปสลิปและกดอนุมัติเติมเงิน" },
          timestamp: new Date().toISOString()
        }]
      })
    });
  } catch {
    // ไม่ให้ webhook error ขวางการบันทึกสลิป
  }
}

async function sendAutoTopupWebhook(db, info) {
  try {
    const cfgSnap = await db.collection("admin").doc("config").get();
    const cfg = cfgSnap.exists ? cfgSnap.data() : {};
    const url = String(cfg.salesWebhookUrl || cfg.webhookUrl || "").trim();
    if (!url) return;

    const discordVal = info.discordId ? `<@${info.discordId}> (\`${info.discordId}\`)` : "-";
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [{
          title: "เติมเงินอัตโนมัติสำเร็จ (Zenith Hub)",
          color: 2278750,
          fields: [
            { name: "ผู้ใช้", value: `@${info.username || "Member"}`, inline: true },
            { name: "ยอดเติม", value: `+฿${Number(info.amount || 0).toFixed(2)}`, inline: true },
            { name: "เครดิตคงเหลือ", value: `฿${Number(info.newBalance || 0).toFixed(2)}`, inline: true },
            { name: "ช่องทาง", value: String(info.methodLabel || "Auto Topup"), inline: true },
            { name: "รหัสอ้างอิง", value: `\`${String(info.ref || "-")}\``, inline: true },
            { name: "Discord ID", value: discordVal, inline: false }
          ],
          footer: { text: "ระบบเติมเงินอัตโนมัติ 24 ชม. • zenith168.vercel.app" },
          timestamp: new Date().toISOString()
        }]
      })
    });
  } catch {
    // ไม่ให้ webhook error กระทบการเติมเงิน
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const decoded = await verifyUser(req);
    const uid = decoded.uid;
    const payload = String(req.body?.payload || "").trim();
    const claimedAmount = Math.round(Number(req.body?.amount || 0) * 100) / 100;
    const imageBase64 = typeof req.body?.image_base64 === "string" && req.body.image_base64.startsWith("data:image/")
      ? req.body.image_base64
      : "";
    const slipPreview = typeof req.body?.slipPreview === "string" && req.body.slipPreview.startsWith("data:image/")
      ? req.body.slipPreview.slice(0, 350000)
      : "";

    const { db, FieldValue } = getAdmin();
    await checkRateLimit(db, `topup_slip:${uid}`, 8, 60_000);
    const paySnap = await db.collection("site").doc("payment").get();
    const payConf = paySnap.exists ? paySnap.data() : {};
    const slipVerifyMode = payConf.slipVerifyMode || "xepht";

    // โหมด Xepht API ฟรี (Auto 100%)
    if (slipVerifyMode === "xepht") {
      if (!imageBase64 || imageBase64.length > 3_500_000) {
        return res.status(400).json({ error: "กรุณาอัปโหลดรูปสลิปขนาดไม่เกิน 3MB" });
      }
      const receiver_account = String(payConf.promptpayId || "").trim();
      const receiver_name = String(process.env.PROMPTPAY_RECEIVER_NAME || payConf.receiverName || "").trim();
      const safeCustomerId = `zenith:${uid}`.replace(/[^a-zA-Z0-9:_@.-]/g, "_").slice(0, 128);

      const xephtJson = await verifyWithXepht({
        image_base64: imageBase64,
        amount: Number.isFinite(claimedAmount) && claimedAmount > 0 ? claimedAmount : 0,
        receiver_account,
        receiver_name,
        customer_id: safeCustomerId
      });

      if (xephtJson?.data?.is_duplicate === true || xephtJson?.data?.is_retry === true) {
        return res.status(400).json({ error: "สลิปใบนี้ถูกใช้งานไปแล้ว" });
      }

      const transRef = String(xephtJson?.data?.trans_ref || xephtJson?.data?.rawSlip?.transRef || "").trim();
      const amount = Math.round(Number(xephtJson?.data?.amountInSlip ?? xephtJson?.data?.rawSlip?.amount?.amount ?? 0) * 100) / 100;

      if (!transRef || !Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ error: "ข้อมูลยอดเงินหรือรหัสอ้างอิงในสลิปไม่ถูกต้อง" });
      }

      const slipRef = db.collection("used_slips").doc(transRef);
      let newBalance = 0;
      let whUsername = decoded.username || uid;
      let whDiscordId = decoded.discordId || "";

      await db.runTransaction(async (tx) => {
        const sSnap = await tx.get(slipRef);
        if (sSnap.exists) {
          throw new Error("สลิปใบนี้ถูกเติมเงินไปแล้ว (ห้ามใช้สลิปซ้ำ)");
        }
        const userRef = db.collection("users").doc(uid);
        const statsRef = db.collection("site").doc("stats");
        const [uSnap, stSnap] = await Promise.all([tx.get(userRef), tx.get(statsRef)]);
        const uData = uSnap.exists ? uSnap.data() : {};
        whUsername = decoded.username || uData.username || uid;
        whDiscordId = decoded.discordId || uData.discordId || "";
        const prevBal = Number(uData.balance) || 0;
        const prevTopup = Number(uData.totalTopup) || 0;
        newBalance = Math.round((prevBal + amount) * 100) / 100;

        tx.set(slipRef, {
          uid,
          amount,
          provider: "xepht",
          at: FieldValue.serverTimestamp()
        });
        tx.set(userRef, {
          balance: newBalance,
          totalTopup: Math.round((prevTopup + amount) * 100) / 100,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        tx.set(statsRef, {
          totalTopupVolume: Math.round(((stSnap.exists ? (Number(stSnap.data().totalTopupVolume) || 0) : 0) + amount) * 100) / 100,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        tx.set(userRef.collection("topups").doc(), {
          method: "promptpay_xepht",
          ref: transRef,
          amount,
          at: FieldValue.serverTimestamp()
        });
      });

      await sendAutoTopupWebhook(db, {
        username: whUsername,
        discordId: whDiscordId,
        amount,
        newBalance,
        methodLabel: "PromptPay (Xepht Auto)",
        ref: transRef
      });

      return res.status(200).json({ ok: true, amount, newBalance, transRef });
    }

    if (!payload || payload.length < 15 || payload.length > 300) {
      return res.status(400).json({ error: "ไม่พบข้อมูล QR Code ที่ถูกต้องจากสลิป" });
    }

    // โหมดตรวจสลิปเองฟรี (0 บาท):
    // 1) ตรวจ CRC16 + แยก transRef กันสลิปซ้ำ
    // 2) ถ้ามีแจ้งเตือนเงินเข้าจริงจาก /api/bank-webhook ที่ยอดตรงกัน (ภายใน 60 นาที) -> เติมเงินให้อัตโนมัติทันที!
    // 3) ถ้ายังไม่พบยอดแจ้งเตือน -> ส่งเข้าคิว pending_slips ให้แอดมินกดอนุมัติใน #admin
    if (slipVerifyMode === "manual") {
      const parsed = parseThaiSlipQr(payload);
      if (!parsed) {
        return res.status(400).json({ error: "QR Code บนสลิปไม่ผ่านมาตรฐานธนาคาร (CRC ไม่ถูกต้อง)" });
      }
      if (!Number.isFinite(claimedAmount) || claimedAmount <= 0 || claimedAmount > 100000) {
        return res.status(400).json({ error: "กรุณาระบุจำนวนเงินที่โอนให้ถูกต้อง (1 - 100,000 บาท)" });
      }

      const userSnap = await db.collection("users").doc(uid).get();
      const userData = userSnap.exists ? userSnap.data() : {};
      const username = decoded.username || userData.username || uid;
      const discordId = decoded.discordId || userData.discordId || "";

      const usedRef = db.collection("used_slips").doc(parsed.transRef);
      const pendingRef = db.collection("pending_slips").doc(parsed.transRef);

      const cutoffMs = Date.now() - 60 * 60 * 1000;
      const depSnap = await db.collection("bank_deposits")
        .where("status", "==", "unmatched")
        .where("amount", "==", claimedAmount)
        .limit(10)
        .get();
      const matchedDepDoc = depSnap.docs.find((d) => (Number(d.data().createdAtMs) || 0) >= cutoffMs) || null;

      if (matchedDepDoc) {
        let newBalance = 0;
        await db.runTransaction(async (tx) => {
          const [uSnap, dSnap] = await Promise.all([tx.get(usedRef), tx.get(matchedDepDoc.ref)]);
          if (uSnap.exists) {
            throw new Error("สลิปใบนี้ถูกเติมเงินไปแล้ว (ห้ามใช้สลิปซ้ำ)");
          }
          if (!dSnap.exists || dSnap.data()?.status !== "unmatched") {
            throw new Error("ยอดเงินแจ้งเตือนถูกจับคู่ไปแล้ว กรุณากดยืนยันอีกครั้ง");
          }
          const uDocRef = db.collection("users").doc(uid);
          const statsRef = db.collection("site").doc("stats");
          const [uDocSnap, stSnap] = await Promise.all([tx.get(uDocRef), tx.get(statsRef)]);
          const prevBal = uDocSnap.exists ? (Number(uDocSnap.data().balance) || 0) : 0;
          const prevTopup = uDocSnap.exists ? (Number(uDocSnap.data().totalTopup) || 0) : 0;
          newBalance = Math.round((prevBal + claimedAmount) * 100) / 100;

          tx.update(matchedDepDoc.ref, {
            status: "matched",
            matchedUid: uid,
            matchedTransRef: parsed.transRef,
            matchedAt: FieldValue.serverTimestamp()
          });
          tx.set(usedRef, {
            uid,
            amount: claimedAmount,
            payload,
            autoMatchedDepositId: matchedDepDoc.id,
            at: FieldValue.serverTimestamp()
          });
          tx.set(uDocRef, {
            balance: newBalance,
            totalTopup: Math.round((prevTopup + claimedAmount) * 100) / 100,
            updatedAt: FieldValue.serverTimestamp()
          }, { merge: true });
          tx.set(statsRef, {
            totalTopupVolume: Math.round(((stSnap.exists ? (Number(stSnap.data().totalTopupVolume) || 0) : 0) + claimedAmount) * 100) / 100,
            updatedAt: FieldValue.serverTimestamp()
          }, { merge: true });
          tx.set(uDocRef.collection("topups").doc(), {
            method: "promptpay_auto_webhook",
            ref: parsed.transRef,
            amount: claimedAmount,
            at: FieldValue.serverTimestamp()
          });
        });

        await sendAutoTopupWebhook(db, {
          username,
          discordId,
          amount: claimedAmount,
          newBalance,
          methodLabel: "PromptPay (Bank Webhook Auto)",
          ref: parsed.transRef
        });

        return res.status(200).json({
          ok: true,
          autoMatched: true,
          amount: claimedAmount,
          newBalance,
          transRef: parsed.transRef
        });
      }

      await db.runTransaction(async (tx) => {
        const [uSnap, pSnap] = await Promise.all([tx.get(usedRef), tx.get(pendingRef)]);
        if (uSnap.exists) {
          throw new Error("สลิปใบนี้ถูกเติมเงินไปแล้ว (ห้ามใช้สลิปซ้ำ)");
        }
        if (pSnap.exists && pSnap.data()?.status === "pending") {
          throw new Error("สลิปใบนี้ส่งรอตรวจสอบอยู่แล้ว กรุณารอแอดมินกดอนุมัติ");
        }
        tx.set(pendingRef, {
          uid,
          discordId,
          username,
          transRef: parsed.transRef,
          bankCode: parsed.bankCode,
          bankName: parsed.bankName,
          amount: claimedAmount,
          payload,
          slipPreview,
          status: "pending",
          createdAt: FieldValue.serverTimestamp()
        });
      });

      await notifyDiscordSlip(db, {
        uid,
        discordId,
        username,
        amount: claimedAmount,
        bankName: parsed.bankName,
        transRef: parsed.transRef
      });

      return res.status(200).json({
        ok: true,
        pending: true,
        transRef: parsed.transRef,
        bankName: parsed.bankName,
        amount: claimedAmount
      });
    }

    // โหมด EasySlip อัตโนมัติ
    const apiKey = process.env.EASYSLIP_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "แอดมินยังไม่ได้ตั้งค่า EASYSLIP_API_KEY ใน Vercel (หรือสลับเป็นโหมดตรวจสลิปเองฟรีใน #admin)" });
    }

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

    if (expectedName) {
      const rcvTh = String(raw?.receiver?.account?.name?.th || body?.data?.matchedAccount?.nameTh || "").toLowerCase();
      const rcvEn = String(raw?.receiver?.account?.name?.en || body?.data?.matchedAccount?.nameEn || "").toLowerCase();
      if (!rcvTh.includes(expectedName) && !rcvEn.includes(expectedName)) {
        return res.status(400).json({ error: "ชื่อผู้รับเงินในสลิปไม่ตรงกับบัญชีของทางร้าน" });
      }
    }

    const slipRef = db.collection("used_slips").doc(transRef);
    let newBalance = 0;
    let whUsername = decoded.username || uid;
    let whDiscordId = decoded.discordId || "";

    await db.runTransaction(async (tx) => {
      const sSnap = await tx.get(slipRef);
      if (sSnap.exists) {
        throw new Error("สลิปใบนี้ถูกเติมเงินไปแล้ว (ห้ามใช้สลิปซ้ำ)");
      }
      const userRef = db.collection("users").doc(uid);
      const statsRef = db.collection("site").doc("stats");
      const [uSnap, stSnap] = await Promise.all([tx.get(userRef), tx.get(statsRef)]);
      const uData = uSnap.exists ? uSnap.data() : {};
      whUsername = decoded.username || uData.username || uid;
      whDiscordId = decoded.discordId || uData.discordId || "";
      const prevBal = Number(uData.balance) || 0;
      const prevTopup = Number(uData.totalTopup) || 0;
      newBalance = Math.round((prevBal + amount) * 100) / 100;

      tx.set(slipRef, {
        uid,
        amount,
        payload,
        at: FieldValue.serverTimestamp()
      });
      tx.set(userRef, {
        balance: newBalance,
        totalTopup: Math.round((prevTopup + amount) * 100) / 100,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      tx.set(statsRef, {
        totalTopupVolume: Math.round(((stSnap.exists ? (Number(stSnap.data().totalTopupVolume) || 0) : 0) + amount) * 100) / 100,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      tx.set(userRef.collection("topups").doc(), {
        method: "promptpay_slip",
        ref: transRef,
        amount,
        at: FieldValue.serverTimestamp()
      });
    });

    await sendAutoTopupWebhook(db, {
      username: whUsername,
      discordId: whDiscordId,
      amount,
      newBalance,
      methodLabel: "PromptPay (EasySlip Auto)",
      ref: transRef
    });

    return res.status(200).json({ ok: true, amount, newBalance, transRef });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message || "ตรวจสอบสลิปไม่สำเร็จ" });
  }
}
