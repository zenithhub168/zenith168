import crypto from "node:crypto";
import admin from "firebase-admin";

function getCredential() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const parsed = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (parsed.private_key) {
      parsed.private_key = parsed.private_key.replace(/\\n/g, "\n");
    }
    return admin.credential.cert(parsed);
  }
  const projectId = process.env.FIREBASE_PROJECT_ID || "zenith-drops";
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY
    ? process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n")
    : undefined;

  if (!clientEmail || !privateKey) {
    throw new Error("ยังไม่ได้ตั้งค่า FIREBASE_SERVICE_ACCOUNT ใน Vercel Environment Variables");
  }
  return admin.credential.cert({ projectId, clientEmail, privateKey });
}

export function getAdmin() {
  if (!admin.apps.length) {
    admin.initializeApp({
      credential: getCredential()
    });
  }
  return {
    admin,
    db: admin.firestore(),
    auth: admin.auth(),
    FieldValue: admin.firestore.FieldValue
  };
}

export async function verifyUser(req) {
  const header = req.headers.authorization || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    const err = new Error("กรุณาเข้าสู่ระบบด้วย Discord ก่อนทำรายการ");
    err.status = 401;
    throw err;
  }
  const { auth } = getAdmin();
  try {
    return await auth.verifyIdToken(match[1]);
  } catch {
    const err = new Error("เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่อีกครั้ง");
    err.status = 401;
    throw err;
  }
}

export function keyDocId(rawKey) {
  return crypto.createHash("sha256").update(String(rawKey || "").trim()).digest("hex").slice(0, 40);
}

export async function checkRateLimit(db, bucketId, maxHits = 6, windowMs = 60_000) {
  const safeId = crypto.createHash("sha256").update(String(bucketId)).digest("hex").slice(0, 40);
  const ref = db.collection("rate_limits").doc(safeId);
  const now = Date.now();

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : null;
    if (!data || now >= (Number(data.resetAtMs) || 0)) {
      tx.set(ref, { hits: 1, resetAtMs: now + windowMs, updatedAtMs: now });
      return;
    }
    const hits = (Number(data.hits) || 0) + 1;
    if (hits > maxHits) {
      const waitSec = Math.max(1, Math.ceil(((Number(data.resetAtMs) || now) - now) / 1000));
      const err = new Error(`คุณทำรายการถี่เกินไป กรุณารออีก ${waitSec} วินาทีแล้วลองใหม่`);
      err.status = 429;
      throw err;
    }
    tx.update(ref, { hits, updatedAtMs: now });
  });
}

export async function getZenithKeyApiConfig(db) {
  const snap = await db.collection("admin").doc("config").get();
  const cfg = snap.exists ? snap.data() : {};
  const baseUrl = String(cfg.zenithKeyApiUrl || process.env.ZENITH_KEY_API_URL || "").trim().replace(/\/+$/, "");
  const apiKey = String(cfg.zenithKeyApiKey || process.env.ZENITH_KEY_API_KEY || "").trim();
  return { baseUrl, apiKey };
}

export async function issueZenithShopKeys(db, opts) {
  const { baseUrl, apiKey } = await getZenithKeyApiConfig(db);
  if (!baseUrl || !apiKey) {
    throw new Error("แอดมินยังไม่ได้ตั้งค่า Zenith Key API (URL / API Key)");
  }
  const scriptId = String(opts?.scriptId || "").trim();
  if (!scriptId) {
    throw new Error("สินค้านี้ยังไม่ได้ระบุ Script ID ของ Zenith Key API");
  }
  const count = Math.max(1, Math.min(20, Math.round(Number(opts?.count) || 1)));
  const payload = {
    scope: "script",
    scriptId,
    count,
    isPermanent: Boolean(opts?.isPermanent),
    expiryDays: Math.max(1, Number(opts?.expiryDays) || 7),
    activateOnFirstUse: opts?.activateOnFirstUse !== false,
    note: String(opts?.note || "Zenith Shop Order").slice(0, 400)
  };
  if (opts?.prefix) payload.prefix = String(opts.prefix).trim().slice(0, 16);
  if (opts?.discordId) payload.discordId = String(opts.discordId).trim().slice(0, 32);

  const resp = await fetch(`${baseUrl}/api/v1/shop/keys`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey
    },
    body: JSON.stringify(payload)
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data?.ok || !Array.isArray(data.keys) || data.keys.length < count) {
    throw new Error(data?.error || `สร้างคีย์จาก Zenith Key API ไม่สำเร็จ (${resp.status})`);
  }
  return data.keys.slice(0, count).map((k) => String(k).trim()).filter(Boolean);
}


