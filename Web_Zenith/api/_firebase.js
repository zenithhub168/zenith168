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
    throw new Error("ยังไม่ได้ตั้งค่า FIREBASE_SERVICE_ACCOUNT หรือ FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY ใน Vercel Environment Variables");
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
    const decoded = await auth.verifyIdToken(match[1]);
    return decoded;
  } catch {
    const err = new Error("เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่อีกครั้ง");
    err.status = 401;
    throw err;
  }
}
