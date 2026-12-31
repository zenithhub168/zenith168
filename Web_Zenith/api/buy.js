import { getAdmin, verifyUser, checkRateLimit, issueZenithShopKeys } from "./_firebase.js";

function maskName(name) {
  const s = String(name || "User").trim();
  if (s.length <= 2) return s[0] + "*";
  return s.slice(0, 2) + "***" + (s.length > 5 ? s.slice(-1) : "");
}

function todayKey() {
  const d = new Date(Date.now() + 7 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

function pruneDailyMap(mapObj) {
  const entries = Object.entries(mapObj || {}).sort((a, b) => a[0].localeCompare(b[0]));
  return Object.fromEntries(entries.slice(-35));
}

async function sendSalesWebhook(db, info) {
  try {
    const cfgSnap = await db.collection("admin").doc("config").get();
    const cfg = cfgSnap.exists ? cfgSnap.data() : {};
    const url = String(cfg.salesWebhookUrl || cfg.webhookUrl || "").trim();
    if (!url) return;

    const discordVal = info.discordId ? `<@${info.discordId}> (\`${info.discordId}\`)` : "-";
    const keyVal = info.key ? `\`\`\`\n${String(info.key).slice(0, 1000)}\n\`\`\`` : "-";

    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [{
          title: "สั่งซื้อสินค้าสำเร็จ (Zenith Hub)",
          color: 11032055,
          fields: [
            { name: "สินค้า", value: `${info.title} (x${info.qty})`, inline: true },
            { name: "ยอดชำระ", value: `฿${info.price.toFixed(2)}`, inline: true },
            { name: "ผู้ซื้อ", value: `@${info.buyer}`, inline: true },
            { name: "Discord ID", value: discordVal, inline: false },
            { name: "คีย์ที่ได้รับ", value: keyVal, inline: false }
          ],
          footer: { text: "จัดส่งคีย์อัตโนมัติ 24 ชม. • zenith168.vercel.app" },
          timestamp: new Date().toISOString()
        }]
      })
    });
  } catch {
    // ไม่ให้ webhook error กระทบคำสั่งซื้อ
  }
}

