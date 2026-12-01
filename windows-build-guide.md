# RiseScope — Windows .exe بنانے کی گائیڈ (آپ کے PC پر)

> یہ .exe اس VM پر نہیں بن سکتا — Windows icon بنانے کے لیے Wine چاہیے جو یہاں نہیں ہے۔ آپ کے Fujitsu laptop (Windows) پر یہ 10 منٹ کا کام ہے۔

## چاہیے
- Windows PC (آپ کا Fujitsu laptop)
- Node.js 24 LTS — https://nodejs.org/ سے ڈاؤن لوڈ کر کے install کریں (LTS والا بٹن)
- RiseScope source zip — `risescope-windows-build.zip` (Muse سے لیں)

## Steps
1. Zip کو کسی folder میں extract کریں (مثلاً `C:\RiseScope\`)۔
2. Command Prompt کھولیں اور لکھیں:
   ```
   cd C:\RiseScope
   npm install
   ```
   (2–3 منٹ — internet چاہیے)
3. پھر:
   ```
   cd electron
   npm install
   npm run dist
   ```
   (3–5 منٹ — Electron ڈاؤن لوڈ ہوگا)
4. تیار .exe یہاں ملے گا:
   ```
   C:\RiseScope\electron\dist\RiseScope-win32-x64\RiseScope.exe
   ```
   اسی folder کو zip کر کے کسی کو بھی دے سکتے ہیں — install کی ضرورت نہیں، بس .exe چلائیں۔

## نوٹ
- پہلی بار چلانے پر Windows SmartScreen warning آ سکتا ہے — "More info" → "Run anyway"۔
- App کے اندر login کے لیے licence key چاہیے (demo key: `DEMO-2026-RISE-SCOPE`)۔
- Admin panel پہلی بار کھولنے پر admin password خود set کریں — کوئی default password نہیں ہے۔
- YouTube API key کے بغیر app demo data پر چلتا ہے؛ اصلی data کے لیے key env var میں لگانی ہوگی (website deploy کے وقت)۔
