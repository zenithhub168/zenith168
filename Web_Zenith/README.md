# Zenith Hub — Storefront & Key Giveaway (Vercel + Firebase + EasySlip + TrueMoney)

ระบบร้านค้าขายคีย์อัตโนมัติ + เติมเงินผ่านสลิปธนาคาร (EasySlip) & ซองอั่งเปา TrueMoney + ระบบแจกคีย์ฟรี/สุ่มผู้โชคดีในเว็บเดียว

## โครงสร้างไฟล์สำหรับนำขึ้น GitHub / Vercel
- `index.html` — หน้าเว็บทั้งหมด (Main / Shop / Giveaways / Topup / Inbox / Admin)
- `ZenithHubLogo.png` — โลโก้เว็บไซต์
- `package.json` & `vercel.json` — ตั้งค่า Vercel Serverless Functions
- `api/_firebase.js` — เชื่อมต่อ Firebase Admin SDK
- `api/discord-auth.js` — ล็อกอิน Discord ผูกบัญชีถาวร (`uid = discord:<id>`)
- `api/topup-slip.js` — ตรวจสอบสลิปโอนเงินอัตโนมัติผ่าน EasySlip API (v2/v1)
- `api/topup-angpao.js` — รับซองของขวัญอั่งเปา TrueMoney อัตโนมัติ
- `api/buy.js` — ตัดเครดิตสั่งซื้อสินค้าและส่งคีย์เข้า Inbox แบบ Transaction
- `firestore.rules` — กฎความปลอดภัย Firestore (ล็อกไม่ให้ใครแก้ยอดเงิน `balance` หรือแอบดึงคีย์ขายจากหน้าเว็บ)

---

## ขั้นตอนการย้ายไปรันบน Vercel

### 1. อัปเดต `firestore.rules` ใน Firebase
1. เปิด **Firebase Console → Firestore Database → Rules**
2. วางเนื้อหาจากไฟล์ `firestore.rules` ทั้งหมดลงไปแล้วกด **Publish**

### 2. ดึงกุญแจ Firebase Service Account ☑️
1. ไปที่ **Firebase Console → Project settings (รูปฟันเฟือง) → แท็บ Service accounts**
2. กดปุ่ม **Generate new private key** เพื่อดาวน์โหลดไฟล์ `.json` เก็บไว้

### 3. นำโปรเจกต์ขึ้น GitHub & เชื่อม Vercel
1. อัปโหลดไฟล์ `index.html`, `ZenithHubLogo.png`, `package.json`, `vercel.json`, และโฟลเดอร์ `api/` ขึ้น GitHub Repository ของคุณ
2. เข้าเว็บ [vercel.com](https://vercel.com/) → **Add New → Project** → เลือก Import จาก GitHub Repository นั้น
3. ก่อนกด Deploy (หรือเข้าไปตั้งใน **Settings → Environment Variables**) ให้เพิ่มตัวแปรตามนี้:

| ชื่อตัวแปร (Name) | ค่าที่ต้องใส่ (Value) |
|---|---|
| `FIREBASE_SERVICE_ACCOUNT` | คัดลอกเนื้อหาในไฟล์ `.json` จากข้อ 2 ทั้งก้อนมาวางได้เลย |
| `DISCORD_CLIENT_ID` | `1520405120091816077` |
| `DISCORD_CLIENT_SECRET` | Client Secret จากหน้า Discord Developer Portal → OAuth2 |
| `EASYSLIP_API_KEY` | API Key ที่ได้จาก [developer.easyslip.com](https://developer.easyslip.com) |
| `TRUEMONEY_PHONE` | *(ตัวเลือกเสริม)* เบอร์ TrueMoney 10 หลักสำหรับรับซอง (ตั้งในหน้า `#admin` ได้เช่นกัน) |

4. กด **Deploy** แล้วจะได้ลิงก์เว็บจริง เช่น `https://your-project.vercel.app`

### 4. เพิ่มโดเมน Vercel ใน Firebase และ Discord
1. **Firebase Console → Authentication → Settings → Authorized domains**: กด Add domain เพิ่ม `your-project.vercel.app`
2. **Discord Developer Portal → OAuth2 → Redirects**: กด Add Redirect เพิ่ม `https://your-project.vercel.app/` และ `https://your-project.vercel.app` แล้วกด Save Changes

### 5. ตั้งค่ารับเงินและลงขายสินค้า
1. เข้าหน้า `https://your-project.vercel.app/#admin` ล็อกอินด้วยรหัสแอดมิน
2. กดปุ่ม **`ตั้งค่ารับเงิน`** → กรอกเบอร์/เลขบัตร PromptPay, ชื่อจริงบัญชีผู้รับ (สำหรับเทียบชื่อผู้รับในสลิป), และเบอร์รับซอง TrueMoney
3. กดปุ่ม **`+ เพิ่มสินค้าขาย`** → ตั้งราคาและวางสต็อกคีย์พร้อมขายได้ทันที!
