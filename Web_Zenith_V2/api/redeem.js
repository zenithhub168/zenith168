import crypto from "node:crypto";
import { getAdmin, verifyUser, checkRateLimit, issueZenithShopKeys } from "./_firebase.js";

const ADMIN_EMAIL = "zenithhub42@gmail.com";
const COOLDOWN_MS = 24 * 60 * 60 * 1000;

function maskName(name) {
  const s = String(name || "User").trim();
  if (s.length <= 2) return s[0] + "*";
  return s.slice(0, 2) + "***" + (s.length > 5 ? s.slice(-1) : "");
}

function todayKey() {
  const d = new Date(Date.now() + 7 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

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
    const isAdmin = decoded.email === ADMIN_EMAIL && decoded.firebase?.sign_in_provider === "password";
    const action = String(req.body?.action || "").trim();
    const { db, FieldValue } = getAdmin();

    await checkRateLimit(db, `redeem:${uid}:${action}`, 8, 60_000);

    const userRef = db.collection("users").doc(uid);

    // 1. รับคีย์แจกฟรีฝั่งเซิร์ฟเวอร์ (ป้องกันคนดูดคีย์ล่วงหน้า 100%)
    if (action === "claimGiveaway") {
      const gid = String(req.body?.gid || "").trim();
      if (!gid) return res.status(400).json({ error: "ไม่พบรหัสงานแจก" });

      const gRef = db.collection("giveaways").doc(gid);
      const cdRef = userRef.collection("cd").doc("state");

      const out = await db.runTransaction(async (tx) => {
        const [uSnap, gSnap, cdSnap] = await Promise.all([
          tx.get(userRef),
          tx.get(gRef),
          tx.get(cdRef)
        ]);
        const uData = uSnap.exists ? uSnap.data() : {};
        if (uData.banned) throw new Error("บัญชีนี้ถูกระงับการใช้งาน");
        if (!gSnap.exists) throw new Error("ไม่พบงานแจกนี้");

        const gData = gSnap.data();
        if (gData.mode === "raffle") throw new Error("งานนี้เป็นกิจกรรมสุ่มผู้โชคดี");
        if (!gData.open) throw new Error("งานแจกนี้ปิดรับแล้ว");

        const startAtMs = Number(gData.startAtMs) || 0;
        if (startAtMs > 0 && Date.now() < startAtMs) {
          throw new Error("ยังไม่ถึงเวลาเปิดรับคีย์");
        }

        if (!isAdmin && cdSnap.exists) {
          const lastMs = cdSnap.data()?.last?.toMillis ? cdSnap.data().last.toMillis() : (Number(cdSnap.data()?.lastMs) || 0);
          if (lastMs > 0 && Date.now() - lastMs < COOLDOWN_MS) {
            throw new Error("คุณยังติดคูลดาวน์ 24 ชั่วโมง กรุณารอให้ครบเวลาก่อนรับคีย์ถัดไป");
          }
        }

        const next = Number(gData.next) || 0;
        const total = Number(gData.total) || 0;
        if (next >= total) throw new Error("คีย์ในงานแจกนี้หมดแล้ว");

        const kSnap = await tx.get(gRef.collection("keys").doc(String(next)));
        if (!kSnap.exists) throw new Error("ไม่พบข้อมูลคีย์ในลำดับนี้");
        const keyVal = String(kSnap.data().v || "").trim();

        tx.update(gRef, { next: next + 1 });
        tx.set(cdRef, { last: FieldValue.serverTimestamp(), lastMs: Date.now() });
        tx.set(userRef.collection("inbox").doc(), {
          type: "giveaway",
          gid,
          qty: 1,
          title: gData.title || "Giveaway Key",
          key: keyVal,
          at: FieldValue.serverTimestamp()
        });

        return { key: keyVal, title: gData.title || "Giveaway Key" };
      });

      return res.status(200).json({ ok: true, ...out });
    }

    // 2. สุ่มกล่องสุ่ม / กาชา (Mystery Box)
    if (action === "spinBox") {
      const bid = String(req.body?.bid || "").trim();
      if (!bid) return res.status(400).json({ error: "ไม่พบรหัสกล่องสุ่ม" });

      const boxRef = db.collection("boxes").doc(bid);
      const statsRef = db.collection("site").doc("stats");
      const settingsRef = db.collection("site").doc("settings");

      const out = await db.runTransaction(async (tx) => {
        const [uSnap, bSnap, sSnap, stSnap] = await Promise.all([
          tx.get(userRef),
          tx.get(boxRef),
          tx.get(statsRef),
          tx.get(settingsRef)
        ]);
        const uData = uSnap.exists ? uSnap.data() : {};
        if (uData.banned) throw new Error("บัญชีนี้ถูกระงับการใช้งาน");
        if (!bSnap.exists) throw new Error("ไม่พบกล่องสุ่มนี้");

        const bData = bSnap.data();
        if (!bData.open) throw new Error("กล่องสุ่มนี้ปิดชั่วคราว");

        const items = Array.isArray(bData.items) ? bData.items.filter((x) => (Number(x.weight) || 0) > 0) : [];
        if (items.length === 0) throw new Error("กล่องสุ่มนี้ยังไม่มีของรางวัล");

        const finalPrice = Math.max(0, Math.round((Number(bData.price) || 0) * 100) / 100);

        const prevBal = Number(uData.balance) || 0;
        if (prevBal < finalPrice) {
          throw new Error(`เครดิตไม่พอ (ต้องการ ฿${finalPrice.toFixed(2)})`);
        }

        const totalWeight = items.reduce((s, it) => s + Math.max(1, Math.round(Number(it.weight) * 100)), 0);
        let roll = crypto.randomInt(0, totalWeight);
        let chosen = items[items.length - 1];
        for (const it of items) {
          const w = Math.max(1, Math.round(Number(it.weight) * 100));
          if (roll < w) {
            chosen = it;
            break;
          }
          roll -= w;
        }

        let newBalance = Math.round((prevBal - finalPrice) * 100) / 100;
        let deliveredKey = "";
        let prizeLabel = chosen.label || "รางวัล";
        let prizeType = chosen.type || "empty";
        let creditWon = 0;
        const buyerName = decoded.username || uData.username || "Member";

        let apiPrizeSpec = null;
        if (prizeType === "product" && chosen.pid) {
          const pRef = db.collection("products").doc(String(chosen.pid));
          const pSnap = await tx.get(pRef);
          const pData = pSnap.exists ? pSnap.data() : null;
          const pNext = pData ? (Number(pData.next) || 0) : 0;
          const pTotal = pData ? (Number(pData.total) || 0) : 0;

          if (pData && pData.keyMode === "zenith_api" && pData.open !== false) {
            tx.update(pRef, { next: pNext + 1 });
            apiPrizeSpec = {
              pid: String(chosen.pid),
              guide: pData.guide || "",
              scriptId: String(pData.zenithScriptId || "").trim(),
              isPermanent: Boolean(pData.zenithIsPermanent),
              expiryDays: Number(pData.zenithExpiryDays) || 7,
              activateOnFirstUse: pData.zenithActivateOnFirstUse !== false,
              prefix: String(pData.zenithPrefix || "").trim(),
              discordId: String(uData.discordId || decoded.discordId || "").trim() || null,
              buyerName
            };
          } else if (pData && pNext < pTotal) {
            const kSnap = await tx.get(pRef.collection("keys").doc(String(pNext)));
            if (kSnap.exists) {
              deliveredKey = String(kSnap.data().v || "").trim();
              tx.update(pRef, { next: pNext + 1 });
              tx.set(userRef.collection("inbox").doc(), {
                type: "purchase",
                pid: chosen.pid,
                qty: 1,
                title: `[สุ่มได้] ${prizeLabel}`,
                price: finalPrice,
                guide: pData.guide || "",
                key: deliveredKey,
                reportStatus: "none",
                at: FieldValue.serverTimestamp()
              });
            }
          }

          if (!deliveredKey && !apiPrizeSpec) {
            prizeType = "credit";
            creditWon = finalPrice;
            prizeLabel = `สต็อกรางวัลหมด • คืนเครดิต ฿${finalPrice.toFixed(2)}`;
            newBalance = Math.round((newBalance + creditWon) * 100) / 100;
          }
        } else if (prizeType === "credit") {
          creditWon = Math.max(0, Math.round((Number(chosen.amount) || 0) * 100) / 100);
          newBalance = Math.round((newBalance + creditWon) * 100) / 100;
        }

        tx.set(userRef, {
          balance: newBalance,
          totalSpent: Math.round(((Number(uData.totalSpent) || 0) + finalPrice) * 100) / 100,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });

        tx.update(boxRef, { totalSpins: (Number(bData.totalSpins) || 0) + 1 });

        const prevStats = sSnap.exists ? sSnap.data() : {};
        const day = todayKey();
        const prevRecent = Array.isArray(prevStats.recentOrders) ? prevStats.recentOrders : [];
        tx.set(statsRef, {
          totalOrders: (Number(prevStats.totalOrders) || 0) + 1,
          totalRevenue: Math.round(((Number(prevStats.totalRevenue) || 0) + finalPrice) * 100) / 100,
          dailyRevenue: {
            ...(prevStats.dailyRevenue || {}),
            [day]: Math.round(((Number(prevStats.dailyRevenue?.[day]) || 0) + finalPrice) * 100) / 100
          },
          recentOrders: [
            {
              title: `[สุ่ม] ${prizeLabel}`,
              qty: 1,
              price: finalPrice,
              buyer: maskName(buyerName),
              atMs: Date.now()
            },
            ...prevRecent
          ].slice(0, 8),
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });

        return {
          prizeType,
          prizeLabel,
          rarity: chosen.rarity || "normal",
          key: deliveredKey,
          creditWon,
          newBalance,
          paid: finalPrice,
          apiPrizeSpec
        };
      });

      if (out.apiPrizeSpec) {
        const sp = out.apiPrizeSpec;
        delete out.apiPrizeSpec;
        try {
          const keys = await issueZenithShopKeys(db, {
            scriptId: sp.scriptId,
            count: 1,
            isPermanent: sp.isPermanent,
            expiryDays: sp.expiryDays,
            activateOnFirstUse: sp.activateOnFirstUse,
            prefix: sp.prefix,
            discordId: sp.discordId,
            note: `Zenith Gacha: ${out.prizeLabel} (@${sp.buyerName})`
          });
          out.key = keys[0] || "";
          await userRef.collection("inbox").add({
            type: "purchase",
            pid: sp.pid,
            qty: 1,
            title: `[สุ่มได้] ${out.prizeLabel}`,
            price: out.paid,
            guide: sp.guide,
            key: out.key,
            reportStatus: "none",
            at: FieldValue.serverTimestamp()
          });
        } catch (apiErr) {
          const day = todayKey();
          const refunded = await db.runTransaction(async (tx) => {
            const pRef = db.collection("products").doc(sp.pid);
            const [uS, pS, bS, sS] = await Promise.all([
              tx.get(userRef),
              tx.get(pRef),
              tx.get(boxRef),
              tx.get(statsRef)
            ]);
            let nb = 0;
            if (uS.exists) {
              const cur = Number(uS.data().balance) || 0;
              const curSpent = Number(uS.data().totalSpent) || 0;
              nb = Math.round((cur + out.paid) * 100) / 100;
              tx.set(userRef, {
                balance: nb,
                totalSpent: Math.max(0, Math.round((curSpent - out.paid) * 100) / 100),
                updatedAt: FieldValue.serverTimestamp()
              }, { merge: true });
            }
            if (pS.exists) {
              tx.update(pRef, { next: Math.max(0, (Number(pS.data().next) || 0) - 1) });
            }
            if (bS.exists) {
              tx.update(boxRef, { totalSpins: Math.max(0, (Number(bS.data().totalSpins) || 0) - 1) });
            }
            if (sS.exists) {
              const prev = sS.data();
              const prevDay = Number(prev.dailyRevenue?.[day]) || 0;
              tx.set(statsRef, {
                totalOrders: Math.max(0, (Number(prev.totalOrders) || 0) - 1),
                totalRevenue: Math.max(0, Math.round(((Number(prev.totalRevenue) || 0) - out.paid) * 100) / 100),
                dailyRevenue: {
                  ...(prev.dailyRevenue || {}),
                  [day]: Math.max(0, Math.round((prevDay - out.paid) * 100) / 100)
                },
                updatedAt: FieldValue.serverTimestamp()
              }, { merge: true });
            }
            return nb;
          });
          out.prizeType = "credit";
          out.creditWon = out.paid;
          out.prizeLabel = `สร้างคีย์ API ไม่สำเร็จ • คืนเครดิต ฿${out.paid.toFixed(2)}`;
          out.newBalance = refunded;
          out.apiError = apiErr?.message || "";
        }
      }

      return res.status(200).json({ ok: true, ...out });
    }

    // 3. แลกโค้ดเครดิตฟรี (Redeem Code)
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

    // 4. แจ้งปัญหาสินค้า / ขอเคลม (Report Issue)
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
        footer: { text: "เข้าหน้า #admin → สลิป & แจ้งเคลม เพื่อส่งคีย์ใหม่" },
        timestamp: new Date().toISOString()
      });

      return res.status(200).json({ ok: true, reportId: reportRef.id });
    }

    // 5. ส่งรีวิวสินค้าหลังซื้อ (1 ออเดอร์ / 1 รีวิว)
    if (action === "submitReview") {
      const inboxId = String(req.body?.inboxId || "").trim();
      const rating = Math.round(Number(req.body?.rating) || 0);
      const comment = String(req.body?.comment || "").trim().slice(0, 220);
      if (!inboxId) return res.status(400).json({ error: "ไม่พบรายการคำสั่งซื้อ" });
      if (rating < 1 || rating > 5) return res.status(400).json({ error: "กรุณาให้คะแนน 1-5 ดาว" });
      if (!comment) return res.status(400).json({ error: "กรุณาพิมพ์ข้อความรีวิว" });

      const inboxRef = userRef.collection("inbox").doc(inboxId);
      const reviewRef = db.collection("reviews").doc();

      await db.runTransaction(async (tx) => {
        const [uSnap, iSnap] = await Promise.all([tx.get(userRef), tx.get(inboxRef)]);
        if (!iSnap.exists) throw new Error("ไม่พบรายการสั่งซื้อนี้");
        const iData = iSnap.data();
        if (iData.type !== "purchase") throw new Error("รีวิวได้เฉพาะรายการที่สั่งซื้อเท่านั้น");
        if (iData.reviewed) throw new Error("รายการนี้ถูกรีวิวไปแล้ว");

        const uData = uSnap.exists ? uSnap.data() : {};
        if (uData.banned) throw new Error("บัญชีนี้ถูกระงับการใช้งาน");
        const rawName = String(decoded.username || uData.username || "user");
        const buyer = maskName(rawName);

        tx.set(reviewRef, {
          uid,
          buyer,
          inboxId,
          productId: iData.productId || "",
          productTitle: iData.title || "Product Key",
          rating,
          comment,
          atMs: Date.now(),
          createdAt: FieldValue.serverTimestamp()
        });
        tx.set(inboxRef, {
          reviewed: true,
          reviewRating: rating,
          reviewId: reviewRef.id
        }, { merge: true });
      });

      return res.status(200).json({ ok: true, reviewId: reviewRef.id });
    }

    return res.status(400).json({ error: "คำสั่งไม่ถูกต้อง" });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message || "ดำเนินการไม่สำเร็จ" });
  }
}
