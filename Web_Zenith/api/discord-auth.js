import { getAdmin } from "./_firebase.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const { code, redirect_uri } = req.body || {};
    if (!code || !redirect_uri) {
      return res.status(400).json({ error: "ข้อมูล code หรือ redirect_uri ไม่ครบ" });
    }

    const clientId = process.env.DISCORD_CLIENT_ID || "1520405120091816077";
    const clientSecret = process.env.DISCORD_CLIENT_SECRET;
    if (!clientSecret) {
      return res.status(500).json({ error: "ยังไม่ได้ตั้งค่า DISCORD_CLIENT_SECRET ใน Vercel" });
    }

    const tokenRes = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "authorization_code",
        code,
        redirect_uri
      })
    });

    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) {
      return res.status(400).json({ error: "ยืนยันตัวตนกับ Discord ไม่สำเร็จ กรุณาลองใหม่" });
    }

    const userRes = await fetch("https://discord.com/api/users/@me", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    const dUser = await userRes.json();
    if (!userRes.ok || !dUser.id) {
      return res.status(400).json({ error: "ดึงข้อมูลผู้ใช้ Discord ไม่สำเร็จ" });
    }

    const username = dUser.global_name || dUser.username || `User#${dUser.id}`;
    const uid = `discord:${dUser.id}`;
    const { auth, db, FieldValue } = getAdmin();

    await db.runTransaction(async (tx) => {
      const userRef = db.collection("users").doc(uid);
      const snap = await tx.get(userRef);
      if (!snap.exists) {
        tx.set(userRef, {
          discordId: dUser.id,
          username,
          avatar: dUser.avatar || "",
          balance: 0,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });
      } else {
        tx.update(userRef, {
          discordId: dUser.id,
          username,
          avatar: dUser.avatar || "",
          updatedAt: FieldValue.serverTimestamp()
        });
      }
      tx.set(userRef.collection("profile").doc("discord"), {
        id: dUser.id,
        username,
        avatar: dUser.avatar || "",
        updatedAt: FieldValue.serverTimestamp()
      });
    });

    const settingsSnap = await db.collection("site").doc("settings").get();
    const adminIds = settingsSnap.exists && Array.isArray(settingsSnap.data().adminDiscordIds)
      ? settingsSnap.data().adminDiscordIds.map((x) => String(x).trim())
      : [];
    const isDiscordAdmin = adminIds.includes(String(dUser.id));

    const customToken = await auth.createCustomToken(uid, {
      discordId: dUser.id,
      username,
      admin: isDiscordAdmin
    });

    return res.status(200).json({
      ok: true,
      token: customToken,
      user: { id: dUser.id, username, avatar: dUser.avatar || "" }
    });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || "เกิดข้อผิดพลาดในระบบล็อกอิน" });
  }
}
