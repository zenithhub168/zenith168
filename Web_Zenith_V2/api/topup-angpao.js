import { getAdmin, verifyUser, checkRateLimit } from "./_firebase.js";

function extractVoucherCode(input) {
  const str = String(input || "").trim();
  const match = str.match(/[?&]v=([a-zA-Z0-9_-]+)/);
  if (match) return match[1];
  if (/^[a-zA-Z0-9_-]{10,64}$/.test(str)) return str;
  return null;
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
    const { url } = req.body || {};
    const voucherCode = extractVoucherCode(url);

    if (!voucherCode) {
      return res.status(400).json({ error: "รูปแบบลิงก์ซองของขวัญ TrueMoney ไม่ถูกต้อง" });
    }

    const { db, FieldValue } = getAdmin();
    await checkRateLimit(db, `topup_angpao:${uid}`, 8, 60_000);

    // ดึงเบอร์รับซองจาก Env หรือการตั้งค่าของแอดมิน
    let mobile = (process.env.TRUEMONEY_PHONE || "").replace(/\D/g, "");
    if (!mobile) {
      const paySnap = await db.collection("site").doc("payment").get();
      if (paySnap.exists) {
        mobile = String(paySnap.data().truemoneyPhone || "").replace(/\D/g, "");
      }
    }
    if (!/^0\d{9}$/.test(mobile)) {
      return res.status(500).json({ error: "แอดมินยังไม่ได้ตั้งค่าเบอร์รับซองอั่งเปา TrueMoney" });
    }

    // เช็กซองซ้ำเบื้องต้น
    const usedRef = db.collection("used_vouchers").doc(voucherCode);
    const usedCheck = await usedRef.get();
    if (usedCheck.exists) {
      return res.status(400).json({ error: "ลิงก์ซองอั่งเปานี้ถูกใช้งานไปแล้ว" });
    }

    const tmRes = await fetch(`https://gift.truemoney.com/campaign/vouchers/${encodeURIComponent(voucherCode)}/redeem`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36"
      },
      body: JSON.stringify({ mobile, voucher_hash: voucherCode })
    });

    let tmData = null;
    try {
      tmData = await tmRes.json();
    } catch {
      return res.status(502).json({ error: "ไม่สามารถติดต่อระบบ TrueMoney ได้ในขณะนี้ กรุณาลองใหม่" });
    }

    const code = tmData?.status?.code || "";
    if (code !== "SUCCESS") {
      const mapMsg = {
        VOUCHER_OUT_OF_STOCK: "ซองอั่งเปานี้ถูกรับไปหมดแล้ว",
        VOUCHER_EXPIRED: "ซองอั่งเปานี้หมดอายุแล้ว",
        VOUCHER_NOT_FOUND: "ไม่พบซองอั่งเปานี้ กรุณาตรวจสอบลิงก์อีกครั้ง",
        CANNOT_GET_OWN_VOUCHER: "ไม่สามารถรับซองที่สร้างจากเบอร์เดียวกันกับร้านค้าได้"
      };
      return res.status(400).json({ error: mapMsg[code] || tmData?.status?.message || "รับซองอั่งเปาไม่สำเร็จ" });
    }

    const rawAmount = tmData?.data?.my_ticket?.amount_baht ?? tmData?.data?.voucher?.amount_baht ?? tmData?.data?.voucher?.amount;
    const amount = Math.round(Number(String(rawAmount).replace(/,/g, "")) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: "ไม่พบยอดเงินจากซองอั่งเปา" });
    }

    let newBalance = 0;
    let whUsername = decoded.username || uid;
    let whDiscordId = decoded.discordId || "";
    await db.runTransaction(async (tx) => {
      const uSnap = await tx.get(usedRef);
      if (uSnap.exists) {
        throw new Error("ลิงก์ซองอั่งเปานี้ถูกบันทึกไปแล้ว");
      }
      const userRef = db.collection("users").doc(uid);
      const statsRef = db.collection("site").doc("stats");
      const [userSnap, stSnap] = await Promise.all([tx.get(userRef), tx.get(statsRef)]);
      const userData = userSnap.exists ? userSnap.data() : {};
      whUsername = decoded.username || userData.username || uid;
      whDiscordId = decoded.discordId || userData.discordId || "";
      const prevBal = Number(userData.balance) || 0;
      const prevTopup = Number(userData.totalTopup) || 0;
      newBalance = Math.round((prevBal + amount) * 100) / 100;

      tx.set(usedRef, {
        uid,
        amount,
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
        method: "truemoney_angpao",
        ref: voucherCode,
        amount,
        at: FieldValue.serverTimestamp()
      });
    });

    await sendAutoTopupWebhook(db, {
      username: whUsername,
      discordId: whDiscordId,
      amount,
      newBalance,
      methodLabel: "ซองอั่งเปา TrueMoney",
      ref: voucherCode
    });

    return res.status(200).json({ ok: true, amount, newBalance });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || "เกิดข้อผิดพลาดในการเติมเงินซองอั่งเปา" });
  }
}