async function sendLowStockWebhook(db, title, left) {
  try {
    const cfgSnap = await db.collection("admin").doc("config").get();
    const cfg = cfgSnap.exists ? cfgSnap.data() : {};
    const url = String(cfg.webhookUrl || cfg.salesWebhookUrl || "").trim();
    if (!url) return;

    const isOut = left <= 0;
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [{
          title: isOut ? "แจ้งเตือนสต็อกหมด! (Zenith Hub)" : "แจ้งเตือนสต็อกใกล้หมด (Zenith Hub)",
          color: isOut ? 15158332 : 16098851,
          fields: [
            { name: "สินค้า", value: String(title || "Product"), inline: true },
            { name: "คงเหลือ", value: `${Math.max(0, left)} ชิ้น`, inline: true }
          ],
          footer: { text: "กรุณาเติมคีย์เพิ่มในหน้า Admin • zenith168.vercel.app" },
          timestamp: new Date().toISOString()
        }]
      })
    });
  } catch {
    // ไม่ให้ webhook error กระทบคำสั่งซื้อ
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const decoded = await verifyUser(req);
    const uid = decoded.uid;
    const pid = String(req.body?.pid || "").trim();
    const qty = Math.max(1, Math.min(20, Math.floor(Number(req.body?.qty) || 1)));
    const couponCode = String(req.body?.couponCode || "").trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "");

    if (!pid) {
      return res.status(400).json({ error: "ไม่พบรหัสสินค้า" });
    }

    const { db, FieldValue } = getAdmin();
    await checkRateLimit(db, `buy:${uid}`, 12, 60_000);

    const productRef = db.collection("products").doc(pid);
    const userRef = db.collection("users").doc(uid);
    const statsRef = db.collection("site").doc("stats");
    const settingsRef = db.collection("site").doc("settings");

    const result = await db.runTransaction(async (tx) => {
      const reads = [tx.get(productRef), tx.get(userRef), tx.get(statsRef), tx.get(settingsRef)];
      let couponRef = null;
      let couponClaimRef = null;
      if (couponCode) {
        couponRef = db.collection("coupons").doc(couponCode);
        couponClaimRef = couponRef.collection("usedBy").doc(uid);
        reads.push(tx.get(couponRef), tx.get(couponClaimRef));
      }

      const snaps = await Promise.all(reads);
      const pSnap = snaps[0];
      const uSnap = snaps[1];
      const sSnap = snaps[2];
      const stSnap = snaps[3];
      const cSnap = couponCode ? snaps[4] : null;
      const cClaimSnap = couponCode ? snaps[5] : null;

      if (!pSnap.exists) throw new Error("ไม่พบสินค้านี้");
      const uData = uSnap.exists ? uSnap.data() : {};
      if (uData.banned) throw new Error("บัญชีนี้ถูกระงับการใช้งาน กรุณาติดต่อแอดมิน");

      const pData = pSnap.data();
      if (!pData.open) throw new Error("สินค้านี้ปิดการขายชั่วคราว");

      const isApiProduct = pData.keyMode === "zenith_api";
      const next = Number(pData.next) || 0;
      const total = Number(pData.total) || 0;
      if (!isApiProduct) {
        const left = Math.max(0, total - next);
        if (left <= 0) throw new Error("สินค้านี้หมดสต็อกแล้ว");
        if (qty > left) throw new Error(`สินค้าเหลือเพียง ${left} ชิ้น`);
      }

      const basePrice = Math.round((Number(pData.price) || 0) * 100) / 100;
      const origPrice = Math.round((Number(pData.originalPrice) || 0) * 100) / 100;
      const saleEndsAtMs = Number(pData.saleEndsAtMs) || 0;
      const isSaleExpired = origPrice > basePrice && saleEndsAtMs > 0 && Date.now() >= saleEndsAtMs;
      const unitPrice = isSaleExpired ? origPrice : basePrice;
      const subtotal = Math.round((unitPrice * qty) * 100) / 100;

      let couponDiscount = 0;
      if (couponCode) {
        if (!cSnap || !cSnap.exists) throw new Error("ไม่พบโค้ดส่วนลดนี้");
        const cData = cSnap.data();
        if (!cData.open) throw new Error("โค้ดส่วนลดนี้ถูกปิดใช้งานแล้ว");
        if (cData.expiresAtMs && Date.now() > Number(cData.expiresAtMs)) {
          throw new Error("โค้ดส่วนลดนี้หมดอายุแล้ว");
        }
        const maxUses = Number(cData.maxUses) || 0;
        const used = Number(cData.used) || 0;
        if (maxUses > 0 && used >= maxUses) {
          throw new Error("โค้ดส่วนลดนี้ถูกใช้ครบสิทธิ์แล้ว");
        }
        if (cClaimSnap && cClaimSnap.exists) {
          throw new Error("คุณใช้โค้ดส่วนลดนี้ไปแล้ว");
        }
        const minSpend = Number(cData.minSpend) || 0;
        if (subtotal < minSpend) {
          throw new Error(`โค้ดนี้ใช้ได้เมื่อซื้อขั้นต่ำ ฿${minSpend.toFixed(2)}`);
        }
        const cVal = Number(cData.value) || 0;
        if (cData.type === "percent") {
          couponDiscount = Math.round((subtotal * Math.min(100, Math.max(0, cVal)) / 100) * 100) / 100;
        } else {
          couponDiscount = Math.round(Math.max(0, cVal) * 100) / 100;
        }
      }

      const discount = Math.min(subtotal, Math.round(couponDiscount * 100) / 100);
      const totalPrice = Math.max(0, Math.round((subtotal - discount) * 100) / 100);
      const balance = Number(uData.balance) || 0;

      if (balance < totalPrice) {
        throw new Error(`ยอดเงินไม่เพียงพอ (ขาดอีก ${(totalPrice - balance).toFixed(2)} บาท)`);
      }

      let deliveredKey = "";
      if (!isApiProduct) {
        const keyRefs = Array.from({ length: qty }, (_, idx) => productRef.collection("keys").doc(String(next + idx)));
        const keySnaps = await Promise.all(keyRefs.map((ref) => tx.get(ref)));
        if (keySnaps.some((s) => !s.exists)) {
          throw new Error("ไม่พบคีย์ในสต็อก กรุณาติดต่อแอดมิน");
        }
        deliveredKey = keySnaps.map((s) => String(s.data().v || "").trim()).filter(Boolean).join("\n");
      }

      const newBalance = Math.round((balance - totalPrice) * 100) / 100;
      const buyerName = decoded.username || uData.username || "Member";

      tx.update(productRef, { next: next + qty });
      tx.set(userRef, {
        balance: newBalance,
        totalSpent: Math.round(((Number(uData.totalSpent) || 0) + totalPrice) * 100) / 100,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });

      if (couponRef && cSnap) {
        tx.update(couponRef, { used: (Number(cSnap.data().used) || 0) + 1 });
        tx.set(couponClaimRef, { uid, at: FieldValue.serverTimestamp() });
      }

      if (isApiProduct) {
        return {
          isApiProduct: true,
          qty,
          newBalance,
          price: totalPrice,
          discount,
          title: pData.title || "Product Key",
          guide: pData.guide || "",
          buyer: buyerName,
          discordId: String(uData.discordId || decoded.discordId || "").trim() || null,
          zenithScriptId: String(pData.zenithScriptId || "").trim(),
          zenithIsPermanent: Boolean(pData.zenithIsPermanent),
          zenithExpiryDays: Number(pData.zenithExpiryDays) || 7,
          zenithActivateOnFirstUse: pData.zenithActivateOnFirstUse !== false,
          zenithPrefix: String(pData.zenithPrefix || "").trim()
        };
      }

      const inboxRef = userRef.collection("inbox").doc();
      tx.set(inboxRef, {
        type: "purchase",
        pid,
        qty,
        title: pData.title || "Product Key",
        price: totalPrice,
        discount,
        couponCode: couponCode || "",
        guide: pData.guide || "",
        key: deliveredKey,
        reportStatus: "none",
        at: FieldValue.serverTimestamp()
      });

      const orderRef = db.collection("orders").doc();
      const buyerDiscordId = String(uData.discordId || decoded.discordId || "").trim() || null;
      tx.set(orderRef, {
        uid,
        buyer: buyerName,
        discordId: buyerDiscordId,
        pid,
        qty,
        title: pData.title || "Product Key",
        price: totalPrice,
        discount,
        couponCode: couponCode || "",
        day: todayKey(),
        createdAtMs: Date.now(),
        at: FieldValue.serverTimestamp()
      });

      const prevStats = sSnap.exists ? sSnap.data() : {};
      const prevRecent = Array.isArray(prevStats.recentOrders) ? prevStats.recentOrders : [];
      const day = todayKey();
      const dailyRev = pruneDailyMap({
        ...(prevStats.dailyRevenue || {}),
        [day]: Math.round(((Number(prevStats.dailyRevenue?.[day]) || 0) + totalPrice) * 100) / 100
      });

      const nextRecent = [
        {
          title: pData.title || "Product Key",
          qty,
          price: totalPrice,
          buyer: maskName(buyerName),
          atMs: Date.now()
        },
        ...prevRecent
      ].slice(0, 8);

      tx.set(statsRef, {
        totalOrders: (Number(prevStats.totalOrders) || 0) + qty,
        totalRevenue: Math.round(((Number(prevStats.totalRevenue) || 0) + totalPrice) * 100) / 100,
        dailyRevenue: dailyRev,
        recentOrders: nextRecent,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });

      return {
        key: deliveredKey,
        qty,
        newBalance,
        price: totalPrice,
        discount,
        title: pData.title || "Product Key",
        guide: pData.guide || "",
        buyer: buyerName,
        discordId: buyerDiscordId,
        leftAfter: Math.max(0, total - (next + qty))
      };
    });

    let finalResult = result;
    if (result.isApiProduct) {
      let keys = [];
      try {
        keys = await issueZenithShopKeys(db, {
          scriptId: result.zenithScriptId,
          count: result.qty,
          isPermanent: result.zenithIsPermanent,
          expiryDays: result.zenithExpiryDays,
          activateOnFirstUse: result.zenithActivateOnFirstUse,
          prefix: result.zenithPrefix,
          discordId: result.discordId,
          note: `Web_Zenith: ${result.title} (@${result.buyer})`
        });
      } catch (apiErr) {
        // คืนเงินและสต็อกนับกลับกรณีสร้างคีย์จาก API ไม่สำเร็จ
        await db.runTransaction(async (tx) => {
          const [uS, pS] = await Promise.all([tx.get(userRef), tx.get(productRef)]);
          if (uS.exists) {
            const curBal = Number(uS.data().balance) || 0;
            const curSpent = Number(uS.data().totalSpent) || 0;
            tx.set(userRef, {
              balance: Math.round((curBal + result.price) * 100) / 100,
              totalSpent: Math.max(0, Math.round((curSpent - result.price) * 100) / 100),
              updatedAt: FieldValue.serverTimestamp()
            }, { merge: true });
          }
          if (pS.exists) {
            tx.update(productRef, { next: Math.max(0, (Number(pS.data().next) || 0) - result.qty) });
          }
          if (couponCode) {
            const cRef = db.collection("coupons").doc(couponCode);
            const cS = await tx.get(cRef);
            if (cS.exists) {
              tx.update(cRef, { used: Math.max(0, (Number(cS.data().used) || 0) - 1) });
            }
            tx.delete(cRef.collection("usedBy").doc(uid));
          }
        }).catch(() => {});
        throw apiErr;
      }

      const deliveredKey = keys.join("\n");
      await db.runTransaction(async (tx) => {
        const sSnap = await tx.get(statsRef);
        const inboxRef = userRef.collection("inbox").doc();
        tx.set(inboxRef, {
          type: "purchase",
          pid,
          qty: result.qty,
          title: result.title,
          price: result.price,
          discount: result.discount,
          couponCode: couponCode || "",
          guide: result.guide,
          key: deliveredKey,
          reportStatus: "none",
          at: FieldValue.serverTimestamp()
        });
        tx.set(db.collection("orders").doc(), {
          uid,
          buyer: result.buyer,
          discordId: result.discordId,
          pid,
          qty: result.qty,
          title: result.title,
          price: result.price,
          discount: result.discount,
          couponCode: couponCode || "",
          day: todayKey(),
          createdAtMs: Date.now(),
          at: FieldValue.serverTimestamp()
        });
        const prevStats = sSnap.exists ? sSnap.data() : {};
        const prevRecent = Array.isArray(prevStats.recentOrders) ? prevStats.recentOrders : [];
        const day = todayKey();
        tx.set(statsRef, {
          totalOrders: (Number(prevStats.totalOrders) || 0) + result.qty,
          totalRevenue: Math.round(((Number(prevStats.totalRevenue) || 0) + result.price) * 100) / 100,
          dailyRevenue: pruneDailyMap({
            ...(prevStats.dailyRevenue || {}),
            [day]: Math.round(((Number(prevStats.dailyRevenue?.[day]) || 0) + result.price) * 100) / 100
          }),
          recentOrders: [
            {
              title: result.title,
              qty: result.qty,
              price: result.price,
              buyer: maskName(result.buyer),
              atMs: Date.now()
            },
            ...prevRecent
          ].slice(0, 8),
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
      });

      finalResult = {
        key: deliveredKey,
        qty: result.qty,
        newBalance: result.newBalance,
        price: result.price,
        discount: result.discount,
        title: result.title,
        guide: result.guide,
        buyer: result.buyer,
        discordId: result.discordId
      };
    }

    await sendSalesWebhook(db, finalResult);
    if (typeof finalResult.leftAfter === "number" && finalResult.leftAfter <= 3) {
      await sendLowStockWebhook(db, finalResult.title, finalResult.leftAfter);
    }

    return res.status(200).json({ ok: true, ...finalResult });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message || "สั่งซื้อไม่สำเร็จ" });
  }
}
