import { getAdmin, verifyUser } from "./_firebase.js";

async function postWebhook(url, embed) {
  if (!url) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ embeds: [embed] })
    });
  } catch {
    // ไม่ให้ webhook error ขวางการทำงานหลัก
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const decoded = await verifyUser(req);
    const uid = decoded.uid;
    const action = String(req.body?.action || "").trim();
    const { db, FieldValue } = getAdmin();

    const userRef = db.collection("users").doc(uid);

    // 1. แลกโค้ดเครดิตฟรี (Redeem Code)
    if (action === "redeem") {
      const code = String(req.body?.code || "").trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "");
      if (!code) return res.status(400).json({ error: "กรุณากรอกโค้ดเครดิต" });

      const codeRef = db.collection("redeem_codes").doc(code);
      const claimRef = codeRef.collection("claims").doc(uid);

      const out = await db.runTransaction(async (tx) => {
        const [uSnap, cSnap, clSnap] = await Promise.all([
          tx.get(userRef),
          tx.get(codeRef),
          tx.get(claimRef)
        ]);
        const uData = uSnap.exists ? uSnap.data() : {};
        if (uData.banned) throw new Error("บัญชีนี้ถูกระงับการใช้งาน");
        if (!cSnap.exists) throw new Error("ไม่พบโค้ดเครดิตนี้");

        const cData = cSnap.data();
        if (!cData.open) throw new Error("โค้ดนี้ถูกปิดใช้งานแล้ว");
        if (cData.expiresAtMs && Date.now() > Number(cData.expiresAtMs)) {
          throw new Error("โค้ดนี้หมดอายุแล้ว");
        }
        const maxUses = Number(cData.maxUses) || 0;
        const used = Number(cData.used) || 0;
        if (maxUses > 0 && used >= maxUses) {
          throw new Error("โค้ดนี้ถูกใช้งานครบสิทธิ์แล้ว");
        }
        if (clSnap.exists) {
          throw new Error("คุณเคยใช้โค้ดนี้ไปแล้ว");
        }

        const amount = Math.round((Number(cData.amount) || 0) * 100) / 100;
        if (!Number.isFinite(amount) || amount <= 0) throw new Error("มูลค่าโค้ดไม่ถูกต้อง");

        const prevBal = Number(uData.balance) || 0;
        const newBalance = Math.round((prevBal + amount) * 100) / 100;

        tx.update(codeRef, { used: used + 1 });
        tx.set(claimRef, { uid, at: FieldValue.serverTimestamp() });
        tx.set(userRef, { balance: newBalance, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        tx.set(userRef.collection("topups").doc(), {
          method: "redeem_code",
          ref: code,
          amount,
          at: FieldValue.serverTimestamp()
        });

        return { amount, newBalance, code };
      });

      return res.status(200).json({ ok: true, ...out });
    }

    // 2. แจ้งปัญหาสินค้า / ขอเคลม (Report Issue)
    if (action === "report") {
      const inboxId = String(req.body?.inboxId || "").trim();
      const reason = String(req.body?.reason || "").trim().slice(0, 500);
      if (!inboxId || !reason) {
        return res.status(400).json({ error: "กรุณาระบุรายละเอียดปัญหา" });
      }

      const inboxRef = userRef.collection("inbox").doc(inboxId);
      const reportRef = db.collection("reports").doc();

      const info = await db.runTransaction(async (tx) => {
        const [uSnap, iSnap] = await Promise.all([tx.get(userRef), tx.get(inboxRef)]);
        if (!iSnap.exists) throw new Error("ไม่พบรายการสั่งซื้อนี้");
        const iData = iSnap.data();
        if (iData.reportStatus === "pending") {
          throw new Error("รายการนี้ส่งแจ้งปัญหาไว้แล้ว กรุณารอแอดมินตรวจสอบ");
        }
        const uData = uSnap.exists ? uSnap.data() : {};
        const username = decoded.username || uData.username || uid;

        tx.set(reportRef, {
          uid,
          username,
          inboxId,
          title: iData.title || "Product Key",
          key: iData.key || "",
          reason,
          status: "pending",
          createdAt: FieldValue.serverTimestamp()
        });
        tx.set(inboxRef, { reportStatus: "pending", reportId: reportRef.id }, { merge: true });

        return { username, title: iData.title || "Product Key", reason };
      });

      const cfgSnap = await db.collection("admin").doc("config").get();
      const webhookUrl = cfgSnap.exists ? String(cfgSnap.data().webhookUrl || "").trim() : "";
      await postWebhook(webhookUrl, {
        title: "มีรายการแจ้งปัญหาสินค้า / ขอเคลม",
        color: 15105570,
        fields: [
          { name: "ลูกค้า", value: `@${info.username}`, inline: true },
          { name: "สินค้า", value: info.title, inline: true },
          { name: "ปัญหาที่แจ้ง", value: info.reason, inline: false }
        ],
        footer: { text: "เข้าหน้า #admin → คำร้องแจ้งปัญหา เพื่อตรวจสอบและส่งคีย์ใหม่" },
        timestamp: new Date().toISOString()
      });

      return res.status(200).json({ ok: true, reportId: reportRef.id });
    }

    // 3. รีเซ็ต HWID ด้วยตัวเอง
    if (action === "resetHwid") {
      const keyStr = String(req.body?.key || "").trim();
      if (!keyStr || keyStr.length < 4 || keyStr.length > 200) {
        return res.status(400).json({ error: "กรุณาระบุคีย์ที่ต้องการรีเซ็ต HWID" });
      }

      const [settingsSnap, cfgSnap] = await Promise.all([
        db.collection("site").doc("settings").get(),
        db.collection("admin").doc("config").get()
      ]);
      const st = settingsSnap.exists ? settingsSnap.data() : {};
      const cfg = cfgSnap.exists ? cfgSnap.data() : {};
      const cost = Math.max(0, Math.round((Number(st.hwidResetCost) || 0) * 100) / 100);
      const cooldownHours = Math.max(0, Number(st.hwidResetCooldownHours ?? 24));
      const cooldownMs = cooldownHours * 3600 * 1000;

      // ตรวจสอบว่าคีย์นี้อยู่ใน Inbox ของผู้ใช้คนนี้จริง
      const inboxSnap = await userRef.collection("inbox").get();
      const ownsKey = inboxSnap.docs.some((d) => {
        const k = String(d.data().key || "");
        const rk = String(d.data().replacementKey || "");
        return k.split(/\r?\n/).includes(keyStr) || rk.split(/\r?\n/).includes(keyStr);
      });
      if (!ownsKey) {
        return res.status(403).json({ error: "ไม่พบคีย์นี้ในบัญชีของคุณ" });
      }

      const keyHashDocId = Buffer.from(keyStr).toString("base64url").slice(0, 120);
      const stateRef = db.collection("hwid_resets").doc(keyHashDocId);

      const out = await db.runTransaction(async (tx) => {
        const [uSnap, hSnap] = await Promise.all([tx.get(userRef), tx.get(stateRef)]);
        const uData = uSnap.exists ? uSnap.data() : {};
        if (uData.banned) throw new Error("บัญชีนี้ถูกระงับการใช้งาน");

        if (hSnap.exists && cooldownMs > 0) {
          const lastMs = Number(hSnap.data().lastResetMs) || 0;
          const remain = (lastMs + cooldownMs) - Date.now();
          if (remain > 0) {
            const hrs = Math.ceil(remain / 3600000);
            throw new Error(`คีย์นี้ติดคูลดาวน์ รีเซ็ตได้อีกครั้งในอีกประมาณ ${hrs} ชั่วโมง`);
          }
        }

        const prevBal = Number(uData.balance) || 0;
        if (cost > 0 && prevBal < cost) {
          throw new Error(`เครดิตไม่พอสำหรับค่าบริการรีเซ็ต HWID (ต้องการ ฿${cost.toFixed(2)})`);
        }

        const newBalance = Math.round((prevBal - cost) * 100) / 100;
        if (cost > 0) {
          tx.set(userRef, { balance: newBalance, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        }

        tx.set(stateRef, {
          uid,
          username: decoded.username || uData.username || uid,
          key: keyStr,
          cost,
          lastResetMs: Date.now(),
          count: (hSnap.exists ? (Number(hSnap.data().count) || 0) : 0) + 1,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });

        return { newBalance, cost, username: decoded.username || uData.username || uid };
      });

      const hwidWebhook = String(cfg.hwidWebhookUrl || cfg.webhookUrl || "").trim();
      await postWebhook(hwidWebhook, {
        title: "คำขอ Reset HWID (Zenith Hub)",
        color: 5793266,
        fields: [
          { name: "ผู้ใช้", value: `@${out.username}`, inline: true },
          { name: "ค่าบริการ", value: out.cost > 0 ? `฿${out.cost.toFixed(2)}` : "ฟรี", inline: true },
          { name: "Key", value: `\`${keyStr}\``, inline: false }
        ],
        timestamp: new Date().toISOString()
      });

      return res.status(200).json({ ok: true, ...out });
    }

    return res.status(400).json({ error: "คำสั่งไม่ถูกต้อง" });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message || "ดำเนินการไม่สำเร็จ" });
  }
}
