// ============================================================
// إعدادات Firebase — املأ القيم دي من مشروعك على Firebase
// ============================================================
// من أين تجيب القيم؟
// 1. ادخل على https://console.firebase.google.com وافتح مشروعك
// 2. دوس على أيقونة الترس (⚙️) ← إعدادات المشروع (Project settings)
// 3. انزل لتحت عند «تطبيقاتك» (Your apps) واختار تطبيق الويب
// 4. هتلاقي كود شكله كده:
//    const firebaseConfig = { apiKey: "...", authDomain: "...", ... }
// 5. انسخ القيم وحطها مكان علامات التنصيص الفاضية تحت.
//
// ملحوظة: قيم إعدادات الويب دي مش سرية (بتظهر في كود الموقع عادي)،
// والحماية الحقيقية بتكون من قواعد أمان Firestore (شوف README.md).
// ============================================================

export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyDj1Bd4OumPpKUx2tkGIytKa4sTMmtmm2Y",
  authDomain: "apple-exams.firebaseapp.com",
  projectId: "apple-exams",
  storageBucket: "apple-exams.firebasestorage.app",
  messagingSenderId: "68023222745",
  appId: "1:68023222745:web:fa6903bd4b8174c4d419c8"
};

// هل الإعدادات اتملت؟ (الموقع بيستخدمها عشان يعرض رسالة تنبيه لو فاضية)
export function isFirebaseConfigured() {
  return Boolean(FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.projectId);
}
