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

export const DEFAULT_VIP_TIERS = [
  { name: "Silver VIP", minTopup: 100, discountPercent: 3 },
  { name: "Gold VIP", minTopup: 300, discountPercent: 5 },
  { name: "Diamond VIP", minTopup: 1000, discountPercent: 10 }
];

export function resolveVipTier(totalTopup, customTiers) {
  const topup = Number(totalTopup) || 0;
  const tiers = Array.isArray(customTiers) && customTiers.length > 0 ? customTiers : DEFAULT_VIP_TIERS;
  const sorted = [...tiers]
    .map((t) => ({
      name: String(t.name || "VIP"),
      minTopup: Math.max(0, Number(t.minTopup) || 0),
      discountPercent: Math.min(50, Math.max(0, Number(t.discountPercent) || 0))
    }))
    .filter((t) => t.minTopup > 0)
    .sort((a, b) => b.minTopup - a.minTopup);

  for (const tier of sorted) {
    if (topup >= tier.minTopup) return tier;
  }
  return { name: "Member", minTopup: 0, discountPercent: 0 };
}
