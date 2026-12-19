// ============================================================
// امتحانات التفاحة — منطق الموقع
// Firebase Firestore (modular SDK v10 عبر CDN)
// ============================================================
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getFirestore, collection, doc, getDoc, getDocs, addDoc, setDoc,
  updateDoc, deleteDoc, deleteField, query, where, limit, orderBy, serverTimestamp, Timestamp,
  writeBatch
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import {
  getAuth, signInWithEmailAndPassword, signInAnonymously, signOut, onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";

// ============================================================
// v41 — كود مضمّن (inlined): كان في ملفات منفصلة، اتضمّن هنا
// عشان الموقع بيتحمّل كملف واحد من GitHub Pages من غير استيراد
// ملفات محلية. (الدوال دي نقية — من غير Firebase ولا DOM —
// وبتتختبر بـ node من tests/ في شجرة التطوير.)
// ============================================================

// ---------- (أ) إعدادات Firebase — من firebase-config.js ----------
// (القيم دي مش سرية — بتظهر في كود الموقع عادي، والحماية من قواعد Firestore)
export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyDj1Bd4OumPpKUx2tkGIytKa4sTMmtmm2Y",
  authDomain: "apple-exams.firebaseapp.com",
  projectId: "apple-exams",
  storageBucket: "apple-exams.firebasestorage.app",
  messagingSenderId: "68023222745",
  appId: "1:68023222745:web:fa6903bd4b8174c4d419c8"
};

// المفتاح العام لإشعارات الموبايل (Web Push / VAPID) — ده مفتاح عام آمن يظهر في الكود،
// والمفتاح الخاص المقابل محفوظ برّه الموقع عند مرسل الإشعارات بس.
export const VAPID_PUBLIC_KEY = "BHS8071TY2J9dL0x8E1RGYyJBBxaz4dDlQOWD14SnEEbFrxZqxs56GA40s6lXKTl3bmmAkGH8_BN2la_0Pmah9o";

// هل الإعدادات اتملت؟ (الموقع بيستخدمها عشان يعرض رسالة تنبيه لو فاضية)
export function isFirebaseConfigured() {
  return Boolean(FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.projectId);
}

// ---------- (ب) جلسات الامتحان على السيرفر — من exam-session.js ----------
export const MAX_HIDDEN_TOTAL_MS = 180000;
// الحد الأقصى لعدد مرات فتح الكاميرا/المعرض لتصوير إجابة مقالي في المحاولة الواحدة.
// v54: حد المستر 30 لقطة (v51) + منطق v48: الحد لكل سؤال مقالي لوحده
// وبيتحسب باللقطات الناجحة بس — الإلغاء والفشل ما بياكلوش منه.
export const MAX_CAMERA_PICKS = 30;
export const MAX_PICKS_PER_QUESTION = 30;
// هدف ضغط صورة المقالي تحت سقف التسليم 850 ألف — سلّم الضغط بينزل
// بالجودة/العرض (بداية من 800 بكسل بتاعة المستر v52) لحد ما تدخل الهدف.
export const ESSAY_IMAGE_TARGET_MAX = 280000;
// فترة السماح لكل مرة خروج (من v36 — زي ما هي).
export const HIDE_GRACE_MS = 60000;

// معرّف مستند الجلسة: examSessions/{studentId}_{examId}
export function examSessionId(studentId, examId) {
  return `${studentId}_${examId}`;
}

// موعد نهاية الجلسة بالمللي ثانية — بيقبل Timestamp بتاع Firestore
// (toMillis) أو {seconds} أو Date أو رقم أو نص تاريخ. null لو مش معروف.
export function sessionEndsAtMs(sess) {
  const t = sess?.endsAt;
  if (t == null) return null;
  if (typeof t.toMillis === "function") return t.toMillis();
  if (typeof t.seconds === "number") return t.seconds * 1000;
  const d = t instanceof Date ? t : new Date(t);
  return isNaN(d.getTime()) ? null : d.getTime();
}

// وقت بدء الجلسة بالمللي ثانية (نفس أشكال الوقت اللي فوق) —
// بيرجع nowMs لو مش معروف (الجلسة لسه ما اتسجلتش على السيرفر).
export function sessionStartedAtMs(sess, nowMs) {
  const t = sess?.startedAt;
  if (t == null) return nowMs;
  if (typeof t.toMillis === "function") return t.toMillis();
  if (typeof t.seconds === "number") return t.seconds * 1000;
  const d = t instanceof Date ? t : new Date(t);
  return isNaN(d.getTime()) ? nowMs : d.getTime();
}

// الوقت المتبقي في الجلسة (ممكن يبقى سالب لو الوقت خلص).
export function sessionRemainingMs(endsAtMs, nowMs) {
  return endsAtMs - nowMs;
}

// قرار بدء الامتحان بناءً على الجلسة الموجودة (لو فيه):
// - { action: "create" }            مفيش جلسة — أنشئ واحدة جديدة بوقت كامل
// - { action: "resume", deadlineMs, startedAtMs }  جلسة نشطة — كمّل على نفس
//   الموعد النهائي من السيرفر (من غير وقت جديد)
// - { action: "expired" }           جلسة نشطة بس وقتها خلص — امنع الدخول
// - { action: "retake" }            الجلسة خلصت بس فهرس المحاولات فاضي
//   (المستر عمل «إعادة المحاولة») — ابدأ جلسة جديدة بوقت كامل
// ملحوظة: حالة «الجلسة خلصت + فهرس المحاولات موجود» (الطالب سلّم فعلًا)
// ما بتوصلش هنا أصلًا — فحص الفهرس في startExam بيمنعها الأول.
export function resolveSessionOnStart(sess, nowMs, durationMs) {
  if (!sess) return { action: "create" };
  if (sess.status === "active") {
    const endsAtMs = sessionEndsAtMs(sess);
    if (endsAtMs == null) return { action: "create" };
    if (endsAtMs <= nowMs) return { action: "expired" };
    return {
      action: "resume",
      deadlineMs: endsAtMs,
      startedAtMs: sessionStartedAtMs(sess, nowMs)
    };
  }
  if (sess.status === "completed" || sess.status === "submitted") return { action: "retake" };
  return { action: "create" };
}

// تجميع مدة الخروج: بترجع المجموع الجديد وهل لازم الامتحان يتسلّم
// (المجموع عدّى 60 ثانية). دلتا سالبة (ساعة الجهاز رجعت لورا) بتتحسب صفر.
export function accumulateHidden(hiddenTotalMs, hiddenSinceMs, nowMs) {
  const totalMs = hiddenTotalMs + Math.max(0, nowMs - hiddenSinceMs);
  return { totalMs, shouldSubmit: totalMs > MAX_HIDDEN_TOTAL_MS };
}

// هل لسه مسموح يفتح الكاميرا/المعرض؟ (الحد القديم الإجمالي — للتوافق بس)
export function canPickCamera(pickingCount) {
  return (pickingCount || 0) < MAX_CAMERA_PICKS;
}
// v48: حد اللقطات الناجحة لكل سؤال مقالي لوحده — امتحان فيه 6 مقالي
// كل سؤال له لقطاته، والإلغاء/إعادة التصوير الفاشلة ما بتتحسبش.
export function canPickForQuestion(successfulPicksForQuestion) {
  return (successfulPicksForQuestion || 0) < MAX_PICKS_PER_QUESTION;
}
// عدّادات اللقطات لكل سؤال من جلسة محفوظة: الشكل الجديد خريطة
// {questionId: عدد}، والجلسات القديمة فيها pickingCount رقم إجمالي —
// الرقم القديم ما بيتحولش لخريطة (ما نعرفش توزيعه) فبنبدأ من صفر لكل
// سؤال بدل ما نحبس الطالب بحد قديم اتحسب بالإلغاءات.
export function normalizePickCounts(sess) {
  const raw = sess?.pickCounts;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [qid, n] of Object.entries(raw)) {
    if (typeof n === "number" && n > 0) out[qid] = Math.floor(n);
  }
  return out;
}

// الوقت المتبقي للمؤقت — مش أقل من صفر (عشان العرض والتسليم عند انتهاء الوقت).
export function timerRemainingMs(deadlineMs, nowMs) {
  return Math.max(0, deadlineMs - nowMs);
}

// ---------- (ب-2) الدخول التلقائي بعد قفل الامتحان (v42) ----------
// سقف حجم تقدّم الإجابات المحفوظ في الجلسة (نفس سقف التسليم: 850000 حرف).
// صور المقالي بتتضاف بس لو الحمولة كلها فضلت تحت السقف.
export const SESSION_PROGRESS_MAX_BYTES = 850000;

// حجم حمولة التقدّم كـ JSON (عدد الحروف — نفس وحدة السقف).
export function progressPayloadBytes(payload) {
  return JSON.stringify(payload).length;
}

// بناء حمولة التقدّم المحفوظة في الجلسة:
// - إجابات الاختياري + نصوص المقالي بتتحفظ دايمًا (مش ممكن نستغنى عنها).
// - صور المقالي بتتضاف صورة صورة بالترتيب، وأي صورة هتعدّي السقف بتتخطى
//   (الطالب بيصوّرها تاني بعد الرجوع — شوف التعليق في saveExamProgress).
// - لو النصوص لوحدها عدّت السقف (نادر جدًا) بتتحفظ برضه — الإجابات
//   أهم من السقف، والتسليم نفسه هو اللي هيرفض الصور الزيادة.
export function buildProgressPayload(answers, answerImages, maxBytes = SESSION_PROGRESS_MAX_BYTES) {
  const { answers: a, answerImages: imgs } = buildProgressPayloadDetailed(answers, answerImages, maxBytes);
  return { answers: a, answerImages: imgs };
}
// v48: نفس البناء بس بيرجع كمان معرّفات الأسئلة اللي صورها اتخطت عشان
// عدّت السقف — عشان الطالب يتنبّه إن الصورة دي مش محفوظة على السيرفر
// بدل ما يكتشف ضياعها بعد تحديث الصفحة.
export function buildProgressPayloadDetailed(answers, answerImages, maxBytes = SESSION_PROGRESS_MAX_BYTES) {
  const safeAnswers = answers || {};
  const keptImages = {};
  const droppedImageQids = [];
  for (const [qid, img] of Object.entries(answerImages || {})) {
    const trial = { ...keptImages, [qid]: img };
    if (progressPayloadBytes({ answers: safeAnswers, answerImages: trial }) <= maxBytes) {
      keptImages[qid] = img;
    } else {
      droppedImageQids.push(qid);
    }
    // لو الصورة دي عدّت السقف: بتتخطى (مش بتتكسر الحمولة كلها)،
    // والصور اللي بعدها لسه ممكن تدخل لو صغيرة.
  }
  return { answers: safeAnswers, answerImages: keptImages, droppedImageQids };
}

// قرار الدخول التلقائي للامتحان من الجلسة + المحاولة المفهرسة (لو فيه):
// - { action: "none" }      مفيش جلسة نشطة (أو الجلسة خلصت/اتسلمت) — مفيش دخول تلقائي
// - { action: "expired" }   الجلسة نشطة بس وقتها خلص — «انتهى الوقت»
// - { action: "resume" }    جلسة نشطة ووقتها لسه شغال، ومن غير محاولة يدوية —
//   كمّل على نفس الموعد النهائي بإجاباتك المحفوظة (من غير عدّ دخول جديد)
// - { action: "reenter" }   محاولة اتسلمت تلقائيًا (autoSubmitted) ووقتها لسه شغال —
//   دخول تلقائي جديد بعدّ (reentryCount+1)، من غير سقف: طالما الطالب
//   مداسش «تسليم» ولسه فيه وقت، الامتحان بينفتحله تاني مهما اتقفل.
// - { action: "blocked", reason: "manual-submit" }  الطالب سلّم بنفسه — نهائي
// ملحوظة: لو الجلسة فيها reentryForAttemptId == معرّف المحاولة المفهرسة،
// ملحوظة: لو الجلسة فيها reentryForAttemptId == معرّف المحاولة المفهرسة،
// ده معناه إن الدخول التلقائي للمحاولة دي اتحسب خلاص (تحديث صفحة مثلًا
// أثناء الامتحان المستأنف) — بيرجع "resume" من غير ما يعدّ دخول جديد،
// عشان تحديث الصفحة أثناء الامتحان المستأنف ما يعدّش دخول جديد.
export function decideAutoResume(sess, attempt, nowMs) {
  if (!sess || sess.status !== "active") return { action: "none" };
  const endsAtMs = sessionEndsAtMs(sess);
  if (endsAtMs == null) return { action: "none" };
  if (endsAtMs <= nowMs) return { action: "expired" };
  const reentryCount = sess.reentryCount || 0;
  const base = {
    deadlineMs: endsAtMs,
    startedAtMs: sessionStartedAtMs(sess, nowMs),
    savedAnswers: sess.answers || {},
    savedImages: sess.answerImages || {},
    reentryCount,
    oldAttemptId: attempt?.id || null
  };
  if (!attempt) return { action: "resume", ...base };
  if (attempt.autoSubmitted !== true) return { action: "blocked", reason: "manual-submit" };
  if (sess.reentryForAttemptId && sess.reentryForAttemptId === attempt.id) {
    return { action: "resume", ...base };
  }
  return { action: "reenter", ...base };
}

// ---------- (ب-3) ربط الـuid بالطالب — إصلاح v43 ----------
// خلفية المشكلة (طالب حقيقي — ملك مدثر إدريس، 2026-12-07): التسليم فشل
// بـ «Missing or insufficient permissions» بعد ما وقت الامتحان خلص.
// السبب: كل كتابات التسليم في القواعد (إنشاء المحاولة، إنشاء الجلسة،
// تنبيه watchFeed) بتعتمد على get(uidLinks/{auth.uid}) — وuidLinks
// كان بيتكتب بس في studentLogin (best-effort وبيتبلع فشله بصمت)،
// وأبدًا ما بيتكتبش في مسار استعادة الجلسة المحفوظة (init). فلو
// الـuid المجهول اتغير (متصفح جديد / مسح بيانات / خروج ودخول) والطالب
// دخل من الجلسة المستعادة، بيدخل الامتحان عادي من غير أي تحذير،
// والجلسة بتتخلق بالمؤقت المحلي بس، والتسليم بيفشل في الآخر.
// الإصلاح: ensureUidLink (تحت، في قسم DOM) بيتنده قبل الدخول وقبل
// التسليم، وبيأكد الربط بالقراءة — والدوال النقية دي هي قراراته
// القابلة للاختبار من غير Firebase.

// قرار ربط uidLinks من المستند الموجود (لو فيه):
// - { ok: true } لو المستند موجود وstudentId مطابق — مفيش كتابة أصلًا.
// - { ok: false, needCreate: true } لو المستند مش موجود — لازم إنشاء.
// - { ok: false, needCreate: false } لو المستند موجود بـ studentId
//   مختلف — الربط ده مش بتاع الطالب ده، وما ينفعش يتعدّل من الطالب
//   نفسه (قواعد v10 بتمنع تغيير studentId في uidLinks) — الحل دخول جديد.
export function uidLinkDecision(existingDoc, studentId) {
  if (!existingDoc) return { ok: false, needCreate: true };
  if (existingDoc.studentId === studentId) return { ok: true, needCreate: false };
  return { ok: false, needCreate: false };
}

// v58 — إشعارات الطالب مربوطة بالطالب نفسه مش بالجهاز: اختيار نقي
// قابل للاختبار. بياخد مستندات من استعلام studentId واستعلام uid
// (لأي إشعارات قديمة) ويدمجهم من غير تكرار، ويفلتر target=student
// وملكية الطالب (studentId مطابق أو uid الجهاز الحالي)، ويرتب الأحدث.
export function selectStudentNotifications(docs, studentId, uid) {
  const byId = new Map();
  for (const d of docs || []) {
    if (!d || d.target !== "student") continue;
    if (d.studentId !== studentId && !(uid && d.uid === uid)) continue;
    if (!byId.has(d.id)) byId.set(d.id, d);
  }
  return [...byId.values()]
    .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0))
    .slice(0, 30);
}

// محاكاة نقية لخطوات ensureUidLink على مخزن وهمي { get(uid), set(uid, data) } —
// نفس ترتيب الخطوات اللي بيعملها الكود الحقيقي (اقرأ → أنشئ لو مش
// موجود → اقرأ تاني للتأكيد)، عشان الاختبارات تغطي كل الحالات من
// غير Firebase. بيرجع true لو الربط مؤكد، false لو فشل.
export async function ensureUidLinkOnStore(store, uid, studentId, classId) {
  if (!uid || !studentId || !store) return false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const existing = await store.get(uid);
      const d = uidLinkDecision(existing, studentId);
      if (d.ok) return true;
      if (!d.needCreate) return false;
      await store.set(uid, { studentId, classId: classId || null });
      const verify = await store.get(uid);
      if (verify && verify.studentId === studentId) return true;
    } catch { /* حاول تاني مرة */ }
  }
  return false;
}

// قرار السماح بالتسليم قبل أي كتابة (v43 — fail-closed):
// - uidLinkOk لازم يبقى true (اتأكد بـ ensureUidLink قبلها).
// - لو فيه فهرس محاولات، التسليم مسموح بس لو الفهرس بيشاور على
//   المحاولة اللي بنستأنفها (resumedFromAttemptId) — أي فهرس تاني
//   معناه الطالب سلّم قبل كده.
// - محاولة يدوية سابقة (autoSubmitted !== true) بتمنع أي تسليم جديد.
// بيرجع { proceed: true } أو { proceed: false, reason }.
export function submitMayProceed({ uidLinkOk, index, resumedFromAttemptId, indexedAttempt }) {
  if (!uidLinkOk) return { proceed: false, reason: "uid-link" };
  if (index) {
    if (!resumedFromAttemptId || index.attemptId !== resumedFromAttemptId) {
      return { proceed: false, reason: "already-submitted" };
    }
    if (indexedAttempt && indexedAttempt.autoSubmitted !== true) {
      return { proceed: false, reason: "manual-submit" };
    }
  }
  return { proceed: true };
}

// ---------- (ج) أدوات الدخول النقية — من login-utils.js ----------
export const LOGIN_ERROR_MESSAGE = "الاسم أو الكود غلط";

// توليد الأكواد: بادئة XY + 6 حروف من أبجدية 31 حرف واضحة
// (من غير 0/O و 1/I/L عشان ما تتلخبطش) = 8 حروف إجمالي.
// الأكواد القديمة (6 حروف) بتفضل شغالة — الدخول بحث بالكود نفسه،
// مش فحص لصيغته.
export const CODE_PREFIX = "XY";
export const CODE_RANDOM_LENGTH = 6;
export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 31 حرف

// تطبيع الاسم العربي للمقارنة فقط — الأصل زي ما هو بيتخزن في الداتا:
// - أ إ آ ٱ ← ا
// - ة ← ه
// - ى ← ي
// - التشكيل (ً ٌ ٍ َ ُ ِ ّ ْ ...) والألف الخنجرية (ٰ) والتطويل (ـ) بتتشال
// - كل المسافات بتتشال (عبد الله == عبدالله — الفرق في تقسيم الكلمة مش مهم
//   لأن الكود هو المعرّف الأساسي والاسم تحقق ثانوي)
export function normalizeArabicName(name) {
  return String(name ?? "")
    .replace(/[\u064B-\u0652\u0670\u0640]/g, "") // تشكيل + ألف خنجرية + تطويل
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/\s+/g, "")
    .toLowerCase();
}

// v47: صيغ الكود المحتملة للبحث في loginIndex.
// الأكواد الجديدة XY كلها حروف كبيرة، لكن الأكواد القديمة مختلطة
// الحالة (St21 / Test01) ومستندها في loginIndex بالحالة الأصلية —
// وتكبير الكود قبل البحث (v41) كان بيخليها مش موجودة أبدًا، فكل
// طالب كوده بيبدأ بـ St ما يقدرش يدخل. البحث بيجرب: زي ما اتكتب،
// ثم حروف كبيرة، ثم صيغة St (أول حرف كبير والباقي صغير).
export function codeVariants(code) {
  const raw = String(code ?? "").trim();
  if (!raw) return [];
  const upper = raw.toUpperCase();
  const capitalized = raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
  return [...new Set([raw, upper, capitalized])];
}

// بحث في loginIndex بكل صيغ الكود — getFn(code) بيرجع بيانات المستند
// أو null. بيرجع { code: الصيغة اللي لقيناها فعلًا, data } أو null،
// عشان الجلسة وتحديث الـuid يستخدموا اسم المستند الحقيقي.
export async function lookupLoginIndexWith(getFn, code) {
  for (const variant of codeVariants(code)) {
    const data = await getFn(variant);
    if (data) return { code: variant, data };
  }
  return null;
}

// توليد كود طالب جديد (8 حروف: بادئة + 6 عشوائية) من crypto.getRandomValues.
// randomValues اختياري — حقن لمولّد عشوائي في الاختبارات بس؛
// في المتصفح بيستخدم crypto العام. انحياز الـ modulo ضئيل (256 ٪ 31)
// ومقبول لأكواد دخول غير حساسة تشفيريًا.
export function generateStudentCode(randomValues, prefix = CODE_PREFIX) {
  const getRandom =
    randomValues || ((arr) => globalThis.crypto.getRandomValues(arr));
  const bytes = new Uint8Array(CODE_RANDOM_LENGTH);
  getRandom(bytes);
  let code = prefix;
  for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return code;
}

// التحقق من جلسة طالب مستعادة من sessionStorage مقابل مستند loginIndex
// (اللي اتقرأ بالكود): لازم الـ studentId والاسم (بعد التطبيع) يطابقوا،
// والصف يطابق لو موجود في الطرفين. أي اختلاف = الجلسة باطلة → إعادة دخول.
export function validateRestoredSession(session, loginDoc) {
  if (!session || !loginDoc) return false;
  if (loginDoc.studentId !== session.studentId) return false;
  if (normalizeArabicName(loginDoc.name) !== normalizeArabicName(session.name))
    return false;
  if (loginDoc.classId && session.classId && loginDoc.classId !== session.classId)
    return false;
  return true;
}

// ---------- (د) طابور التصحيح والنشر والحضور وصور المقالي — من grading-utils.js ----------
export const ESSAY_PHOTO_MAX = 400000;

// تحويل Timestamp (Firestore) أو Date أو رقم أو null لمللي ثانية
// (فاضي/مش صالح = 0 — بيتعامل كأقدم حاجة).
export function timestampToMs(t) {
  if (!t) return 0;
  if (typeof t.toMillis === "function") return t.toMillis();
  if (typeof t.seconds === "number") return t.seconds * 1000;
  const d = new Date(t);
  return isNaN(d) ? 0 : d.getTime();
}

// ---------- 1. طابور التصحيح: كل محاولة لوحدها ----------
// attempts: مستندات المحاولات [{id, studentId, examId, status, essayGrades, submittedAt, ...}]
// questionsByExam: Map examId -> أسئلة الامتحان [{id, type, ...}]
// canonicalByKey: Map "studentId|examId" -> attemptId الأحدث (من attemptIndex)
// بيرجع قائمة {attempt, question, isCanonical} — كل محاولة مستنية تصحيح
// بتظهر لوحدها (مفيش دمج «الأحدث بس»)، والأحدث تسليمًا الأول.
// - المحاولة reset أو superseded (اتبدلت بدخول تلقائي) بتتخطى —
//   إجابات المحاولة المستبدَلة ما بتستناش تصحيح؛ اللي بيتصحح هو
//   إجابات المحاولة المستأنفة (v42).
// - السؤال المقالي اللي اتصحح خلاص (essayGrades فيه) بيتخطى.
export function buildPendingEssays(attempts, questionsByExam, canonicalByKey) {
  const pending = [];
  for (const a of attempts) {
    if (a.status === "reset" || a.status === "superseded") continue;
    const essays = (questionsByExam.get(a.examId) || []).filter(q => q.type === "essay");
    for (const q of essays) {
      if (a.essayGrades?.[q.id] !== undefined) continue;
      pending.push({
        attempt: a,
        question: q,
        isCanonical: canonicalByKey.get(`${a.studentId}|${a.examId}`) === a.id
      });
    }
  }
  pending.sort((x, y) => timestampToMs(y.attempt.submittedAt) - timestampToMs(x.attempt.submittedAt));
  return pending;
}

// ---------- 2. النشر لطلبة معينين ----------
// selection: اختيارات المدرس الحالية في المحرر (Set/Array من studentIds)
// classStudentIds: طلبة الصف فعلًا (Set من ids)
// بيرجع القايمة المفلترة — فاضية = كل الصف.
export function resolveAllowedStudentIds(selection, classStudentIds) {
  return [...selection].filter(id => classStudentIds.has(id));
}

// ---------- 3. صور المقالي ----------
// صورة الحل بعد التصغير أكبر من الحد؟ (عدد حروف data-URL)
export function isEssayPhotoTooBig(dataUrlLength) {
  return dataUrlLength > ESSAY_PHOTO_MAX;
}

// ---------- 4. الحضور: الاسم الرسمي ----------
// presenceDoc: مستند الحضور {studentId, name, classId, ...} (الطالب نفسه بيكتبه)
// officialById: Map studentId -> سجل الطالب الرسمي {name, classId} (قراءة مدرس)
// classNameOf: (classId) -> اسم الصف أو ""
// بيرجع {name, className} — الاسم والصف الرسميين من سجل الطلبة.
// لو السجل مش موجود (أو مفيش studentId): بنرجع لاسم الحضور من غير صف.
export function resolvePresenceDisplay(presenceDoc, officialById, classNameOf) {
  const official = presenceDoc.studentId ? officialById?.get(presenceDoc.studentId) : null;
  if (!official) return { name: presenceDoc.name || "طالب", className: "" };
  return {
    name: official.name || presenceDoc.name || "طالب",
    className: official.classId ? (classNameOf(official.classId) || "") : ""
  };
}

// ---------- 5. مخالفات الخروج في النتائج ----------
// violations: عدد مرات الخروج في المحاولة (ممكن 0 أو فاضي)
// بيرجع النص اللي يتعرض للمدرس: «N» أو «—» لو مفيش.
export function formatViolations(violations) {
  return violations ? String(violations) : "—";
}

// ---------- 5ب. تنبيهات غش للمدرس والطالب (v69) ----------
// بقرار المستر التنبيه بيظهر للطالب نفسه فورًا كمان، بصياغة حازمة،
// مع بقاء الشارة عند المدرس — ومن غير عقاب تلقائي أو تغيير درجة.
// (أ) لزق نص في إجابة مقالية: بنسجل الحدث وحجم النص وتوقيته من بدء
// الامتحان، والمدرس يشوف شارة «مشتبه — يحتاج مراجعة» في التصحيح
// والنتائج، والطالب بتظهر له رسالة فورية حازمة. مفيش منع ولا عقاب تلقائي.
// اللزق ممكن يكون من مسودة الطالب نفسه، فدي قرينة مراجعة مش إدانة.
// بنسجل من 10 حروف، والشارة بتظهر من لزقة واحدة 30 حرف أو أكتر
// (لزق كلمة أو رقم صغير مش قرينة).
export const PASTE_RECORD_MIN_CHARS = 10;
export const PASTE_FLAG_MIN_CHARS = 30;
export const PASTE_EVENTS_CAP = 50;
export function recordPasteEvent(events, qid, chars, elapsedSec) {
  const list = Array.isArray(events) ? events.slice() : [];
  if (!qid || !(chars >= PASTE_RECORD_MIN_CHARS)) return list;
  list.push({ qid: String(qid), chars: Math.round(chars),
    atSec: elapsedSec == null ? null : Math.max(0, Math.round(elapsedSec)) });
  return list.slice(-PASTE_EVENTS_CAP);
}
export function pasteSummary(events, qid) {
  const list = (Array.isArray(events) ? events : [])
    .filter(e => e && (!qid || e.qid === qid));
  return {
    count: list.length,
    totalChars: list.reduce((sum, e) => sum + (e.chars || 0), 0),
    maxChars: list.reduce((m, e) => Math.max(m, e.chars || 0), 0),
    flagged: list.some(e => (e.chars || 0) >= PASTE_FLAG_MIN_CHARS)
  };
}
// نص شارة اللزق للمدرس ("" لو مفيش قرينة تستاهل) — qid اختياري لسؤال بعينه
export function pasteFlagText(attempt, qid) {
  const sum = pasteSummary(attempt?.pasteEvents, qid);
  if (!sum.flagged) return "";
  return `⚠️ لزق نص في إجابة مقالية — مشتبه، يحتاج مراجعة (${sum.count} مرة، أكبر لزقة ${sum.maxChars} حرف)`;
}
// (ب) إنهاء سريع مشبوه: تسليم في أقل من 20% من مدة الامتحان، بشرط
// الامتحان نفسه 20 دقيقة على الأقل (الامتحانات القصيرة ما تتعلّمش
// ظلمًا) والطالب جاوب 80% على الأقل من الأسئلة (تسليم فاضي سريع مش
// غش). مثال المستر: امتحان ساعة في 10 دقائق = 16.7% فيتعلّم.
// السرعة ممكن تكون تفوقًا، فالشارة «مشتبه — يحتاج مراجعة» بس.
export const FAST_FINISH_RATIO = 0.2;
export const FAST_FINISH_MIN_EXAM_MIN = 20;
export const FAST_FINISH_MIN_ANSWERED_RATIO = 0.8;
export function isFastFinishSuspect(durationSec, examDurationMin, answeredRatio) {
  if (durationSec == null || !(examDurationMin >= FAST_FINISH_MIN_EXAM_MIN)) return false;
  if (answeredRatio != null && answeredRatio < FAST_FINISH_MIN_ANSWERED_RATIO) return false;
  return durationSec < examDurationMin * 60 * FAST_FINISH_RATIO;
}
// رسالة الطالب الفورية عند لزق إجابة منسوخة (حازمة بقرار المستر،
// والحكم النهائي لمراجعة المدرس)
export function pasteStudentMessage(chars) {
  if (!(chars >= PASTE_FLAG_MIN_CHARS)) return "";
  return "⚠️ انت غشاش! حطيت إجابة منسوخة ملزوقة، مش كتابة بإيدك. اللزقة دي اتسجلت واتعلّمت عند المستر كمشتبه غش وهيتراجعها بنفسه. اكتب إجابتك بنفسك.";
}
// رسالة الطالب عند التسليم السريع المشبوه
export function fastStudentMessage(durationSec, examDurationMin) {
  const mins = durationSec == null ? "؟" : Math.max(1, Math.round(durationSec / 60));
  return `⚠️ انت مشتبه غش! خلّصت الامتحان في ${mins} دقيقة بس من ${examDurationMin} دقيقة، وده وقت قياسي مش منطقي. اتسجلت واتعلّمت عند المستر وهيتراجعها بنفسه.`;
}
export function fastFlagText(attempt) {
  const suspect = attempt?.fastFinishSuspect === true ||
    isFastFinishSuspect(attempt?.durationSec, attempt?.examDurationMin, attempt?.answeredRatio);
  if (!suspect) return "";
  const mins = attempt.durationSec == null ? "؟" : Math.max(1, Math.round(attempt.durationSec / 60));
  return `⚠️ إنهاء سريع مشبوه — يحتاج مراجعة (خلّص في ${mins} دقيقة من ${attempt.examDurationMin} دقيقة)`;
}

// ---------- 6. تجميع الطلبة حسب الصف — ترتيب أبجدي ----------
// students: [{id, name, code, classId, ...}]
// classes: [{id, name}] بالترتيب اللي المدرس أنشأهم بيه (getClasses بيرجعهم كده)
// بيرجع [{classId, className, students: [...]}] — مجموعة لكل صف فيه طلبة،
// الطلبة جوّه كل مجموعة مرتبين أبجديًا عربي، والطلبة اللي صفهم مش
// موجود بيروحوا لمجموعة أخيرة باسم "—".
export function groupStudentsByClass(students, classes) {
  const byId = new Map((classes || []).map(c => [c.id, c.name]));
  const groups = new Map();
  const order = [];
  const push = (classId, className) => {
    if (!groups.has(classId)) { groups.set(classId, { classId, className, students: [] }); order.push(classId); }
    return groups.get(classId);
  };
  (classes || []).forEach(c => push(c.id, c.name));
  const sortAr = (a, b) => String(a.name || "").localeCompare(String(b.name || ""), "ar");
  (students || []).forEach(s => {
    const cid = s.classId || "";
    push(cid, byId.get(cid) || "—").students.push(s);
  });
  return order.map(id => groups.get(id))
    .filter(g => g.students.length)
    .map(g => ({ ...g, students: [...g.students].sort(sortAr) }));
}

// ---------- 7. الطلبة اللي ممتحنتش ----------
// exam: {id, classId, allowedStudentIds?}
// students: كل الطلبة [{id, name, code, classId}]
// attempts: محاولات الامتحان ده [{studentId, status}]
// «امتحن» = عنده محاولة متسلمة فعلًا (status submitted أو graded).
// محاولة reset أو superseded لوحدها مش بتتحسب — الطالب يفضل «ممتحنش».
// المؤهلين: طلبة صف الامتحان بس؛ ولو الامتحان محدد لطلبة معينين
// (allowedStudentIds مش فاضية) فالمؤهلين هما اللي في القايمة دي بس.
export function computeNotTaken(exam, students, attempts, startedIds) {
  const allowed = Array.isArray(exam?.allowedStudentIds) && exam.allowedStudentIds.length
    ? new Set(exam.allowedStudentIds) : null;
  // v48: لو فيه قايمة مقيدة فهي المرجع لوحدها — طالب فيها واتنقل لصف
  // تاني ما يختفيش من الحساب (لا امتحن ولا ممتحنش).
  const eligible = (students || []).filter(s => {
    if (allowed) return allowed.has(s.id);
    if (exam?.classId && s.classId !== exam.classId) return false;
    return true;
  });
  const taken = new Set();
  (attempts || []).forEach(a => {
    if (a?.studentId && (a.status === "submitted" || a.status === "graded")) taken.add(a.studentId);
  });
  const missing = eligible.filter(s => !taken.has(s.id));
  // v48: اللي بدأوا ولسه ما سلّموش (جلسة نشطة) بيتميزوا عن اللي ما فتحوش أصلًا
  const startedSet = startedIds instanceof Set ? startedIds : new Set(startedIds || []);
  const started = missing.filter(s => startedSet.has(s.id));
  return { missing, started, takenCount: eligible.length - missing.length, totalCount: eligible.length };
}

// v48: «اتصحح نهائيًا» = الحالة graded بس — finalScore بيتكتب من لحظة
// التسليم وتصحيح المقالي الجزئي، فاعتباره علامة نهائية كان بيخلي
// الدرجة الجزئية تتحسب نهائية في التقارير و«مستني التصحيح» تختفي.
export function isAttemptGraded(a) {
  return !!a && a.status === "graded" && typeof a.finalScore === "number";
}

// v48: إلغاء تكرار المحاولات في التقارير — محاولة واحدة لكل طالب+امتحان
// (الأحدث تسليمًا). محاولة مكررة أو تعليم superseded فشل كان بيحسب
// الامتحان مرتين في النسبة وعدد الامتحانات.
export function dedupeAttemptsForReport(attempts) {
  const byKey = new Map();
  for (const a of attempts || []) {
    if (!a || a.studentId == null || a.examId == null) continue;
    if (a.status !== "submitted" && a.status !== "graded") continue;
    const key = `${a.studentId}|${a.examId}`;
    const t = timestampToMs(a.submittedAt);
    const cur = byKey.get(key);
    if (!cur || t >= cur._t) byKey.set(key, { a, _t: t });
  }
  return [...byKey.values()].map(x => x.a);
}

// ---------- 8. نص النسخ لقايمة «اللي ممتحنتش» ----------
// groups: نتيجة groupStudentsByClass على الـ missing
// سطر عنوان «الصف: <الاسم>» قبل كل مجموعة، وسطر لكل طالب
// «الاسم — الكود — الصف» — نفس الترتيب اللي ظاهر على الشاشة.
export function buildNotTakenCopyText(groups) {
  const lines = [];
  (groups || []).forEach(g => {
    lines.push(`الصف: ${g.className}`);
    g.students.forEach(s => lines.push(`${s.name || "—"} — ${g.className}`)); // v66: من غير أكواد في نص النسخ
  });
  return lines.join("\n");
}

// ---------- 9. التقرير الأسبوعي ----------
// nowMs: وقت الحساب (Date.now())
// weeksAgo: 0 = آخر 7 أيام لحد النهاردة، 1 = الـ 7 أيام اللي قبلهم
// الفترة: من أول اليوم قبل 6 أيام (أو 13 يوم) لحد دلوقتي.
export function weekRange(nowMs, weeksAgo = 0) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  // v66: الأسبوع اللي فات بينتهي قبل بداية الأسبوع الحالي — قبل كده
  // النهاية كانت «الآن» دايمًا ففترة الأسبوع الماضي كانت بتشمل الحالي.
  const endMs = weeksAgo === 0 ? nowMs
    : d.getTime() - (7 * weeksAgo - 1) * 24 * 60 * 60 * 1000 - 1;
  const startMs = d.getTime() - (6 + 7 * weeksAgo) * 24 * 60 * 60 * 1000;
  const fmt = (ms) => { const x = new Date(ms); return `${x.getDate()}/${x.getMonth() + 1}/${x.getFullYear()}`; };
  return { startMs, endMs, label: `من ${fmt(startMs)} إلى ${fmt(endMs)}` };
}

// students: كل الطلبة — attempts: كل المحاولات — examTotals: Map examId -> {title, total}
// classes: الصفوف (للتجميع والترتيب)
// بيرجع {groups: [{classId, className, rows: [...]}]، range}
// كل صف (row): {student, takenCount, pendingCount, exams: [{examId, title, score, total, pct, graded}],
//   gradedScore, gradedTotal, totalPct (null لو مفيش درجة نهائية)}
// «امتحن» = محاولة submitted/graded اتسلمت جوّه الفترة؛ reset/superseded مش محسوبة.
// النسبة الكلية = مجموع درجات النهائية ÷ مجموع درجاتها بس؛ المحاولات اللي
// مستنية تصحيح المقالي (finalScore فاضي) مش بتدخل النسبة خالص وبتظهر «مستني التصحيح».
// الطالب اللي ممتحنش خالص في الأسبوع بيظهر برضه (0 امتحان).
export function computeWeeklyReport(students, attempts, examTotals, classes, nowMs, weeksAgo = 0) {
  const { startMs, endMs, label } = weekRange(nowMs, weeksAgo);
  const tsMs = (ts) => {
    if (!ts) return null;
    if (typeof ts === "number") return ts;
    if (typeof ts.seconds === "number") return ts.seconds * 1000;
    const t = new Date(ts).getTime();
    return Number.isNaN(t) ? null : t;
  };
  const byStudent = new Map();
  (students || []).forEach(s => byStudent.set(s.id, {
    student: s, takenCount: 0, pendingCount: 0, exams: [],
    gradedScore: 0, gradedTotal: 0, totalPct: null
  }));
  // v48: محاولة واحدة لكل طالب+امتحان (الأحدث) — من غير حساب مكرر
  dedupeAttemptsForReport(attempts).forEach(a => {
    const t = tsMs(a.submittedAt);
    if (t == null || t < startMs || t > endMs) return;
    const row = byStudent.get(a.studentId);
    if (!row) return;
    const info = examTotals?.get?.(a.examId);
    // v48: امتحان اتحذف — درجته ما تدخلش النسبة من غير مقام يضخّمها
    const deleted = !info;
    const graded = !deleted && isAttemptGraded(a);
    const total = info?.total || 0;
    row.takenCount += 1;
    if (graded) {
      row.gradedScore += a.finalScore;
      row.gradedTotal += total;
    } else if (!deleted) row.pendingCount += 1;
    row.exams.push({
      examId: a.examId, title: deleted ? "امتحان محذوف" : (info.title || "امتحان"),
      score: graded ? a.finalScore : null, total,
      pct: graded && total > 0 ? Math.round((a.finalScore / total) * 100) : null,
      graded, deleted, submittedMs: t
    });
  });
  const rows = [...byStudent.values()].map(r => ({
    ...r,
    // v48: ترتيب زمني (الأقدم الأول) — سهم اتجاه المستوى عند المدرس
    // كان بيتبني على ترتيب وصول المحاولات وممكن يعكس الاتجاه
    exams: [...r.exams].sort((x, y) => x.submittedMs - y.submittedMs),
    totalPct: r.gradedTotal > 0 ? Math.round((r.gradedScore / r.gradedTotal) * 100) : null
  }));
  const grouped = groupStudentsByClass(rows.map(r => r.student), classes || []);
  const rowById = new Map(rows.map(r => [r.student.id, r]));
  const groups = grouped.map(g => ({ ...g, rows: g.students.map(s => rowById.get(s.id)) }));
  return { groups, range: { startMs, endMs, label } };
}

// ---------- 10. نص النسخ للتقرير الأسبوعي ----------
// groups: نتيجة computeWeeklyReport — عنوان الصف، وبعدين لكل طالب سطر
// «الاسم — امتحانات: N — النسبة الكلية: X%» + سطر لكل امتحان «- العنوان: درجة/مجموع (X%)».
export function buildWeeklyCopyText(groups, rangeLabel) {
  const lines = [`التقرير الأسبوعي 🍎 (${rangeLabel})`];
  (groups || []).forEach(g => {
    lines.push(`الصف: ${g.className}`);
    (g.rows || []).forEach(r => {
      const pct = r.totalPct == null ? "—" : `${r.totalPct}%`;
      const pend = r.pendingCount ? ` — مستني التصحيح: ${r.pendingCount}` : "";
      lines.push(`${r.student.name || "—"} — امتحانات: ${r.takenCount} — النسبة الكلية: ${pct}${pend}`);
      r.exams.forEach(e => {
        lines.push(e.deleted
          ? `  - ${e.title} (مش محسوب في النسبة)`
          : e.graded
            ? `  - ${e.title}: ${e.score}/${e.total} (${e.pct ?? "—"}%)`
            : `  - ${e.title}: مستني التصحيح`);
      });
    });
  });
  return lines.join("\n");
}

// ---------- 11. الرسم البياني — ألوان المستوى ----------
// نفس ألوان الموقع: أحمر تفاحة <50%، كهرماني 50–70%، أخضر 70%+، رمادي لو مفيش درجة.
export function pctBand(pct) {
  if (pct == null) return "none";
  if (pct < 50) return "low";
  if (pct < 70) return "mid";
  return "high";
}
export function bandColor(band) {
  return { low: "#e63a2e", mid: "#d9a441", high: "#3fae4a", none: "#b9b2a4" }[band] || "#b9b2a4";
}

// ---------- 12. رسم بياني SVG (من غير أي مكتبة خارجية) ----------
// bars: [{label, pct (null = مفيش درجة), sub?}] — أعمدة أفقية، واحد لكل طالب/امتحان.
// العرض 100% (viewBox ثابت) فبيشتغل على الموبايل من غير زحمة؛ الاسم والنسبة باينين.
export function buildBarChartSVG(bars) {
  const W = 360, ROW_H = 46, BAR_H = 14;
  const rows = (bars || []).map((b, i) => {
    const y = i * ROW_H;
    const color = bandColor(pctBand(b.pct));
    const pctText = b.pct == null ? "لا توجد درجات" : `${b.pct}%`;
    const barW = b.pct == null ? 0 : Math.max(2, Math.round((Math.min(100, b.pct) / 100) * W));
    const name = String(b.label || "—").slice(0, 40);
    return `<text x="${W}" y="${y + 14}" text-anchor="end" font-size="13" fill="#23202a">${escSvg(name)}</text>`
      + `<text x="0" y="${y + 14}" text-anchor="start" font-size="13" font-weight="bold" fill="${color}">${escSvg(pctText)}</text>`
      + `<rect x="0" y="${y + 20}" width="${W}" height="${BAR_H}" rx="7" fill="#efe6d2"/>`
      + (barW > 0 ? `<rect x="0" y="${y + 20}" width="${barW}" height="${BAR_H}" rx="7" fill="${color}"/>` : "");
  }).join("");
  const H = Math.max(ROW_H, (bars || []).length * ROW_H);
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="رسم بياني للمستوى">${rows}</svg>`;
}
function escSvg(s) {
  return String(s ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

// ---------- v46: تقرير الطالب + سهم اتجاه المستوى ----------
// المستر طلب (2026-12-08): التقرير يظهر للطالب كمان، والرسم يبقى سهم
// بيوري اتجاه المستوى (طالع أخضر / نازل أحمر / ثابت كهرماني) — مش أعمدة.
// تقرير طالب واحد بس: نفس قواعد التقرير الأسبوعي للمدرس (آخر 7 أيام،
// «امتحن» = submitted/graded اتسلمت جوّه الفترة، اللي مستني تصحيح
// المقالي بيظهر «مستني التصحيح» ومش بيدخل النسبة الكلية خالص).
// الفلترة بـ studentId هنا دفاع إضافي: الاستعلام أصلًا مربوط بـ uid
// الطالب نفسه، ودي طبقة تانية عشان الطالب ما يشوفش غير درجاته هو بس.
// attempts: محاولات الطالب — examTotals: Map examId -> {title, total}
// بيرجع {exams: [{examId, title, score, total, pct, graded, submittedMs}]
//   مرتبة زمنيًا (الأقدم الأول — عشان السهم)، takenCount, pendingCount,
//   totalPct (null لو مفيش درجة نهائية), range}
export function computeStudentReport(attempts, examTotals, nowMs, studentId) {
  const { startMs, endMs, label } = weekRange(nowMs, 0);
  const tsMs = (ts) => {
    if (!ts) return null;
    if (typeof ts === "number") return ts;
    if (typeof ts.seconds === "number") return ts.seconds * 1000;
    const t = new Date(ts).getTime();
    return Number.isNaN(t) ? null : t;
  };
  const exams = [];
  let pendingCount = 0, gradedScore = 0, gradedTotal = 0;
  // v48: محاولة واحدة لكل امتحان (الأحدث) + «نهائي» = status graded بس
  dedupeAttemptsForReport((attempts || []).filter(a => a && a.studentId === studentId)).forEach(a => {
    const t = tsMs(a.submittedAt);
    if (t == null || t < startMs || t > endMs) return;
    const info = examTotals?.get?.(a.examId);
    const deleted = !info;
    const graded = !deleted && isAttemptGraded(a);
    const total = info?.total || 0;
    if (graded) { gradedScore += a.finalScore; gradedTotal += total; }
    else if (!deleted) pendingCount += 1;
    exams.push({
      examId: a.examId, attemptId: a.id || null, title: deleted ? "امتحان محذوف" : (info.title || "امتحان"),
      score: graded ? a.finalScore : null, total,
      pct: graded && total > 0 ? Math.round((a.finalScore / total) * 100) : null,
      graded, deleted, submittedMs: t
    });
  });
  exams.sort((a, b) => a.submittedMs - b.submittedMs);
  return {
    exams,
    takenCount: exams.length,
    pendingCount,
    totalPct: gradedTotal > 0 ? Math.round((gradedScore / gradedTotal) * 100) : null,
    range: { startMs, endMs, label }
  };
}

// اتجاه المستوى من أول درجة نهائية لآخر واحدة: فرق أكتر من نقطتين
// يبقى طالع/نازل، غير كده ثابت. أقل من درجتين = ثابت (مفيش اتجاه).
export function trendDirection(points) {
  const graded = (points || []).filter(p => p && typeof p.pct === "number");
  if (graded.length < 2) return "flat";
  const diff = graded[graded.length - 1].pct - graded[0].pct;
  if (diff > 2) return "up";
  if (diff < -2) return "down";
  return "flat";
}
export function trendColor(dir) {
  return dir === "up" ? "#3fae4a" : dir === "down" ? "#e63a2e" : "#d9a441";
}

// رسم سهم الاتجاه (SVG نقي، من غير مكتبة): نسب الامتحانات النهائية
// بالترتيب الزمني كنقط على مسار بينتهي برأس سهم بلون الاتجاه.
// points: [{label, pct (null = مستني تصحيح — بيخرج من المسار)}]
// كل نقطة عليها النسبة فوقها وعنوان الامتحان تحتها. مفيش درجات
// نهائية = بيرجع "" والمتصل يعرض «لا توجد درجات بعد».
export function buildArrowChartSVG(points) {
  const pts = (points || []).filter(p => p && typeof p.pct === "number");
  if (!pts.length) return "";
  const SLOT = 78, PAD_X = 36, TOP = 32, PLOT_H = 104, LABEL_H = 36;
  const W = Math.max(360, PAD_X * 2 + (pts.length - 1) * SLOT);
  const H = TOP + PLOT_H + LABEL_H;
  const baseY = TOP + PLOT_H;
  const x = (i) => pts.length === 1 ? W / 2 : PAD_X + i * ((W - PAD_X * 2) / (pts.length - 1));
  const y = (pct) => baseY - (Math.min(100, Math.max(0, pct)) / 100) * PLOT_H;
  const color = trendColor(trendDirection(pts));
  const coords = pts.map((p, i) => ({ cx: x(i), cy: y(p.pct), pct: p.pct, label: String(p.label || "امتحان") }));
  // مسار السهم: من أول نقطة لآخر نقطة (نقطة واحدة = سهم أفقي قصير حواليها)
  let pathD, tipX, tipY, ang;
  if (coords.length === 1) {
    const c = coords[0];
    pathD = `M ${c.cx - 30} ${c.cy} L ${c.cx + 18} ${c.cy}`;
    tipX = c.cx + 30; tipY = c.cy; ang = 0;
  } else {
    const last = coords[coords.length - 1], prev = coords[coords.length - 2];
    ang = Math.atan2(last.cy - prev.cy, last.cx - prev.cx);
    tipX = last.cx + Math.cos(ang) * 14;
    tipY = last.cy + Math.sin(ang) * 14;
    pathD = coords.map((c, i) => `${i === 0 ? "M" : "L"} ${c.cx} ${c.cy}`).join(" ");
  }
  // رأس السهم: مثلث عند الطرف باتجاه آخر قطعة
  const AH = 13, AW = 6.5;
  const bx = tipX - Math.cos(ang) * AH, by = tipY - Math.sin(ang) * AH;
  const px = -Math.sin(ang) * AW, py = Math.cos(ang) * AW;
  const head = `<polygon points="${tipX},${tipY} ${bx + px},${by + py} ${bx - px},${by - py}" fill="${color}"/>`;
  const mid50Y = y(50);
  const grid = `<line x1="${PAD_X - 14}" y1="${baseY}" x2="${W - PAD_X + 14}" y2="${baseY}" stroke="#d8cdb2" stroke-width="1.5"/>`
    + `<line x1="${PAD_X - 14}" y1="${mid50Y}" x2="${W - PAD_X + 14}" y2="${mid50Y}" stroke="#e3d9c2" stroke-width="1" stroke-dasharray="4 4"/>`;
  const dots = coords.map(c => {
    const band = bandColor(pctBand(c.pct));
    const title = c.label.length > 18 ? c.label.slice(0, 17) + "…" : c.label;
    const labelX = Math.min(Math.max(c.cx, 58), W - 58); // عنوان طويل عند أول/آخر نقطة ما يطلعش برّه الرسم
    return `<circle cx="${c.cx}" cy="${c.cy}" r="5" fill="${band}" stroke="#fffaf0" stroke-width="2"/>`
      + `<text x="${c.cx}" y="${c.cy - 12}" text-anchor="middle" font-size="13" font-weight="bold" fill="${band}" direction="ltr">${c.pct}%</text>`
      + `<text x="${labelX}" y="${baseY + 20}" text-anchor="middle" font-size="11" fill="#23202a">${escSvg(title)}</text>`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="سهم اتجاه المستوى">${grid}<path d="${pathD}" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>${head}${dots}</svg>`;
}
// تعليق الاتجاه تحت السهم (فاضي لو أقل من درجتين نهائيتين)
export function trendCaption(points) {
  const graded = (points || []).filter(p => p && typeof p.pct === "number");
  if (graded.length < 2) return "";
  const dir = trendDirection(graded);
  return dir === "up" ? "⬆️ مستواك بيتحسن، كمّل كده 🍎"
    : dir === "down" ? "⬇️ مستواك نازل شوية — ركّز وراجع أكتر"
    : "➡️ مستواك ثابت — خطوة صغيرة لقدام كل مرة";
}

// ---------- 13. درع التصوير — إصلاح v44 ----------
// المشكلة (طالبة حقيقية 2026-12-07): التصوير كان بيطردها من الامتحان.
// السبب المثبت من الكود: الدرع كان مربوط بوقت (3 دقائق من الضغطة)
// وبيتقفل بعد 3 ثواني من حدث change — وchange بيوصل والمتصفح لسه مخفي
// على أندرويد، فالدرع كان بيقع والكاميرا لسه بتقفل، وأي حدث hidden بعد
// كده كان بيشغّل مهلة الـ15 ثانية والتسليم التلقائي والطالبة لسه في الكاميرا.
// الإصلاح: الدرع حالة مش وقت — من الضغطة على 📷 لحد ما الصورة تتأكد
// (أو الإلغاء يتأكد) والصفحة ترجع ظاهرة. بحد أقصى 10 دقائق للّقطة (v66 — كان 30 دقيقة فعليًا)
// الواحدة (حارس)، وبحد 5 لقطات للمحاولة (العدّاد بيتحفظ في الجلسة
// عشان يفضل بعد تحديث الصفحة).
export const CAMERA_SHIELD_MAX_MS = 600000; // v66: 10 دقائق بقرار المستر كحد أقصى للصورة الواحدة (كان 30 دقيقة فعليًا)
export function cameraShieldActive(pickingImage, pickingSince, nowMs) {
  if (!pickingImage) return false;
  return nowMs - pickingSince < CAMERA_SHIELD_MAX_MS;
}
// قرار حدث إخفاء الصفحة أثناء الامتحان — نقي للاختبار:
// "shielded" = التصوير شغال — ما يحصلش أي حاجة (لا مهلة ولا تراكمي).
// "already-timing" = مهلة الـ15 ثانية شغالة أصلًا — ما نعملش مؤقت تاني.
// "start-grace" = خروج حقيقي — ابدأ مهلة الـ15 ثانية واحسب مخالفة.
export function decideHiddenEvent({ pickingImage, pickingSince, hideTimerActive }, nowMs) {
  if (cameraShieldActive(pickingImage, pickingSince, nowMs)) return "shielded";
  if (hideTimerActive) return "already-timing";
  return "start-grace";
}
// قرار حدث رجوع الصفحة للظهور — نقي للاختبار:
// clearShield: تدفق التصوير خلص والصفحة كانت لسه مخفية → اقفل الدرع دلوقتي.
// cancelTimer: كان فيه مؤقت 15 ثانية شغال → الغيه (الرجوع في المهلة).
export function decideVisibleEvent({ pickingImage, pickingEndedWhileHidden, hideTimerActive }) {
  return {
    clearShield: !!(pickingImage && pickingEndedWhileHidden),
    cancelTimer: !!hideTimerActive,
    // v48: الصفحة رجعت ظاهرة والتدفق لسه ما خلصش (المتصفح ما بعتش
    // cancel عند الإلغاء) — جدوِل فحص بعد مهلة قصيرة: لو لسه الدرع
    // مرفوع ومفيش صورة بتتعالج، اقفله بدل ما يفضل مرفوع 10 دقائق
    // والخروج الحقيقي يعدي محمي.
    scheduleShieldCheck: !!(pickingImage && !pickingEndedWhileHidden)
  };
}
// حارس انتهاء الدرع: اللقطة عدّت الحد الأقصى والصفحة لسه مخفية →
export function shieldWatchdogDue(pickingSince, nowMs) {
  return nowMs - pickingSince >= CAMERA_SHIELD_MAX_MS;
}

// ---------- v45: صور الحل (pure — للاختبارات) ----------
// صور حل الامتحان بتتخزن data-URLs في مستند الامتحان نفسه، فمجموعها لازم
// يفضل أقل من حد مستند Firestore (1MB) بأمان — مع ترك مساحة لباقي حقول المستند.
export const SOLUTION_IMAGES_MAX_COUNT = 6;       // أقصى عدد صور حل لامتحان واحد
export const SOLUTION_IMAGES_TOTAL_MAX = 700000;  // أقصى مجموع حروف صور الحل (حوالي 680KB)
export const SOLUTION_IMAGE_MIN_BUDGET = 60000;   // أقل ميزانية تستاهل تصغير صورة ليها
// هل صورة حل جديدة بالحجم ده تتقبل في القايمة الحالية؟ (عدد + حجم كلي)
export function solutionImagesAccept(current, candidateLen) {
  const list = Array.isArray(current) ? current : [];
  if (list.length >= SOLUTION_IMAGES_MAX_COUNT) return false;
  const total = list.reduce((s, x) => s + String(x || "").length, 0);
  return total + candidateLen <= SOLUTION_IMAGES_TOTAL_MAX;
}
// من قايمة أطوال مرشحين، خد اللي يدخلوا بالترتيب والباقي يتخطى — نقي للاختبار
export function solutionImagesPick(currentLens, candidateLens) {
  const kept = [...(Array.isArray(currentLens) ? currentLens : [])];
  let skipped = 0;
  for (const len of candidateLens) {
    const total = kept.reduce((s, x) => s + x, 0);
    if (kept.length < SOLUTION_IMAGES_MAX_COUNT && total + len <= SOLUTION_IMAGES_TOTAL_MAX) kept.push(len);
    else skipped++;
  }
  return { kept, skipped };
}
// صور/فيديو الحل بتظهر للطالب بعد النتيجة النهائية بس (المحاولة graded)
export function shouldShowSolutionMedia(attemptStatus) {
  return attemptStatus === "graded";
}
// صورة حل سؤال واحدة: رجّعها بس لو data-URL صورة صالح، وإلا فاضية
export function validSolutionImage(v) {
  return typeof v === "string" && v.startsWith("data:image/") ? v : "";
}
export function validSolutionImages(arr) {
  return (Array.isArray(arr) ? arr : []).filter(v => typeof v === "string" && v.startsWith("data:image/"));
}

// ---------- v48: أدوات نقية لإصلاحات وظيفية ----------
// تحقق صيغة كود يدوي: حروف/أرقام وشرطة/أندرسكور بس، من غير مسافات
// داخلية ولا رموز تكسر مستند loginIndex أو يستحيل كتابتها.
export function validateStudentCode(code) {
  const c = String(code ?? "").trim();
  if (c.length < 3 || c.length > 20) return { ok: false, code: c, reason: "الكود لازم يكون من 3 لـ 20 حرف/رقم." };
  if (!/^[A-Za-z0-9_-]+$/.test(c)) return { ok: false, code: c, reason: "الكود لازم يكون حروف وأرقام بس (من غير مسافات أو رموز)." };
  return { ok: true, code: c };
}
// فصل سطر الاستيراد الجماعي: الفاصلة/التاب فاصل دايمًا، لكن « - »
// فاصل بس لو اللي بعدها رقم تليفون فعلًا — اسم فيه شرطة ما يتقطعش.
export function splitBulkLine(line) {
  const raw = String(line ?? "");
  let parts = raw.split(/[,،;؛\t]/);
  if (parts.length === 1) {
    const m = raw.match(/^(.*?)\s+-\s+([+\d][\d\s-]*)$/);
    if (m) parts = [m[1], m[2]];
  }
  const name = (parts[0] || "").trim().replace(/\s+/g, " ");
  const parentPhone = (parts.slice(1).join(" ") || "").replace(/[^\d+]/g, "").trim();
  return { name, parentPhone };
}
// ترتيب السؤال الجديد: بعد أكبر order موجود (مش عدد الأسئلة — حذف
// سؤال من النص كان بيخلي order يتكرر والترتيب يتلخبط).
export function nextQuestionOrder(questions) {
  return (questions || []).reduce((mx, q) => Math.max(mx, (q.order || 0) + 1), 0);
}
// مستند السؤال: صورة السؤال + صورة الحل في نفس المستند — مجموعهم
// لازم يفضل تحت حد Firestore بأمان وإلا الحفظ بيفشل.
export const QUESTION_DOC_IMAGES_MAX = 950000;
export function questionDocSizeOk(imageLen, solutionLen) {
  return (imageLen || 0) + (solutionLen || 0) <= QUESTION_DOC_IMAGES_MAX;
}
// عدد الأسئلة الفاضية قبل التسليم اليدوي (اختياري من غير اختيار،
// مقالي من غير نص ولا صورة) — للتنبيه قبل التسليم.
export function unansweredCount(questions, answers, answerImages) {
  let n = 0;
  for (const q of questions || []) {
    if (q.type === "mcq") { if (answers?.[q.id] === undefined) n++; }
    else {
      const txt = answers?.[q.id];
      const hasText = typeof txt === "string" && txt.trim() !== "";
      if (!hasText && !answerImages?.[q.id]) n++;
    }
  }
  return n;
}
// أسئلة اختياري من غير مفتاح إجابة (فحص قبل النشر — سؤال من غير
// مفتاح كان بيعدي للنشر وتصحيح كل الطلبة يفشل بعده).
export function missingMcqKeys(questions, keyMap) {
  return (questions || []).filter(q => q.type === "mcq" &&
    (keyMap?.[q.id] === undefined || keyMap?.[q.id] === null) &&
    (q.correctIndex === undefined || q.correctIndex === null));
}
// سلّم ضغط صورة المقالي: جودة/عرض بينزلوا لحد ما الصورة تدخل الهدف
// (ESSAY_IMAGE_TARGET_MAX) — أول خطوة أعلى جودة من قبل (1400/0.8)
// عشان خط الطالب يفضل مقروء عند التصحيح.
export const ESSAY_IMAGE_LADDER = [
  [800, 0.7], [800, 0.62], [800, 0.55], [700, 0.52], [600, 0.48]
];
// نص تأكيد «إعادة المحاولة» — بالاسم والامتحان والدرجة الحالية
// وتحذير صريح، بدل التأكيد العام اللي مسح درجة أسماء حتوش.
export function resetConfirmText({ studentName, examTitle, status, finalScore, totalMarks, attemptsCount }) {
  const lines = [
    `إعادة محاولة «${studentName || "الطالب"}» في امتحان «${examTitle || "الامتحان"}»؟`,
    status === "graded" && typeof finalScore === "number"
      ? `⚠️ الطالب ده درجته نهائية خلاص: ${finalScore}${totalMarks ? ` من ${totalMarks}` : ""} — الإعادة هتلغي الدرجة دي من النتائج والتقارير.`
      : "هيتلغي تصحيح المقالي المستني للطالب ده في الامتحان ده.",
    attemptsCount > 1 ? `هيتعمل إعادة لـ ${attemptsCount} محاولات للطالب في الامتحان ده.` : "",
    "الطالب هيقدر يدخل الامتحان من جديد بوقت كامل. متأكد؟"
  ];
  return lines.filter(Boolean).join("\n");
}
// v59: امتحانات الطالب المعروضة = المنشورة المتاحة لصفه + أي امتحان
// قديم الطالب سلّمه فعلًا (محاولة حية مش reset/superseded) حتى لو
// المستر قفل الامتحان (رجّعه مسودة) أو الطالب اتنقل لصف تاني أو خرج
// من القائمة المقيدة — عشان يقدر يفتح نتيجته القديمة ويطبعها.
// الامتحان القديم المقفول ما بيفتحش دخول جديد: startExam بيتحقق من
// examVisibleToStudent لوحده، والعرض هنا للنتيجة بس.
export function studentExamList(exams, attempts, classId, studentId) {
  const attemptedExamIds = new Set((attempts || [])
    .filter(a => a && a.studentId === studentId && a.status !== "reset" && a.status !== "superseded")
    .map(a => a.examId));
  return (exams || []).filter(e => {
    if (!e) return false;
    if (attemptedExamIds.has(e.id)) return true;
    if (e.classId !== classId || e.status !== "published") return false;
    const allowed = e.allowedStudentIds;
    return !Array.isArray(allowed) || allowed.length === 0 || allowed.includes(studentId);
  });
}
// v61: اكتمال تصحيح الاختياري — خريطة صح/غلط لازم تغطي كل سؤال
// اختياري بقيمة boolean. الخريطة الفاضية {} كانت بتعدي كأنها موجودة
// (truthy) فزرار «إعادة حساب الدرجة» ما كانش بيظهر، وشاشة النتيجة
// كانت تعتبر الدرجة نهائية وأسئلة الاختيارات «لسه ما اتحسبتش».
export function mcqCorrectComplete(questions, mcqCorrect) {
  return (questions || []).filter(q => q.type === "mcq")
    .every(q => typeof mcqCorrect?.[q.id] === "boolean");
}
export function attemptMcqNeedsRecalc(questions, attempt) {
  return !attempt || attempt.mcqScore == null ||
    !mcqCorrectComplete(questions, attempt.mcqCorrect);
}
// v61: النهائية = حالة graded + صفر مقالي مستني + تصحيح اختياري مكتمل
// (درجة + خريطة صح/غلط كاملة). أي نقص = مفيش درجة نهائية تتعرض.
export function resultFinality(questions, attempt) {
  const pendingEssayCount = (questions || [])
    .filter(q => q.type === "essay" && attempt?.essayGrades?.[q.id] === undefined).length;
  const mcqComplete = attempt?.mcqScore != null &&
    mcqCorrectComplete(questions, attempt?.mcqCorrect);
  return {
    pendingEssayCount,
    mcqComplete,
    isFinal: attempt?.status === "graded" && pendingEssayCount === 0 && mcqComplete
  };
}
// ============================================================
// نهاية الكود المضمّن
// ============================================================

// ---------------- أدوات مساعدة ----------------
const $ = (id) => document.getElementById(id);
const show = (el) => el && el.classList.remove("hidden");
const hide = (el) => el && el.classList.add("hidden");

function esc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function showError(msg) {
  const el = $("globalError");
  el.textContent = msg;
  show(el);
  window.scrollTo({ top: 0, behavior: "smooth" });
}
function clearError() { hide($("globalError")); }

function fmtDate(ts) {
  if (!ts) return "";
  const d = ts.toDate ? ts.toDate() : new Date(ts);
  return d.toLocaleString("ar-EG", { dateStyle: "medium", timeStyle: "short" });
}

// وقت الساعة فقط (بداية/نهاية الامتحان)
function fmtTime(ts) {
  if (!ts) return "—";
  const d = ts.toDate ? ts.toDate() : new Date(ts);
  return d.toLocaleTimeString("ar-EG", { hour: "numeric", minute: "2-digit" });
}

// معلومات جهاز الطالب (تليفون/متصفح) — best effort، أي فشل يرجع قيم فاضية من غير ما يكسر التسليم
async function getDeviceInfo() {
  const ua = navigator.userAgent || "";
  let deviceName = "";
  try {
    if (navigator.userAgentData?.getHighEntropyValues) {
      const hi = await navigator.userAgentData.getHighEntropyValues(["model", "platform"]);
      if (hi.model) deviceName = hi.model;
    }
  } catch { /* تجاهل */ }
  if (!deviceName) {
    if (/iPhone/i.test(ua)) deviceName = "iPhone";
    else if (/iPad/i.test(ua)) deviceName = "iPad";
    else {
      const m = ua.match(/Android[^;]*;\s*([^;)]+?)(?:\s+Build|\))/i);
      if (m) deviceName = m[1].trim();
      else if (/Android/i.test(ua)) deviceName = "Android";
    }
  }
  return { deviceUA: ua, deviceName };
}

// مدة الامتحان بصيغة مقروءة (للمحاولات القديمة من غير startedAt ترجع "غير مسجلة")
function fmtDuration(sec) {
  if (sec == null || isNaN(sec) || sec < 0) return "غير مسجلة";
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const parts = [];
  if (h > 0) parts.push(`${h} ساعة`);
  if (m > 0) parts.push(`${m} دقيقة`);
  if (s > 0 || parts.length === 0) parts.push(`${s} ثانية`);
  return parts.join(" ");
}

// ---------------- حالة التطبيق ----------------
let db = null;
let auth = null;
let session = null; // { role: "teacher", uid } أو { role: "student", studentId, name, code, classId, uid }
let currentExamId = null;      // الامتحان المفتوح في محرر المدرس
let examRun = null;            // حالة امتحان الطالب الجاري

const SESSION_KEY = "tafaha_exam_session";

function saveSession() {
  if (session) sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  else sessionStorage.removeItem(SESSION_KEY);
}
function loadSession() {
  try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); }
  catch { return null; }
}

// ---------------- التنقل بين الشاشات ----------------
// v64 — خلفية كل شاشة/تبويب من الصور الثماني (1 مدخل أحمر سادة، 2 فضي، 3 طباشيري، 4 كرتوني، 5 بنفسجي، 6 زمردي، 7 سماوية، 8 غروب)
const SCREEN_BG = { loginScreen: 1, studentScreen: 7, examScreen: 3, resultScreen: 5 };
const TAB_BG = { examsTab: 2, gradingTab: 3, resultsTab: 5, weeklyTab: 6, classesTab: 7, notificationsTab: 8, settingsTab: 4 }; // الأحمر السادة (1) للمدخل بس، وكل تبويب مدرس له خلفيته
function setBackground(n) { if (n) document.body.dataset.bg = n; }
// تحميل مسبق هادي للخلفيات عشان التبديل بين التبويبات يبقى فوري
window.addEventListener("load", () => setTimeout(() => {
  ["bg1-red.webp", "bg2-silver.webp", "bg3-chalk.webp", "bg4-cartoon.webp", "bg5-purple.webp", "bg6-emerald.webp", "bg7-sky.webp", "bg8-sunset.webp"]
    .forEach(src => { const i = new Image(); i.src = src; });
}, 1500));

function showScreen(id) {
  ["loginScreen", "teacherScreen", "studentScreen", "examScreen", "resultScreen"]
    .forEach(s => (s === id ? show($(s)) : hide($(s))));
  if (SCREEN_BG[id]) setBackground(SCREEN_BG[id]);
  else if (id === "teacherScreen") {
    const active = document.querySelector("#teacherTabs .tab.active");
    setBackground(TAB_BG[active?.dataset.tab] || 4);
  }
  window.scrollTo(0, 0);
}

function updateTopbar() {
  const who = $("whoLabel");
  if (session?.role === "teacher") { who.textContent = "👨‍🏫 المدرس"; show(who); show($("logoutBtn")); }
  else if (session?.role === "student") { who.textContent = "🎓 " + session.name; show(who); show($("logoutBtn")); }
  else { hide(who); hide($("logoutBtn")); }
}

// ---------------- الحضور (الطلبة دلوقتي) ----------------
// نبض حضور الطالب: مستند presence/{uid} بيتجدد كل 30 ثانية طول ما الطالب داخل،
// والمدرس بيقراه عشان يعرف مين فاتح الموقع ومين بيمتحن حاليًا. المستندات اللي
// آخر تحديث ليها أقدم من 90 ثانية بتتحسب «مش موجود» (المتصفح اتقفل من غير خروج).
// المدرس نفسه ما بيكتبش حضور خالص.
let presenceTimer = null;          // مؤقت نبض الطالب
let presenceRefreshTimer = null;   // مؤقت تحديث كارت المدرس
const PRESENCE_STALE_MS = 90000;

function presencePayload(status, examId = null, examTitle = null) {
  return {
    studentId: session?.studentId || null,
    name: session?.name || "",
    classId: session?.classId || null,
    status,
    examId: status === "exam" ? (examId || null) : null,
    examTitle: status === "exam" ? (examTitle || null) : null,
    updatedAt: serverTimestamp()
  };
}

function presenceStatusNow() {
  if (examRun && !examRun.submitted) return { status: "exam", examId: examRun.examId, examTitle: examRun.exam?.title || null };
  return { status: "online", examId: null, examTitle: null };
}

async function writePresence(status, examId = null, examTitle = null) {
  if (!db || session?.role !== "student") return;
  const uid = auth?.currentUser?.uid || session.uid;
  if (!uid) return;
  try { await setDoc(doc(db, "presence", uid), presencePayload(status, examId, examTitle)); }
  catch { /* الحضور مش شرط — تجاهل */ }
}

function startPresence() {
  stopPresence();
  if (session?.role !== "student") return;
  const tick = () => { const s = presenceStatusNow(); writePresence(s.status, s.examId, s.examTitle); };
  tick();
  presenceTimer = setInterval(tick, 30000);
}
function stopPresence() {
  if (presenceTimer) { clearInterval(presenceTimer); presenceTimer = null; }
}
async function clearPresence() {
  stopPresence();
  const uid = auth?.currentUser?.uid || session?.uid;
  if (!db || !uid || session?.role !== "student") return;
  try { await deleteDoc(doc(db, "presence", uid)); } catch { /* تجاهل */ }
}

// تجميع الحضور لعرض المدرس: اللي آخر تحديثه من أكتر من 90 ثانية يتحسب مش موجود.
// updatedAt الفاضي (لسه ما اتسجلش على السيرفر) بيتحسب موجود — كتابة لسه حاصلة.
function summarizePresence(docs, nowMs) {
  const fresh = docs.filter(d => d.updatedAtMs == null || nowMs - d.updatedAtMs <= PRESENCE_STALE_MS);
  const inExam = fresh.filter(d => d.status === "exam");
  return { onlineCount: fresh.length, examCount: inExam.length, inExam };
}

// v48: سجل الطلبة والصفوف بيتحفظوا في كاش 5 دقائق — كارت الحضور كان
// بيقراهم كلهم كل 30 ثانية (~10 آلاف قراءة/ساعة وصفحة المدرس مفتوحة).
let presenceOfficialCache = null; // { at, classes, officialById }
async function renderPresence(force = false) {
  const listEl = $("presenceList");
  if (!listEl || session?.role !== "teacher") return;
  // v48: التبويب المخفي ما بيحدّثش الحضور — مفيش حد شايفه أصلًا
  if (!force && document.visibilityState === "hidden") return;
  try {
    // v41 (W5): بنقرا سجل الطلبة الرسمي كمان — الاسم والصف اللي يتعرضوا
    // للمدرس بييجوا من السجل ده (قراءة مدرس)، مش من مستند الحضور اللي
    // الطالب نفسه بيكتبه (ممكن يتزوّر باسم زميله وحالة «بيمتحن»).
    if (!presenceOfficialCache || Date.now() - presenceOfficialCache.at > 5 * 60 * 1000) {
      const [classes, studentsSnap] = await Promise.all([
        getClasses(), getDocs(collection(db, "students"))
      ]);
      presenceOfficialCache = {
        at: Date.now(), classes,
        officialById: new Map(studentsSnap.docs.map(d => [d.id, d.data()]))
      };
    }
    const snap = await getDocs(collection(db, "presence"));
    const { classes, officialById } = presenceOfficialCache;
    const className = (id) => classes.find(c => c.id === id)?.name || "";
    const docs = snap.docs.map(d => {
      const data = d.data();
      const ts = data.updatedAt;
      return { ...data, updatedAtMs: ts?.toMillis ? ts.toMillis() : (ts ? new Date(ts).getTime() : null) };
    });
    // v48: طالب على جهازين بيتحسب مرة واحدة (الأحدث تحديثًا)
    const byStudent = new Map();
    for (const d of docs) {
      const key = d.studentId || d.name || Math.random();
      const cur = byStudent.get(key);
      if (!cur || (d.updatedAtMs || 0) >= (cur.updatedAtMs || 0)) byStudent.set(key, d);
    }
    const s = summarizePresence([...byStudent.values()], Date.now());
    $("presenceOnlineCount").textContent = s.onlineCount;
    $("presenceExamCount").textContent = s.examCount;
    listEl.innerHTML = s.inExam.map(d => {
      const disp = resolvePresenceDisplay(d, officialById, className);
      return `<div class="list-item"><span>🎓 ${esc(disp.name)}${disp.className ? " — " + esc(disp.className) : ""}</span><span class="hint">📝 ${esc(d.examTitle || "امتحان")}</span></div>`;
    }).join("") || `<p class="hint">مفيش حد بيمتحن دلوقتي.</p>`;
    $("presenceUpdatedAt").textContent = "آخر تحديث: " + new Date().toLocaleTimeString("ar-EG", { hour: "numeric", minute: "2-digit", second: "2-digit" });
  } catch { /* تجاهل — التحديث الجاي هيحاول تاني */ }
}

function startPresenceWidget() {
  stopPresenceWidget();
  renderPresence();
  presenceRefreshTimer = setInterval(renderPresence, 30000);
}
function stopPresenceWidget() {
  if (presenceRefreshTimer) { clearInterval(presenceRefreshTimer); presenceRefreshTimer = null; }
}

// ---------------- الإشعارات ----------------
async function addNotification(target, studentId, studentName, type, message, uid = null) {
  await addDoc(collection(db, "notifications"), {
    target, studentId, studentName, type, message, uid,
    createdAt: serverTimestamp()
  });
}
async function notifyStudentAndParent(student, type, message, uid = null) {
  await addNotification("student", student.id, student.name, type, message, uid);
  await addNotification("parent", student.id, student.name, type, message, uid);
}

// ---------------- إشعارات الموبايل (Web Push) ----------------
function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

function pushSupported() {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

async function savePushSubscription(docId, classId, subscription) {
  const json = subscription.toJSON();
  await setDoc(doc(db, "pushSubscriptions", docId), {
    studentId: docId === "teacher" ? null : docId,
    classId: classId || null,
    endpoint: json.endpoint,
    keys: { p256dh: json.keys?.p256dh || "", auth: json.keys?.auth || "" },
    updatedAt: serverTimestamp()
  });
}

async function enablePush(docId, classId, btn, statusEl) {
  const setStatus = (t) => { if (statusEl) statusEl.textContent = t; };
  if (!pushSupported()) {
    setStatus("المتصفح ده مش بيدعم الإشعارات. على آيفون: ضيف الموقع للشاشة الرئيسية الأول وبعدين فعّلها من هناك.");
    return;
  }
  try {
    if (btn) btn.disabled = true;
    const perm = await Notification.requestPermission();
    if (perm !== "granted") {
      setStatus("الإشعارات مرفوضة. فعّلها من إعدادات المتصفح (أيقونة القفل جنب العنوان ← الإشعارات ← سماح) وبعدين دوس تاني.");
      return;
    }
    const reg = await navigator.serviceWorker.register("sw.js");
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY)
      });
    }
    await savePushSubscription(docId, classId, sub);
    if (btn) btn.textContent = "الإشعارات مفعّلة ✅";
    setStatus("تمام، الإشعارات شغالة على الجهاز ده ✅");
  } catch (e) {
    setStatus("حصلت مشكلة في تفعيل الإشعارات: " + (e?.message || e));
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function refreshPushButton(btn, statusEl, docId, classId) {
  if (!btn) return;
  if (!pushSupported()) { btn.textContent = "تفعيل الإشعارات 🔔"; return; }
  try {
    if (Notification.permission === "granted") {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      if (sub) {
        btn.textContent = "الإشعارات مفعّلة ✅";
        if (statusEl) statusEl.textContent = "الإشعارات شغالة على الجهاز ده ✅";
        // إعادة حفظ الاشتراك بهدوء عشان يفضل مربوط بالحساب الحالي
        try { await savePushSubscription(docId, classId, sub); } catch { /* تجاهل */ }
        return;
      }
    }
  } catch { /* تجاهل */ }
  btn.textContent = "تفعيل الإشعارات 🔔";
}

function authErrorText(e) {
  const c = e?.code || "";
  if (c.includes("invalid-credential") || c.includes("wrong-password") || c.includes("user-not-found"))
    return "الإيميل أو كلمة السر غلط.";
  if (c.includes("invalid-email")) return "صيغة الإيميل مش صح.";
  if (c.includes("too-many-requests")) return "محاولات كتير غلط. استنى شوية وحاول تاني.";
  if (c.includes("network")) return "مشكلة في الاتصال بالإنترنت.";
  if (c.includes("operation-not-allowed")) return "تسجيل الدخول مش مفعّل في Firebase لسه.";
  return "حصلت مشكلة: " + (e?.message || e);
}

// ============================================================
// التهيئة
// ============================================================
async function init() {
  if (!isFirebaseConfigured()) {
    show($("configWarning"));
    return;
  }
  try {
    const app = initializeApp(FIREBASE_CONFIG);
    db = getFirestore(app);
    auth = getAuth(app);
  } catch (e) {
    showError("حصلت مشكلة في الاتصال بـ Firebase. تأكد من الإعدادات في firebase-config.js. (" + e.message + ")");
    return;
  }

  bindEvents();

  // فصل واجهات الدخول: الافتراضي دخول الطالب بس.
  // دخول المدرس بيظهر فقط من الرابط المنفصل (?teacher=1 أو #teacher).
  const teacherMode = new URLSearchParams(location.search).get("teacher") === "1" || location.hash === "#teacher";
  if (teacherMode) { show($("teacherLoginCard")); hide($("studentLoginCard")); }

  // استنى حالة تسجيل الدخول تتحسم قبل ما نكمل جلسة محفوظة
  await new Promise(res => {
    const un = onAuthStateChanged(auth, () => { un(); res(); });
  });

  session = loadSession();
  if (session?.role === "teacher") {
    if (auth.currentUser && !auth.currentUser.isAnonymous) {
      session.uid = auth.currentUser.uid; saveSession();
      updateTopbar();
      await enterTeacher();
      return;
    }
    session = null; saveSession();
  } else if (session?.role === "student") {
    try {
      if (!auth.currentUser) await signInAnonymously(auth);
      if (auth.currentUser && !auth.currentUser.isAnonymous) {
        await signOut(auth);
        await signInAnonymously(auth);
      }
      // v41 (W4): الجلسة المحفوظة في sessionStorage ما بتتثقش فيها على طول —
      // بتتعاد مقارنتها مع loginIndex بالكود قبل ما تتستعاد. أي اختلاف
      // (طالب اتحذف / اتغير اسمه أو صفه / كود اتبدل) = دخول من جديد.
      if (!session.code) throw new Error("stored session has no code");
      // v47: البحث بكل صيغ حالة الكود (St21 مش ST21) زي تسجيل الدخول.
      const foundIdx = await lookupLoginIndex(session.code);
      if (!validateRestoredSession(session, foundIdx ? foundIdx.data : null))
        throw new Error("stored session does not match loginIndex");
      session.code = foundIdx.code;
      session.uid = auth.currentUser.uid; saveSession();
      // v43: الجلسة المستعادة ما كانتش بتكتب uidLinks أبدًا — فلو الـuid
      // المجهول اتغير (متصفح جديد / مسح بيانات)، الطالب بيدخل الامتحان
      // من غير ربط، والتسليم بيفشل في الآخر بـ Missing or insufficient
      // permissions. بنأكد الربط هنا قبل الدخول؛ لو فشل بنرجّعه لشاشة
      // الدخول يسجّل من جديد (fail-closed عند الدخول مش عند التسليم).
      if (!(await ensureUidLink(auth.currentUser.uid, session.studentId, session.classId))) {
        // v48: الـuid الحالي ممكن يكون مربوط لطالب تاني على نفس الجهاز —
        // جرّب uid مجهول جديد قبل ما نرمي الجلسة.
        let linked = false;
        try {
          await signOut(auth);
          await signInAnonymously(auth);
          linked = await ensureUidLink(auth.currentUser?.uid, session.studentId, session.classId);
        } catch { /* تحت */ }
        if (!linked) {
          session = null; saveSession();
          updateTopbar();
          showScreen("loginScreen");
          showError("تعذّر تأكيد ربط حسابك — سجّل دخولك من جديد.");
          return;
        }
        session.uid = auth.currentUser.uid; saveSession();
      }
      updateTopbar();
      await enterStudent();
      return;
    } catch {
      session = null; saveSession();
    }
  }
  updateTopbar();
  showScreen("loginScreen");
}

// ============================================================
// ربط الأحداث
// ============================================================
function bindEvents() {
  $("teacherLoginBtn").addEventListener("click", teacherLogin);
  $("teacherEmail").addEventListener("keydown", e => { if (e.key === "Enter") teacherLogin(); });
  $("teacherPassword").addEventListener("keydown", e => { if (e.key === "Enter") teacherLogin(); });
  $("studentLoginBtn").addEventListener("click", studentLogin);
  $("studentCode").addEventListener("keydown", e => { if (e.key === "Enter") studentLogin(); });
  $("studentName").addEventListener("keydown", e => { if (e.key === "Enter") studentLogin(); });
  $("logoutBtn").addEventListener("click", logout);
  $("presenceRefreshBtn").addEventListener("click", () => { presenceOfficialCache = null; renderPresence(true); });
  $("studentPushBtn").addEventListener("click", () => enablePush(session.studentId, session.classId, $("studentPushBtn"), $("studentPushStatus")));
  $("teacherPushBtn").addEventListener("click", () => enablePush("teacher", null, $("teacherPushBtn"), $("teacherPushStatus")));

  // تبويبات المدرس
  document.querySelectorAll("#teacherTabs .tab").forEach(tab => {
    tab.addEventListener("click", () => switchTab(tab.dataset.tab));
  });

  // الصفوف والطلبة
  $("addClassBtn").addEventListener("click", addClass);
  $("addStudentBtn").addEventListener("click", addStudent);
  $("cancelEditStudentBtn").addEventListener("click", cancelEditStudent);
  $("bulkImportBtn").addEventListener("click", bulkImportStudents);
  $("bulkImportCopyBtn").addEventListener("click", () => {
    $("bulkImportResult").select();
    navigator.clipboard?.writeText($("bulkImportResult").value).catch(() => document.execCommand("copy"));
  });
  $("studentsFilterClass").addEventListener("change", renderStudents);
  // v53 — البحث بيفلتر من الكاش على طول (من غير قراءة من فايرستور مع كل حرف)
  const studentSearchEl = $("studentSearch");
  if (studentSearchEl) {
    studentSearchEl.addEventListener("input", paintStudents);
    studentSearchEl.addEventListener("search", paintStudents);
  }

  // الامتحانات
  $("createExamBtn").addEventListener("click", createExam);
  $("qType").addEventListener("change", () => {
    $("mcqOptions").style.display = $("qType").value === "mcq" ? "" : "none";
  });
  $("qImageFile").addEventListener("change", previewQuestionImage);
  $("qSolutionImageFile").addEventListener("change", previewQuestionSolutionImage); // v45
  $("removeSolutionImageBtn").addEventListener("click", removeQuestionSolutionImage); // v45
  $("addQuestionBtn").addEventListener("click", addQuestion);
  $("bulkImagesFile").addEventListener("change", handleBulkImagesSelection);
  $("saveBulkImagesBtn").addEventListener("click", saveBulkImageQuestions);
  $("publishExamBtn").addEventListener("click", publishExam);
  $("unpublishExamBtn").addEventListener("click", () => unpublishExam());
  $("editExamClass").addEventListener("change", () => renderAllowedStudents($("editExamClass").value));
  $("closeEditorBtn").addEventListener("click", () => { currentExamId = null; resetBulkImages(); hide($("examEditor")); });

  // النتائج والإعدادات
  $("resultsExam").addEventListener("change", renderResults);
  $("notTakenBtn").addEventListener("click", showNotTaken);
  // v68: تصدير النتائج CSV (منقول من الحي)
  $("exportResultsCsvBtn")?.addEventListener("click", exportResultsCsv);
  $("weekCurrentBtn").addEventListener("click", () => { weeklyWeeksAgo = 0; renderWeeklyReport(); });
  $("weekPrevBtn").addEventListener("click", () => { weeklyWeeksAgo = 1; renderWeeklyReport(); });
  $("saveSettingsBtn").addEventListener("click", saveSettings);
  $("syncLoginIndexBtn").addEventListener("click", syncLoginIndex);
  $("syncAttemptIndexBtn").addEventListener("click", syncAttemptIndex);
  $("syncAnswerKeysBtn").addEventListener("click", syncAnswerKeys);

  // الامتحان عند الطالب
  $("submitExamBtn").addEventListener("click", () => submitExam(false));
  // v48: مخرج من شاشة الامتحان لما المستر يقفله وهو جوّه
  $("examExitBtn")?.addEventListener("click", async () => {
    if (!confirm("هتخرج من شاشة الامتحان من غير تسليم — إجاباتك محفوظة وتقدر ترجع لو المستر نشره تاني. متأكد؟")) return;
    backupAnswersLocal();
    await saveExamProgress();
    stopExamRun();
    hide($("examExitBtn"));
    await renderStudentExams();
    showScreen("studentScreen"); // v66: كان showView غير موجودة فالزر معطوب
  });
  // v41: تحذير قبل الخروج من صفحة الامتحان (تحديث/قفل التبويب/رجوع) —
  // الخروج نفسه ما بيرجعش وقت جديد أصلًا (الجلسة على السيرفر بتكمل على
  // نفس الموعد النهائي)، بس التحذير بيمنع الخروج بالغلط.
  // ملحوظة: المتصفحات الحديثة بتعرض نص تحذير عام من عندها، مش النص ده.
  window.addEventListener("beforeunload", (e) => {
    if (examRun && !examRun.submitted) {
      e.preventDefault();
      e.returnValue = "لو خرجت من الامتحان هيتسلم / هينتهي وقتك";
    }
  });
  $("timerToggleBtn").addEventListener("click", toggleTimerVisibility);
  $("calcToggle").addEventListener("click", () => $("calcPanel").classList.toggle("hidden"));
  // تكبير صورة السؤال بالضغط عليها — بيشتغل في الامتحان والمراجعة وتصحيح المقالي وعرض الإجابات
  document.addEventListener("click", (e) => {
    const overlay = $("imgZoomOverlay");
    if (overlay && !overlay.classList.contains("hidden")) {
      // v63: الضغط على الصورة نفسها يبدّل بين التكبير (220%) والملاءمة،
      // والضغط على الخلفية أو زرار ✕ بيقفل.
      if (e.target === $("imgZoomImg")) { $("imgZoomImg").classList.toggle("zoom-fit"); overlay.scrollTop = 0; overlay.scrollLeft = 0; return; }
      closeImageZoom(); return;
    }
    const img = e.target.closest?.(".question-img");
    if (img && img.getAttribute("src") && !img.classList.contains("hidden")) openImageZoom(img.src);
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeImageZoom(); });
  document.querySelectorAll("[data-k]").forEach(b =>
    b.addEventListener("click", () => calcKey(b.dataset.k, b)));
  $("calcModeCalc").addEventListener("click", () => {
    $("calcModeCalc").classList.add("on"); $("calcModeEq").classList.remove("on");
    show($("calcMain")); hide($("calcEq"));
  });
  $("calcModeEq").addEventListener("click", () => {
    $("calcModeEq").classList.add("on"); $("calcModeCalc").classList.remove("on");
    hide($("calcMain")); show($("calcEq"));
  });
  $("eqSolve").addEventListener("click", solveEquation);
  $("eqType").addEventListener("change", () => {
    const sys = $("eqType").value === "sys3";
    $("eqSys3").classList.toggle("hidden", !sys);
    ["eqA","eqB","eqC"].forEach(id => $(id).classList.toggle("hidden", sys));
  });
  $("saveExamEditBtn").addEventListener("click", saveExamEdit);
  $("editExamSolutionImages").addEventListener("change", handleExamSolutionImagesSelection); // v45: صور حل الامتحان
  $("cancelEditQBtn").addEventListener("click", cancelEditQuestion);
  $("backToExamsBtn").addEventListener("click", enterStudent);
  $("cancelAutoReentryBtn").addEventListener("click", () => {
    // v42: الطالب لغى إعادة الدخول التلقائي — بيتكتم لحد تحميل الصفحة
    // الجاي، وبيرجع لقايمة امتحاناته (الجلسة بتفضل نشطة، فالدخول
    // التلقائي من شاشة الدخول أو تحديث الصفحة يفضل متاح).
    suppressAutoResume = true;
    cancelAutoReentry();
    enterStudent();
  });
  $("printQuestionsBtn").addEventListener("click", () => printExam(false));
  $("printAnswersBtn").addEventListener("click", () => printExam(true));
  $("toggleDetailedBtn").addEventListener("click", () => {
    const box = $("detailedReview");
    if (!box) return;
    const opening = box.classList.contains("hidden");
    box.classList.toggle("hidden", !opening);
    $("toggleDetailedBtn").textContent = opening ? "إخفاء الإجابات التفصيلية 🍎" : "عرض الإجابات التفصيلية 🍎";
  });
}

function switchTab(tabId) {
  setBackground(TAB_BG[tabId] || 4);
  document.querySelectorAll("#teacherTabs .tab").forEach(t =>
    t.classList.toggle("active", t.dataset.tab === tabId));
  ["classesTab", "examsTab", "gradingTab", "resultsTab", "weeklyTab", "notificationsTab", "settingsTab"]
    .forEach(id => (id === tabId ? show($(id)) : hide($(id))));
  if (tabId === "gradingTab") renderGradingQueue();
  if (tabId === "resultsTab") renderResults();
  if (tabId === "weeklyTab") renderWeeklyReport();
  if (tabId === "notificationsTab") renderTeacherNotifications();
}

// ============================================================
// دخول المدرس / الطالب
// ============================================================
async function teacherLogin() {
  clearError();
  const email = $("teacherEmail").value.trim();
  const password = $("teacherPassword").value;
  const err = $("teacherLoginError");
  hide(err);
  if (!email || !password) { err.textContent = "اكتب الإيميل وكلمة السر."; show(err); return; }

  try {
    const cred = await signInWithEmailAndPassword(auth, email, password);
    session = { role: "teacher", uid: cred.user.uid };
    saveSession();
    updateTopbar();
    $("teacherPassword").value = "";
    await enterTeacher();
  } catch (e) {
    err.textContent = authErrorText(e); show(err);
  }
}

// v47: بحث loginIndex بكل صيغ حالة الكود — بيرجع { code, data } أو null.
async function lookupLoginIndex(code) {
  return lookupLoginIndexWith(async (variant) => {
    const snap = await getDoc(doc(db, "loginIndex", variant));
    return snap.exists() ? snap.data() : null;
  }, code);
}

async function studentLogin() {
  clearError();
  // v47: الكود بيتقص بس — البحث بيجرب كل صيغ الحالة (St21 / ST21 / st21)
  // عشان الأكواد القديمة مختلطة الحالة تدخل زي الجديدة XY.
  const codeIn = $("studentCode").value.trim();
  const nameIn = $("studentName").value.trim();
  const err = $("studentLoginError");
  hide(err);
  // v41 (W4): رسالة خطأ واحدة عامة لكل حالات فشل الدخول — ما بتفرّقش
  // بين كود غلط واسم غلط (ولا حقل فاضي)، عشان محدش يعرف أنهي جزء اللي فشل.
  if (!nameIn || !codeIn) { err.textContent = LOGIN_ERROR_MESSAGE; show(err); return; }
  try {
    // تسجيل Anonymous تلقائي ورا الكواليس (الشكل قدام الطالب زي ما هو: اسم + كود)
    if (!auth.currentUser || !auth.currentUser.isAnonymous) {
      if (auth.currentUser) await signOut(auth);
      await signInAnonymously(auth);
    }
    const found = await lookupLoginIndex(codeIn);
    if (!found) { err.textContent = LOGIN_ERROR_MESSAGE; show(err); return; }
    const code = found.code;
    const d = found.data;
    // v41 (W4): مقارنة الاسم بعد التطبيع العربي (أإآ→ا، ة→ه، ى→ي، من غير
    // تشكيل/تطويل/مسافات) — الأصل زي ما هو بيتخزن، المقارنة بس اللي مطبّعة.
    if (normalizeArabicName(d.name) !== normalizeArabicName(nameIn)) {
      err.textContent = LOGIN_ERROR_MESSAGE;
      show(err); return;
    }
    // حفظ الـuid الحالي في الفهرس عشان الإشعارات توصله (أفضل محاولة — مش شرط للدخول)
    try { await updateDoc(doc(db, "loginIndex", code), { uid: auth.currentUser.uid }); } catch { /* تجاهل */ }
    // v43: ربط الـuid بالطالب (uidLinks/{uid}) — إلزامي ومؤكد بالقراءة
    // قبل الدخول (مش best-effort زي v41: فشل الربط كان بيتبلع بصمت،
    // والطالب بيدخل الامتحان عادي، وبعدين التسليم بيفشل بـ Missing or
    // insufficient permissions من غير أي تحذير مسبق).
    // v48: لو الـuid المجهول الحالي مربوط لطالب تاني (جهاز مشترك —
    // تابلت السنتر/تليفون إخوات) الدخول كان بيفشل للأبد من غير مخرج.
    // الحل: خروج + uid مجهول جديد ومحاولة ربط تانية.
    if (!(await ensureUidLink(auth.currentUser.uid, d.studentId, d.classId))) {
      try {
        await signOut(auth);
        await signInAnonymously(auth);
      } catch { /* المحاولة اللي جاية هتفشل برسالة واضحة */ }
      if (!(await ensureUidLink(auth.currentUser?.uid, d.studentId, d.classId))) {
        err.textContent = "تعذّر تأكيد ربط حسابك — حاول تسجيل الدخول تاني.";
        show(err); return;
      }
      try { await updateDoc(doc(db, "loginIndex", code), { uid: auth.currentUser.uid }); } catch { /* تجاهل */ }
    }
    session = { role: "student", studentId: d.studentId, name: d.name, code, classId: d.classId, uid: auth.currentUser.uid };
    saveSession();
    updateTopbar();
    $("studentCode").value = ""; $("studentName").value = "";
    await enterStudent();
  } catch (e) {
    err.textContent = authErrorText(e); show(err);
  }
}

// v41 (W4): إلغاء اشتراك الإشعارات عند الخروج — أفضل محاولة، مش شرط للخروج.
// بيمسح مستند pushSubscriptions بتاع الطالب (مستند المدرس اسمه "teacher") عشان
// ما توصلوش إشعارات بعد ما يخرج. اشتراك المتصفح نفسه بيتساب زي ما هو: إلغاؤه
// كان بيخلي الطالب يضطر يفعّل الإشعارات من جديد بعد كل خروج.
async function unsubscribePush() {
  try {
    const pushDocId = session?.role === "teacher" ? "teacher" : session?.studentId;
    if (db && pushDocId) await deleteDoc(doc(db, "pushSubscriptions", pushDocId));
  } catch { /* تجاهل — الخروج بيكمل عادي */ }
}

async function logout() {
  stopPresenceWidget();
  stopPresence();
  stopExamRun();
  await unsubscribePush(); // قبل signOut — محتاج الجلسة لسه موجودة
  await clearPresence(); // قبل مسح الجلسة وقبل signOut — القواعد بتطلب نفس الـuid وهو داخل
  session = null;
  saveSession();
  updateTopbar();
  try { await signOut(auth); } catch { /* تجاهل */ }
  showScreen("loginScreen");
}

// v43 — الـuid الحالي للمصادقة (مش الـuid المحفوظ في الجلسة):
// session.uid ممكن يبقى قديم لو الـuid المجهول اتغير (متصفح جديد /
// مسح بيانات) والجلسة اتستعادت — واستخدامه في استعلامات attempts
// (where uid == ...) كان بيرفض الاستعلام نفسه من القواعد، لأن
// القاعدة بتسمح بس بالـuid الحالي (request.auth.uid).
function currentUid() { return auth?.currentUser?.uid || session?.uid || null; }

// v43 — ربط الـuid الحالي بالطالب (uidLinks/{uid}) والتأكد منه بالقراءة.
// بيتنده قبل دخول أي امتحان وقبل التسليم — عشان التسليم ما يفشلش
// بـ Missing or insufficient permissions لو الـuid اتغير والربط القديم
// بقى على uid تاني (الربط كان بيتكتب بس في studentLogin كـ best-effort،
// وأبدًا ما بيتكتبش في استعادة الجلسة المحفوظة).
// الخطوات (نفس ensureUidLinkOnStore النقية): اقرأ → لو موجود وصح خلاص →
// لو مش موجود أنشئه → اقرأ تاني للتأكيد. بيرجع true لو الربط مؤكد،
// false لو فشل — والمتصل بيمنع الدخول/التسليم وقتها (fail-closed)
// بدل ما يفتح امتحان تسليمه مضمون فشله.
async function ensureUidLink(uid, studentId, classId) {
  if (!uid || !studentId || !db) return false;
  const ref = doc(db, "uidLinks", uid);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const snap = await getDoc(ref);
      const d = uidLinkDecision(snap.exists() ? snap.data() : null, studentId);
      if (d.ok) return true;
      if (!d.needCreate) return false; // مربوط لطالب تاني — دخول جديد هو الحل
      await setDoc(ref, { studentId, classId: classId || null });
      const verify = await getDoc(ref);
      if (verify.exists() && verify.data()?.studentId === studentId) return true;
    } catch { /* حاول تاني مرة */ }
    await new Promise(r => setTimeout(r, 600));
  }
  return false;
}

// v43 — رسالة خطأ التسليم بتتخنق (10 ثواني): بعد انتهاء الوقت المؤقت
// بيحاول التسليم كل ثانية، ومن غير الخنق ده الشاشة بتتغرق بنفس الرسالة.
function showSubmitErrorThrottled(msg) {
  const now = Date.now();
  if (!examRun) { showError(msg); return; }
  if (!examRun.lastSubmitErrorAt || now - examRun.lastSubmitErrorAt > 10000) {
    examRun.lastSubmitErrorAt = now;
    showError(msg);
  }
}

// ============================================================
// لوحة المدرس
// ============================================================
async function enterTeacher() {
  showScreen("teacherScreen");
  startPresenceWidget();
  await Promise.all([renderClasses(), renderExams(), loadSettings(), updateGradingBadge()]);
  refreshPushButton($("teacherPushBtn"), $("teacherPushStatus"), "teacher", null);
  switchTab("classesTab");
}

// ---------- الصفوف ----------
async function getClasses() {
  const snap = await getDocs(collection(db, "classes"));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (a.createdAt?.seconds || 0) - (b.createdAt?.seconds || 0));
}

async function addClass() {
  const name = $("newClassName").value.trim();
  if (!name) return;
  await addDoc(collection(db, "classes"), { name, createdAt: serverTimestamp() });
  $("newClassName").value = "";
  await renderClasses();
}

async function renderClasses() {
  const classes = await getClasses();
  const list = $("classesList");
  list.innerHTML = classes.map(c => `
    <div class="list-item">
      <div class="item-main"><span class="item-title">${esc(c.name)}</span></div>
      <div class="item-actions">
        <button class="btn btn-danger btn-small" data-del-class="${c.id}" type="button">حذف</button>
      </div>
    </div>`).join("");
  list.querySelectorAll("[data-del-class]").forEach(btn =>
    btn.addEventListener("click", async () => {
      // v48: حذف صف فيه طلبة/امتحانات كان بيسيبهم بـ classId معلّق
      // والتقارير تجمعهم تحت «—» — امنع الحذف لحد ما يتنقلوا.
      try {
        const [stSnap, exSnap] = await Promise.all([
          getDocs(query(collection(db, "students"), where("classId", "==", btn.dataset.delClass))),
          getDocs(query(collection(db, "exams"), where("classId", "==", btn.dataset.delClass)))
        ]);
        if (!stSnap.empty || !exSnap.empty) {
          alert(`الصف ده فيه ${stSnap.size} طالب و${exSnap.size} امتحان — انقلهم لصف تاني أو احذفهم الأول، وبعدين احذف الصف.`);
          return;
        }
        if (!confirm("حذف الصف ده؟")) return;
        await deleteDoc(doc(db, "classes", btn.dataset.delClass));
        await renderClasses();
      } catch (e) { alert("حصلت مشكلة أثناء حذف الصف: " + e.message); }
    }));

  // تعبئة القوائم المنسدلة
  const opts = classes.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join("");
  $("newStudentClass").innerHTML = opts || `<option value="">— لا توجد صفوف —</option>`;
  $("bulkImportClass").innerHTML = opts || `<option value="">— لا توجد صفوف —</option>`;
  $("examClass").innerHTML = opts || `<option value="">— لا توجد صفوف —</option>`;
  $("studentsFilterClass").innerHTML = `<option value="">كل الصفوف</option>` + opts;
  $("examNoClassWarn").classList.toggle("hidden", classes.length > 0);
  await renderStudents();
}

// ---------- الطلبة ----------
let editingStudentId = null;
let editingStudentOldCode = "";

async function addStudent() {
  const err = $("addStudentError"); hide(err);
  const name = $("newStudentName").value.trim();
  const classId = $("newStudentClass").value;
  const parentPhone = $("newStudentParentPhone").value.trim();
  // v48: تحقق صيغة الكود اليدوي (مسافات/رموز كانت بتكسر فهرس الدخول)
  const codeCheck = validateStudentCode($("newStudentCode").value);
  const code = codeCheck.code;
  if (!name || !code || !classId) {
    err.textContent = "املأ اسم الطالب والكود والصف."; show(err); return;
  }
  if (!codeCheck.ok) { err.textContent = codeCheck.reason; show(err); return; }

  // v48: فحص التكرار بكل صيغ حالة الكود (St21 وST21 ما ينفعش يبقوا
  // طالبين — بحث الدخول بيجرب الصيغ كلها)
  const codeTaken = async (exceptStudentId) => {
    for (const variant of codeVariants(code)) {
      const dupIdx = await getDoc(doc(db, "loginIndex", variant));
      if (dupIdx.exists() && dupIdx.data().studentId !== exceptStudentId) return true;
      const dup = await getDocs(query(collection(db, "students"), where("code", "==", variant)));
      if (dup.docs.some(d => d.id !== exceptStudentId)) return true;
    }
    return false;
  };

  try {
    if (editingStudentId) {
      if (await codeTaken(editingStudentId)) {
        err.textContent = "الكود ده مستخدم لطالب تاني. اختار كود مختلف."; show(err); return;
      }
      // v41 (W4): تحديث الطالب + نقل فهرس الدخول في batch واحدة — يا كلهم يا ولا واحد.
      const batch = writeBatch(db);
      batch.update(doc(db, "students", editingStudentId), { name, code, classId, parentPhone });
      if (code !== editingStudentOldCode && editingStudentOldCode) {
        batch.delete(doc(db, "loginIndex", editingStudentOldCode));
      }
      // v48: merge عشان حقل uid المحفوظ في الفهرس ما يتمسحش بالتعديل
      // (إشعارات النشر كانت بتروح بـ uid فاضي لحد دخول الطالب الجاي)
      batch.set(doc(db, "loginIndex", code),
        { studentId: editingStudentId, name, classId }, { merge: true });
      await batch.commit();
      cancelEditStudent();
      await renderStudents();
      return;
    }

    if (await codeTaken(null)) {
      err.textContent = "الكود ده مستخدم لطالب تاني. اختار كود مختلف."; show(err); return;
    }
    // v41 (W4): الطالب + فهرس دخوله في batch واحدة — فشل جزئي ما يسيبش
    // طالب متسجل من غير فهرس (ما يعرفش يدخل) أو العكس.
    const studentRef = doc(collection(db, "students"));
    const batch = writeBatch(db);
    batch.set(studentRef, { name, code, classId, parentPhone, createdAt: serverTimestamp() });
    // فهرس الدخول: بيانات خفيفة من غير رقم ولي الأمر (دي اللي الطالب بيتحقق منها)
    batch.set(doc(db, "loginIndex", code), { studentId: studentRef.id, name, classId, createdAt: serverTimestamp() });
    await batch.commit();
    $("newStudentName").value = ""; $("newStudentCode").value = ""; $("newStudentParentPhone").value = "";
    await renderStudents();
  } catch (e) {
    // v48: فشل الحفظ كان صامت — الزر يبان مش شغال
    err.textContent = "حصلت مشكلة أثناء الحفظ: " + e.message; show(err);
  }
}

function startEditStudent(s) {
  editingStudentId = s.id;
  editingStudentOldCode = s.code || "";
  $("newStudentName").value = s.name || "";
  $("newStudentCode").value = s.code || "";
  $("newStudentClass").value = s.classId || "";
  $("newStudentParentPhone").value = s.parentPhone || "";
  $("addStudentBtn").textContent = "حفظ التعديل 🍎";
  $("cancelEditStudentBtn").classList.remove("hidden");
  $("newStudentName").scrollIntoView({ behavior: "smooth", block: "center" });
}

function cancelEditStudent() {
  editingStudentId = null;
  editingStudentOldCode = "";
  $("newStudentName").value = ""; $("newStudentCode").value = ""; $("newStudentParentPhone").value = "";
  $("addStudentBtn").textContent = "إضافة طالب";
  $("cancelEditStudentBtn").classList.add("hidden");
}

// توليد كود فريد (8 حروف: XY + 6 عشوائية من crypto.getRandomValues)
// والتأكد إنه مش مستخدم — نفس فحص addStudent
async function genUniqueCode(usedInBatch, prefix = "XY") {
  for (let attempt = 0; attempt < 30; attempt++) {
    const code = generateStudentCode(undefined, prefix);
    if (usedInBatch.has(code)) continue;
    const dupIdx = await getDoc(doc(db, "loginIndex", code));
    if (dupIdx.exists()) continue;
    const dup = await getDocs(query(collection(db, "students"), where("code", "==", code)));
    if (!dup.empty) continue;
    return code;
  }
  return null;
}

// استيراد طلبة بالجملة: كل سطر «الاسم» أو «الاسم، رقم ولي الأمر»
async function bulkImportStudents() {
  const err = $("bulkImportError"); hide(err);
  const summary = $("bulkImportSummary"); hide(summary);
  const classId = $("bulkImportClass").value;
  const raw = $("bulkImportText").value || "";
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!classId) { err.textContent = "اختار الصف الأول."; show(err); return; }
  if (!lines.length) { err.textContent = "اكتب أسماء الطلبة الأول (كل طالب في سطر)."; show(err); return; }

  const btn = $("bulkImportBtn");
  btn.disabled = true; btn.textContent = "جاري التسجيل…";
  try {
    // v48: فحص التكرار في كل الصفوف مش الصف ده بس — طالب اتنقل لصف
    // تاني واتستورد هنا كان بيتعمل له نسخة تانية بكود جديد وتاريخه
    // يفضل على النسخة الأولى.
    // v41 (W4): المقارنة بالاسم المطبّع عربيًا — همزة/ة/ى/مسافات ما تفرّقش.
    const existingSnap = await getDocs(collection(db, "students"));
    const existingByName = new Map(existingSnap.docs.map(d =>
      [normalizeArabicName(d.data().name || ""), d.data().classId]));

    const className = ($("bulkImportClass").selectedOptions[0]?.textContent || "");
    const codePrefix = "XY";
    const registered = [];
    const skipped = [];
    const seenInList = new Set();
    const usedCodes = new Set();

    for (const line of lines) {
      // v48: « - » فاصل بس لو اللي بعدها رقم — اسم فيه شرطة ما يتقطعش
      const { name, parentPhone } = splitBulkLine(line);
      if (!name) { skipped.push(`${line} — سطر من غير اسم`); continue; }
      const key = normalizeArabicName(name);
      if (existingByName.has(key)) {
        skipped.push(existingByName.get(key) === classId
          ? `${name} — موجود أصلًا في الصف`
          : `${name} — موجود أصلًا في صف تاني (انقله بالتعديل بدل تسجيل نسخة تانية)`);
        continue;
      }
      if (seenInList.has(key)) { skipped.push(`${name} — مكرر في القائمة`); continue; }
      seenInList.add(key);

      const code = await genUniqueCode(usedCodes, codePrefix);
      if (!code) { skipped.push(`${name} — مقدرتش أولّد كود فريد، حاول تاني`); continue; }
      usedCodes.add(code);

      // v41 (W4): الطالب + فهرس دخوله في batch واحدة — فشل جزئي ما يسيبش
      // طالب متسجل من غير فهرس (ما يعرفش يدخل) أو العكس.
      const studentRef = doc(collection(db, "students"));
      const batch = writeBatch(db);
      batch.set(studentRef, { name, code, classId, parentPhone, createdAt: serverTimestamp() });
      batch.set(doc(db, "loginIndex", code), { studentId: studentRef.id, name, classId, createdAt: serverTimestamp() });
      await batch.commit();
      registered.push({ name, code });
      existingByName.set(key, classId);
      // عرض الأكواد تدريجيًا مع كل طالب بيتسجل (مش بس في الآخر)
      $("bulkImportResult").value = registered.map(r => `${r.name} — ${r.code}`).join("\n");
      show($("bulkImportResultWrap"));
      show($("bulkImportCopyBtn"));
    }

    $("bulkImportResult").value = registered.map(r => `${r.name} — ${r.code}`).join("\n");
    show($("bulkImportResultWrap"));
    show($("bulkImportCopyBtn"));
    let msg = `اتسجل ${registered.length} طالب ✅`;
    if (skipped.length) msg += ` — واتخطّى ${skipped.length}: ${skipped.join("؛ ")}`;
    summary.textContent = msg;
    show(summary);
    if (registered.length) $("bulkImportText").value = "";
    await renderStudents();
  } catch (e) {
    err.textContent = "حصلت مشكلة: " + e.message; show(err);
  } finally {
    btn.disabled = false; btn.textContent = "سجّل الكل 🍎";
  }
}

// v53 — بحث عن طالب: قايمة الطلبة بتتحمّل من فايرستور مرة واحدة (studentsCache)،
// والفلترة (الصف + البحث بالاسم أو الكود) بترسم من الكاش — من غير قراءة
// جديدة من فايرستور مع كل حرف بيكتبه المستر.
let studentsCache = [];
let classesCache = [];

async function renderStudents() {
  const [classes, snap] = await Promise.all([getClasses(), getDocs(collection(db, "students"))]);
  classesCache = classes;
  studentsCache = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  paintStudents();
}

function paintStudents() {
  const filter = $("studentsFilterClass").value;
  const typed = ($("studentSearch")?.value || "").trim();
  const q = normalizeArabicName(typed);
  let students = studentsCache;
  if (filter) students = students.filter(s => s.classId === filter);
  if (q) {
    const typedLower = typed.toLowerCase();
    students = students.filter(s =>
      normalizeArabicName(s.name).includes(q) || String(s.code || "").toLowerCase().includes(typedLower));
  }

  const info = $("studentSearchInfo");
  if (info) {
    if (!q) { info.textContent = ""; info.classList.add("hidden"); }
    else {
      info.textContent = students.length ? `نتيجة البحث: ${students.length} طالب` : `مفيش طالب فيه «${typed}»`;
      info.classList.remove("hidden");
    }
  }

  // v44: الطلبة متجمعين حسب الصف، ومرتبين أبجديًا جوّه كل صف — مش كله على بعضه.
  const groups = groupStudentsByClass(students, classesCache);
  $("studentsList").innerHTML = groups.map(g => `
    <h4 class="class-group-title">🍎 ${esc(g.className)} (${g.students.length})</h4>
    ${g.students.map(s => `
    <div class="list-item">
      <div class="item-main">
        <span class="item-title">${esc(s.name)}</span>
        <div class="item-sub">الكود: <span data-code-mask="${s.id}">••••</span> — الصف: ${esc(g.className)}${s.parentPhone ? " — ولي الأمر: " + esc(s.parentPhone) : ""}</div>
      </div>
      <div class="item-actions">
        <button class="btn btn-small" data-show-code="${s.id}" type="button">إظهار الكود</button>
        <button class="btn btn-small" data-edit-student="${s.id}" type="button">تعديل</button>
        <button class="btn btn-danger btn-small" data-del-student="${s.id}" type="button">حذف</button>
      </div>
    </div>`).join("")}`).join("") || `<p class="hint">${q ? "مفيش طالب مطابق للبحث." : "مفيش طلبة."}</p>`;
  // v66: الكود مخفي افتراضيًا في القائمة — بيظهر بس بضغطة صريحة لكل طالب
  $("studentsList").querySelectorAll("[data-show-code]").forEach(btn =>
    btn.addEventListener("click", () => {
      const st = students.find(x => x.id === btn.dataset.showCode);
      const mask = $("studentsList").querySelector(`[data-code-mask="${btn.dataset.showCode}"]`);
      if (!st || !mask) return;
      const showing = mask.textContent !== "••••";
      mask.textContent = showing ? "••••" : (st.code || "—");
      btn.textContent = showing ? "إظهار الكود" : "إخفاء الكود";
    }));
  $("studentsList").querySelectorAll("[data-edit-student]").forEach(btn =>
    btn.addEventListener("click", () => {
      const st = students.find(x => x.id === btn.dataset.editStudent);
      if (st) startEditStudent(st);
    }));
  $("studentsList").querySelectorAll("[data-del-student]").forEach(btn =>
    btn.addEventListener("click", async () => {
      const st = students.find(x => x.id === btn.dataset.delStudent);
      if (!confirm(`حذف الطالب «${st?.name || ""}» نهائيًا؟ مش هيقدر يدخل الموقع تاني، ومحاولاته ودرجاته القديمة هتفضل في النتائج من غير اسم.`)) return;
      try {
        await deleteDoc(doc(db, "students", btn.dataset.delStudent));
        if (st?.code) await deleteDoc(doc(db, "loginIndex", st.code)); // v66: الكود مش في HTML القائمة
        // v48: اشتراك إشعاراته بيتمسح معاه (كان بيضل يستقبل إشعارات صفه)
        try { await deleteDoc(doc(db, "pushSubscriptions", btn.dataset.delStudent)); } catch { /* تجاهل */ }
        await renderStudents();
      } catch (e) { alert("حصلت مشكلة أثناء حذف الطالب: " + e.message); }
    }));
}

// مزامنة فهرس الدخول من بيانات الطلبة الحالية (مرة واحدة بعد التأمين، أو عند الحاجة)
async function syncLoginIndex() {
  const msg = $("syncLoginIndexMsg");
  try {
    const snap = await getDocs(collection(db, "students"));
    let n = 0;
    for (const d of snap.docs) {
      const s = d.data();
      if (!s.code) continue;
      await setDoc(doc(db, "loginIndex", s.code),
        { studentId: d.id, name: s.name, classId: s.classId }, { merge: true });
      n++;
    }
    msg.textContent = `اتزامن ${n} طالب في فهرس الدخول ✅`;
    show(msg);
  } catch (e) {
    msg.textContent = "حصلت مشكلة: " + e.message;
    show(msg);
  }
}

// مزامنة فهرس المحاولات من المحاولات المسجلة (مرة واحدة — عشان التسليمات القديمة تتمنع من الدخول التاني)
async function syncAttemptIndex() {
  const msg = $("syncAttemptIndexMsg");
  try {
    const [snap, indexSnap] = await Promise.all([
      getDocs(collection(db, "attempts")),
      getDocs(collection(db, "attemptIndex"))
    ]);
    const existingIndex = new Map(indexSnap.docs.map(d => [d.id, d.data()]));
    const latest = new Map(); // studentId_examId -> بيانات الفهرس (الأحدث تسليمًا)
    for (const d of snap.docs) {
      const a = d.data();
      // v48: المحاولات المستبدَلة (superseded) برّه الاختيار — الفهرس
      // كان ممكن يتشاور على محاولة مستبدَلة ويمنع الطالب من الدخول
      if (a.status === "reset" || a.status === "superseded" || !a.studentId || !a.examId) continue;
      const key = attemptIndexId(a.studentId, a.examId);
      const ts = a.submittedAt?.seconds || 0;
      const cur = latest.get(key);
      if (!cur || ts >= cur._ts) {
        latest.set(key, {
          studentId: a.studentId, examId: a.examId, attemptId: d.id,
          submittedAt: a.submittedAt || serverTimestamp(), _ts: ts
        });
      }
    }
    let n = 0, kept = 0;
    for (const [key, v] of latest) {
      const { _ts, ...data } = v;
      // v48: فهرس سليم بيشاور على محاولة لسه صالحة ما يتكتبش فوقه
      const cur = existingIndex.get(key);
      if (cur?.attemptId && cur.attemptId !== data.attemptId) {
        const curAttempt = snap.docs.find(d => d.id === cur.attemptId)?.data();
        if (curAttempt && curAttempt.status !== "reset" && curAttempt.status !== "superseded") { kept++; continue; }
      }
      await setDoc(doc(db, "attemptIndex", key), data);
      n++;
    }
    msg.textContent = `اتزامن ${n} محاولة في فهرس المحاولات ✅${kept ? ` (و${kept} فهرس سليم اتساب زي ما هو)` : ""}`;
    show(msg);
  } catch (e) {
    msg.textContent = "حصلت مشكلة: " + e.message;
    show(msg);
  }
}

// مزامنة مفاتيح الإجابات (مرة واحدة بعد v41 — وآمنة تتكرر):
// لكل امتحان: تقرأ أسئلته (قراءة مدرس)، تبني خريطة {questionId: correctIndex}
// للأسئلة الاختيارية اللي لسه شايلة correctIndex، تكتبها في answerKeys/{examId}،
// وبعدين بس تمسح correctIndex من مستندات الأسئلة. الترتيب ده مقصود:
// المفتاح بيتكتب الأول، فلو حصلت مشكلة في النص مفيش إجابة بتضيع.
// التشغيل التاني ما بيلاقيش correctIndex في أي سؤال فما بيعملش حاجة (idempotent).
async function syncAnswerKeys() {
  const btn = $("syncAnswerKeysBtn");
  const msg = $("syncAnswerKeysMsg");
  btn.disabled = true;
  try {
    const exams = await getExams();
    let examsSynced = 0, questionsStripped = 0, errors = 0;
    for (let i = 0; i < exams.length; i++) {
      const exam = exams[i];
      msg.textContent = `بيزامن... ${i + 1}/${exams.length} (${exam.title})`;
      show(msg);
      try {
        const questions = await getQuestions(exam.id);
        const withKey = questions.filter(q => q.type === "mcq" && q.correctIndex !== undefined && q.correctIndex !== null);
        if (!withKey.length) continue;
        const answers = {};
        for (const q of withKey) answers[q.id] = q.correctIndex;
        await setDoc(doc(db, "answerKeys", exam.id), { answers }, { merge: true });
        for (const q of withKey) {
          await updateDoc(doc(db, "questions", q.id), { correctIndex: deleteField() });
          questionsStripped++;
        }
        examsSynced++;
      } catch { errors++; }
    }
    msg.textContent = `تمت مزامنة ${examsSynced} امتحان، حذف مفتاح الإجابة من ${questionsStripped} سؤال ✅${errors ? ` — ${errors} امتحان حصلت فيهم مشكلة، دوس تاني` : ""}`;
    show(msg);
  } catch (e) {
    msg.textContent = "حصلت مشكلة: " + e.message;
    show(msg);
  } finally {
    btn.disabled = false;
  }
}

// ---------- الامتحانات ----------
async function createExam() {
  const err = $("createExamError"); hide(err);
  const title = $("examTitle").value.trim();
  const classId = $("examClass").value;
  const durationMin = parseInt($("examDuration").value, 10);
  const startVal = $("examStartAt").value;
  if (!title || !classId || !durationMin || durationMin < 1) {
    err.textContent = "املأ عنوان الامتحان والصف والمدة."; show(err); return;
  }
  try {
    const ref = await addDoc(collection(db, "exams"), {
      title, classId, durationMin,
      startAt: startVal ? new Date(startVal) : null,
      status: "draft",
      solutionVideoUrl: "",
      solutionImages: [], // v45: صور حل الامتحان (بتظهر بعد النتيجة النهائية بس)
      createdAt: serverTimestamp()
    });
    $("examTitle").value = ""; $("examStartAt").value = "";
    await renderExams();
    openExamEditor(ref.id);
  } catch (e) {
    err.textContent = "حصلت مشكلة أثناء إنشاء الامتحان: " + e.message; show(err);
  }
}

async function getExams() {
  const snap = await getDocs(collection(db, "exams"));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
}

async function renderExams() {
  const [exams, classes] = await Promise.all([getExams(), getClasses()]);
  const className = (id) => classes.find(c => c.id === id)?.name || "—";
  $("examsList").innerHTML = exams.map(e => `
    <div class="list-item">
      <div class="item-main">
        <span class="item-title">${esc(e.title)}</span>
        <span class="status-chip ${e.status === "published" ? "status-published" : "status-draft"}">${e.status === "published" ? "منشور" : "مسودة"}</span>
        <div class="item-sub">الصف: ${esc(className(e.classId))} — المدة: ${e.durationMin} دقيقة${e.startAt ? " — يبدأ: " + fmtDate(e.startAt) : ""}</div>
      </div>
      <div class="item-actions">
        <button class="btn btn-primary btn-small" data-edit-exam="${e.id}" type="button">${e.status === "published" ? "عرض الأسئلة" : "الأسئلة والنشر"}</button>
        ${e.status === "published" ? `<button class="btn btn-danger btn-small" data-unpublish-exam="${e.id}" type="button">غلق الامتحان 🍎</button>` : ""}
        <button class="btn btn-danger btn-small" data-del-exam="${e.id}" type="button">حذف</button>
      </div>
    </div>`).join("");
  $("examsList").querySelectorAll("[data-edit-exam]").forEach(b =>
    b.addEventListener("click", () => openExamEditor(b.dataset.editExam)));
  $("examsList").querySelectorAll("[data-unpublish-exam]").forEach(b =>
    b.addEventListener("click", () => unpublishExam(b.dataset.unpublishExam)));
  $("examsList").querySelectorAll("[data-del-exam]").forEach(b =>
    b.addEventListener("click", async () => {
      const examId = b.dataset.delExam;
      const examTitle = exams.find(x => x.id === examId)?.title || "الامتحان";
      // v41 (W5): الحذف بيمسح أسئلة الامتحان وفهرس محاولاته كمان —
      // المحاولات اللي اتسلمت نفسها والنتايج بتفضل موجودة.
      if (!confirm(`حذف امتحان «${examTitle}» وأسئلته وفهرس محاولاته نهائيًا؟ المحاولات اللي اتسلمت هتفضل في قاعدة البيانات بس مش هتقدر توصل لنتايجها من الموقع.`)) return;
      const qs = await getDocs(query(collection(db, "questions"), where("examId", "==", examId)));
      await Promise.all(qs.docs.map(d => deleteDoc(d.ref)));
      await deleteDoc(doc(db, "exams", examId));
      // v41: امسح مفتاح إجابات الامتحان كمان (best effort)
      try { await deleteDoc(doc(db, "answerKeys", examId)); } catch { /* تجاهل */ }
      // v41 (W5): امسح فهرس محاولات الامتحان ده كمان (best effort، على دفعات 500)
      try {
        const idxSnap = await getDocs(query(collection(db, "attemptIndex"), where("examId", "==", examId)));
        for (let i = 0; i < idxSnap.docs.length; i += 500) {
          const batch = writeBatch(db);
          idxSnap.docs.slice(i, i + 500).forEach(d => batch.delete(d.ref));
          await batch.commit();
        }
      } catch { /* تجاهل */ }
      // v48: تنبيهات تصحيح وجلسات الامتحان المحذوف بتتمسح معاه —
      // watchFeed كانت بتفضل تنبّه على مقالي امتحان مش موجود أصلًا.
      for (const coll of ["watchFeed", "examSessions"]) {
        try {
          const snap2 = await getDocs(query(collection(db, coll), where("examId", "==", examId)));
          for (let i = 0; i < snap2.docs.length; i += 500) {
            const batch = writeBatch(db);
            snap2.docs.slice(i, i + 500).forEach(d => batch.delete(d.ref));
            await batch.commit();
          }
        } catch { /* تجاهل */ }
      }
      if (currentExamId === examId) { currentExamId = null; hide($("examEditor")); }
      await renderExams();
    }));

  // قائمة امتحانات النتائج
  $("resultsExam").innerHTML = exams.map(e =>
    `<option value="${e.id}">${esc(e.title)} (${e.status === "published" ? "منشور" : "مسودة"})</option>`).join("");
}

async function openExamEditor(examId) {
  currentExamId = examId;
  const snap = await getDoc(doc(db, "exams", examId));
  if (!snap.exists()) return;
  const exam = snap.data();
  $("examEditorTitle").textContent = "أسئلة: " + exam.title;
  $("examEditorStatus").textContent = exam.status === "published"
    ? "الامتحان منشور — تقدر تعدّل بياناته وأسئلته ودرجاتها."
    : "الامتحان مسودة — ضيف الأسئلة وبعدين انشره.";
  // v48: تحذير لو فيه محاولات مسلمة — تعديل الأسئلة/الدرجات بعد
  // التسليم بيغيّر المجموع والنسب بأثر رجعي لكل الطلبة.
  try {
    const attSnap = await getDocs(query(collection(db, "attempts"),
      where("examId", "==", examId), limit(1)));
    if (!attSnap.empty) {
      $("examEditorStatus").textContent += " ⚠️ فيه طلبة سلّموا الامتحان ده خلاص — تعديل الأسئلة أو الدرجات هيغيّر المجموع والنسب للي سلّموا.";
    }
  } catch { /* تجاهل */ }
  $("questionForm").style.display = "";
  $("publishExamBtn").style.display = exam.status === "published" ? "none" : "";
  $("unpublishExamBtn").style.display = exam.status === "published" ? "" : "none";
  const classes = await getClasses();
  $("editExamClass").innerHTML = classes.map(c =>
    `<option value="${c.id}"${c.id === exam.classId ? " selected" : ""}>${esc(c.name)}</option>`).join("");
  $("editExamTitle").value = exam.title;
  $("editExamDuration").value = exam.durationMin;
  $("editExamStartAt").value = exam.startAt?.toDate
    ? new Date(exam.startAt.toDate().getTime() - exam.startAt.toDate().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : "";
  $("editExamSolutionVideoUrl").value = exam.solutionVideoUrl || "";
  // v45: صور حل الامتحان — حمّل الصور المحفوظة في المحرر
  pendingSolutionImages = validSolutionImages(exam.solutionImages);
  renderExamSolutionImages();
  allowedStudentSelection = new Set(Array.isArray(exam.allowedStudentIds) ? exam.allowedStudentIds : []);
  await renderAllowedStudents(exam.classId);
  cancelEditQuestion();
  resetBulkImages();
  show($("examEditor"));
  await renderQuestions();
  $("examEditor").scrollIntoView({ behavior: "smooth" });
}

// v41 (W5): حساب قائمة النشر لطلبة معينين من حالة المحرر الحالية
// (اختيارات المدرس في القائمة، مفلترة على طلبة الصف فعلًا — فاضية = كل الصف).
// النشر لازم يحفظها الأول، عشان ما ينشرش بقايمة قديمة/كل الصف بعد ما
// المدرس عدّل الاختيارات من غير ما يدوس «حفظ التعديلات».
async function computeAllowedStudentIds(classId) {
  const classStudentsSnap = await getDocs(query(collection(db, "students"), where("classId", "==", classId)));
  const classStudentIds = new Set(classStudentsSnap.docs.map(d => d.id));
  return resolveAllowedStudentIds(allowedStudentSelection, classStudentIds);
}

async function saveExamEdit() {
  const err = $("editExamError"); hide(err);
  if (!currentExamId) return;
  const title = $("editExamTitle").value.trim();
  const classId = $("editExamClass").value;
  const durationMin = parseInt($("editExamDuration").value, 10);
  const startVal = $("editExamStartAt").value;
  if (!title || !classId || !durationMin || durationMin < 1) {
    err.textContent = "املأ العنوان والصف والمدة."; show(err); return false;
  }
  const solutionVideoUrl = $("editExamSolutionVideoUrl").value.trim();
  if (solutionVideoUrl && !/^https?:\/\//i.test(solutionVideoUrl)) {
    err.textContent = "رابط فيديو الحل لازم يبدأ بـ https:// — أو سيبه فاضي."; show(err); return false;
  }
  try {
    const allowedStudentIds = await computeAllowedStudentIds(classId);
    await updateDoc(doc(db, "exams", currentExamId), {
      title, classId, durationMin, startAt: startVal ? new Date(startVal) : null,
      solutionVideoUrl, allowedStudentIds,
      solutionImages: pendingSolutionImages // v45: صور حل الامتحان
    });
  } catch (e) {
    err.textContent = "حصلت مشكلة أثناء حفظ التعديلات: " + e.message; show(err);
    return false;
  }
  await renderExams();
  await openExamEditor(currentExamId);
  return true;
}

// ---------- v45: صور حل الامتحان ----------
let pendingSolutionImages = []; // data-URLs لصور حل الامتحان في المحرر الحالي
function renderExamSolutionImages() {
  const list = $("examSolutionImagesList");
  if (!list) return;
  list.innerHTML = pendingSolutionImages.map((src, i) => `
    <div class="sol-thumb">
      <img src="${esc(src)}" alt="صورة حل ${i + 1}">
      <button class="btn btn-danger btn-small" data-sol-del="${i}" type="button">حذف</button>
    </div>`).join("");
  list.querySelectorAll("[data-sol-del]").forEach(b =>
    b.addEventListener("click", () => {
      pendingSolutionImages.splice(parseInt(b.dataset.solDel, 10), 1);
      renderExamSolutionImages();
    }));
  const totalKB = Math.round(pendingSolutionImages.reduce((s, x) => s + x.length, 0) * 0.75 / 1024);
  $("examSolutionImagesStatus").textContent = pendingSolutionImages.length
    ? `عدد الصور: ${pendingSolutionImages.length} من ${SOLUTION_IMAGES_MAX_COUNT} — الحجم التقريبي: ${totalKB} كيلوبايت.`
    : "";
}
async function handleExamSolutionImagesSelection() {
  const input = $("editExamSolutionImages");
  const files = Array.from(input.files || []);
  input.value = "";
  if (!files.length) return;
  const status = $("examSolutionImagesStatus");
  let skipped = 0;
  for (let i = 0; i < files.length; i++) {
    status.textContent = `بيجهّز الصور... ${i}/${files.length}`;
    try {
      const totalSoFar = pendingSolutionImages.reduce((s, x) => s + x.length, 0);
      const budget = SOLUTION_IMAGES_TOTAL_MAX - totalSoFar;
      // الصورة بتتصغّر على قد الميزانية المتبقية من الحجم الكلي، ولو حتى
      // أصغر نسخة ما دخلتش في الميزانية بتتخطى وبيتقال للمدرس.
      if (pendingSolutionImages.length >= SOLUTION_IMAGES_MAX_COUNT || budget < SOLUTION_IMAGE_MIN_BUDGET) { skipped++; continue; }
      const img = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error("read"));
        reader.onload = () => {
          const im = new Image();
          im.onload = () => resolve(im);
          im.onerror = () => reject(new Error("image"));
          im.src = reader.result;
        };
        reader.readAsDataURL(files[i]);
      });
      const out = compressImageToBudget(img, Math.min(QUESTION_IMAGE_MAX, budget));
      if (!solutionImagesAccept(pendingSolutionImages, out.length)) { skipped++; continue; }
      pendingSolutionImages.push(out);
    } catch { skipped++; }
  }
  renderExamSolutionImages();
  if (skipped) {
    const cur = $("examSolutionImagesStatus").textContent;
    $("examSolutionImagesStatus").textContent = (cur ? cur + " — " : "") +
      `اتخطت ${skipped} صورة عشان العدد (أقصى ${SOLUTION_IMAGES_MAX_COUNT}) أو الحجم الكلي. قلل الصور أو استخدم صور أصغر.`;
  }
}

// ---------- غلق الامتحان + النشر لطلبة معينين ----------
let allowedStudentSelection = new Set(); // اختيارات المدرس الحالية في المحرر (studentIds)
let allowedListStudentIds = [];          // طلبة الصف المعروضين في القائمة حاليًا

async function unpublishExam(examId) {
  const id = examId || currentExamId;
  if (!id) return;
  if (!confirm("الطلبة مش هيشوفوا الامتحان بعد كده. المحاولات اللي اتسلمت هتفضل موجودة بنتايجها. متأكد؟")) return;
  // v48: everPublished بتتسجل هنا كمان عشان إعادة النشر ما تكررش الإشعارات
  await updateDoc(doc(db, "exams", id), { status: "draft", everPublished: true });
  await renderExams();
  if (currentExamId === id) await openExamEditor(id);
}

async function renderAllowedStudents(classId) {
  const box = $("allowedStudentsList");
  if (!box || !classId) { allowedListStudentIds = []; return; }
  const snap = await getDocs(query(collection(db, "students"), where("classId", "==", classId)));
  const students = snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (a.name || "").localeCompare(b.name || "", "ar"));
  allowedListStudentIds = students.map(s => s.id);
  box.innerHTML = students.length ? students.map(s => `
    <label class="check-field"><input type="checkbox" data-allowed-student="${s.id}"${allowedStudentSelection.has(s.id) ? " checked" : ""}> <span>${esc(s.name)}</span></label>`).join("")
    : `<p class="hint">مفيش طلبة مسجلين في الصف ده لسه.</p>`;
  box.querySelectorAll("[data-allowed-student]").forEach(cb =>
    cb.addEventListener("change", () => {
      if (cb.checked) allowedStudentSelection.add(cb.dataset.allowedStudent);
      else allowedStudentSelection.delete(cb.dataset.allowedStudent);
      updateAllowedStudentsHint();
    }));
  updateAllowedStudentsHint();
}

function updateAllowedStudentsHint() {
  const n = [...allowedStudentSelection].filter(id => allowedListStudentIds.includes(id)).length;
  $("allowedStudentsHint").textContent = n === 0
    ? "سيبها فاضية = الامتحان متاح لكل طلبة الصف."
    : `الامتحان هيبقى متاح لـ ${n} طالب بس من الصف.`;
}

// هل الامتحان ظاهر/متاح للطالب ده؟ (منشور + مفيش قائمة مقيدة أو الطالب فيها)
function examVisibleToStudent(exam, studentId) {
  if (!exam || exam.status !== "published") return false;
  const allowed = exam.allowedStudentIds;
  if (!Array.isArray(allowed) || allowed.length === 0) return true;
  return allowed.includes(studentId);
}

async function getQuestions(examId) {
  const snap = await getDocs(query(collection(db, "questions"), where("examId", "==", examId)));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (a.order || 0) - (b.order || 0));
}

// ---------- مفاتيح الإجابات (answerKeys) ----------
// v41: الإجابة الصحيحة للاختياري ما بتتخزنش في مستند السؤال نفسه
// (مستندات الأسئلة بيقراها أي طالب مسجّل)، لكن في مجموعة answerKeys/{examId}
// اللي المدرس بس اللي بيقراها وبيكتبها (قواعد Firestore v7).
// شكل المستند: { answers: { questionId: correctIndex } }

// قراءة مفتاح إجابات امتحان (بترمي خطأ لو القراءة فشلت — المتصل يقرر يعمل إيه)
async function getAnswerKey(examId) {
  const snap = await getDoc(doc(db, "answerKeys", examId));
  if (!snap.exists()) return {};
  return snap.data().answers || {};
}

// قراءة آمنة للعرض (المدرس بس): أي فشل بيرجع خريطة فاضية من غير ما يكسر العرض
async function getAnswerKeySafe(examId) {
  try { return await getAnswerKey(examId); } catch { return {}; }
}

// قراءة مفتاح الإجابات مع محاولة تانية واحدة لو فشلت — ولو فشلت برضه بيترمي الخطأ
// (من غير ما نفبرك درجة — المتصل بيسيب الدرجات null)
async function readAnswerKeyWithRetry(examId) {
  try { return await getAnswerKey(examId); }
  catch { return await getAnswerKey(examId); }
}

// دالة نقية: حساب درجة الاختياري من إجابات الطالب ومفتاح الإجابات،
// من غير أي قراءة من Firestore — عشان تتختبر لوحدها.
// بترجع الدرجة + خريطة صح/غلط لكل سؤال اختياري (لمراجعة الطالب).
function computeMcq(questions, answers, keyMap) {
  let mcqScore = 0;
  const mcqCorrect = {};
  for (const q of questions) {
    if (q.type !== "mcq") continue;
    const correct = keyMap[q.id];
    const ok = correct !== undefined && correct !== null && answers?.[q.id] === correct;
    mcqCorrect[q.id] = ok;
    if (ok) mcqScore += q.marks;
  }
  return { mcqScore, mcqCorrect };
}

// fail-closed: لو فيه سؤال اختياري مالوش إجابة في المفتاح (الامتحان لسه
// ما اتزامنش، أو المزامنة ما كملتش)، ما نحسبش درجة ناقصة/غلط —
// نرمي خطأ والمتصل يسيب الدرجات null لحد ما المستر يزامن ويعيد الحساب.
function assertKeyComplete(questions, keyMap) {
  const missing = questions.some(q => q.type === "mcq" && (keyMap[q.id] === undefined || keyMap[q.id] === null));
  if (missing) throw new Error("مفاتيح إجابات الامتحان ده لسه ما اتزامنتش — دوس «مزامنة مفاتيح الإجابات» الأول");
}

// كتابة/تحديث إجابة سؤال واحد في مفتاح الامتحان (المدرس بس)
async function writeAnswerKeyEntry(examId, questionId, correctIndex) {
  await setDoc(doc(db, "answerKeys", examId),
    { answers: { [questionId]: correctIndex } }, { merge: true });
}

// مسح إجابة سؤال من المفتاح (best effort — لو فشلت ما تكسرش الحذف نفسه)
async function deleteAnswerKeyEntry(examId, questionId) {
  try {
    await updateDoc(doc(db, "answerKeys", examId),
      { [`answers.${questionId}`]: deleteField() });
  } catch { /* تجاهل */ }
}

// خريطة مفاتيح الامتحان المفتوح في محرر المدرس (بتتحدث مع كل renderQuestions)
let editorAnswerKey = {};

async function renderQuestions() {
  if (!currentExamId) return;
  const examSnap = await getDoc(doc(db, "exams", currentExamId));
  const isDraft = examSnap.exists() && examSnap.data().status === "draft";
  const questions = await getQuestions(currentExamId);
  // v41: علامة ✅ بتتقرأ من مفتاح الإجابات (المدرس بس) — مع fallback لـ correctIndex
  // للأسئلة اللي لسه ما اتزامنتش (قبل ما المستر يدوس مزامنة مفاتيح الإجابات)
  editorAnswerKey = await getAnswerKeySafe(currentExamId);
  const letters = ["أ", "ب", "ج", "د"];
  $("questionsList").innerHTML = questions.map((q, i) => `
    <div class="list-item">
      <div class="item-main">
        <span class="item-title">س${i + 1} (${q.type === "mcq" ? "اختياري" : "مقالي"} — ${q.marks} درجة)</span>
        <div>${esc(q.text)}</div>
        ${q.imageUrl ? `<img class="question-img" src="${esc(q.imageUrl)}" alt="صورة السؤال">` : ""}
        ${q.solutionImage ? `<div class="item-sub">🍎 فيه صورة حل للسؤال</div>` : ""}
        ${q.type === "mcq" ? `<div class="item-sub">${q.options.map((o, j) =>
          `${letters[j]}) ${esc(o)}${j === (editorAnswerKey[q.id] ?? q.correctIndex) ? " ✅" : ""}`).join(" &nbsp; ")}</div>` : ""}
      </div>
      <div class="item-actions">
        <button class="btn btn-primary btn-small" data-edit-q="${q.id}" type="button">تعديل</button>
        <button class="btn btn-danger btn-small" data-del-q="${q.id}" type="button">حذف</button>
      </div>
    </div>`).join("");
  $("questionsList").querySelectorAll("[data-del-q]").forEach(b =>
    b.addEventListener("click", async () => {
      if (!confirm("حذف السؤال ده؟")) return;
      await deleteDoc(doc(db, "questions", b.dataset.delQ));
      // v41: امسح إجابته من مفتاح الامتحان كمان (best effort)
      await deleteAnswerKeyEntry(currentExamId, b.dataset.delQ);
      await renderQuestions();
    }));
  $("questionsList").querySelectorAll("[data-edit-q]").forEach(b =>
    b.addEventListener("click", () => {
      const q = questions.find(x => x.id === b.dataset.editQ);
      if (q) editQuestion(q);
    }));
}

// تحويل صورة السؤال لـ data-URL بأفضل جودة ممكنة عشان النص يفضل مقروء
// (عرض أقصى 2400 — JPEG بجودة 0.88) مع تخفيض تدريجي للجودة/العرض
// لو الحجم عدّى حد مستند Firestore (950 ألف حرف)
const QUESTION_IMAGE_MAX = 950000;
// v45: تصغير صورة لحد حجم معين (حروف) — بيمشي على نفس سلّم جودة صورة
// السؤال، وبيرجع أصغر نتيجة لو مفيش خطوة وصلت للحد.
function compressImageToBudget(img, maxChars) {
  const attempts = [
    [2400, 0.88], [2400, 0.8], [2000, 0.82], [1600, 0.82], [1280, 0.78], [1024, 0.72], [900, 0.65]
  ];
  let out = "";
  for (const [maxW, quality] of attempts) {
    const scale = Math.min(1, maxW / img.width);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    out = canvas.toDataURL("image/jpeg", quality);
    if (out.length <= maxChars) break;
  }
  return out;
}
function questionImageDataUrl(img) {
  return compressImageToBudget(img, QUESTION_IMAGE_MAX);
}

// معاينة صورة السؤال المرفوعة
let pendingImageData = "";
let pendingImageProcessing = false; // v48: صورة لسه بتتجهز — الحفظ يستنى
function previewQuestionImage() {
  const file = $("qImageFile").files[0];
  pendingImageData = "";
  hide($("qImagePreview"));
  if (!file) return;
  pendingImageProcessing = true;
  const reader = new FileReader();
  reader.onerror = () => { pendingImageProcessing = false; };
  reader.onload = () => {
    const img = new Image();
    img.onerror = () => { pendingImageProcessing = false; };
    img.onload = () => {
      pendingImageData = questionImageDataUrl(img);
      pendingImageProcessing = false;
      $("qImagePreview").src = pendingImageData;
      show($("qImagePreview"));
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

// معاينة صورة حل السؤال المرفوعة (v45) — نفس ضغط صورة السؤال (2400 / 0.88)
let pendingSolutionImageData = "";
let pendingSolutionImageProcessing = false;
function previewQuestionSolutionImage() {
  const file = $("qSolutionImageFile").files[0];
  pendingSolutionImageData = "";
  hide($("qSolutionImagePreview"));
  hide($("removeSolutionImageBtn"));
  if (!file) return;
  pendingSolutionImageProcessing = true;
  const reader = new FileReader();
  reader.onerror = () => { pendingSolutionImageProcessing = false; };
  reader.onload = () => {
    const img = new Image();
    img.onerror = () => { pendingSolutionImageProcessing = false; };
    img.onload = () => {
      pendingSolutionImageData = questionImageDataUrl(img);
      pendingSolutionImageProcessing = false;
      $("qSolutionImagePreview").src = pendingSolutionImageData;
      show($("qSolutionImagePreview"));
      show($("removeSolutionImageBtn"));
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}
function removeQuestionSolutionImage() {
  pendingSolutionImageData = "";
  $("qSolutionImageFile").value = "";
  hide($("qSolutionImagePreview"));
  hide($("removeSolutionImageBtn"));
}

let editingQuestionId = null;
function editQuestion(q) {
  editingQuestionId = q.id;
  $("questionFormTitle").textContent = "تعديل سؤال";
  $("addQuestionBtn").textContent = "حفظ التعديل";
  show($("cancelEditQBtn"));
  $("qType").value = q.type;
  $("qText").value = q.text || "";
  $("qMarks").value = q.marks;
  $("qImageUrl").value = (q.imageUrl && !q.imageUrl.startsWith("data:")) ? q.imageUrl : "";
  pendingImageData = (q.imageUrl && q.imageUrl.startsWith("data:")) ? q.imageUrl : "";
  if (pendingImageData) { $("qImagePreview").src = pendingImageData; show($("qImagePreview")); }
  else hide($("qImagePreview"));
  // v45: صورة حل السؤال (لو متسجلة)
  pendingSolutionImageData = validSolutionImage(q.solutionImage);
  if (pendingSolutionImageData) {
    $("qSolutionImagePreview").src = pendingSolutionImageData;
    show($("qSolutionImagePreview"));
    show($("removeSolutionImageBtn"));
  } else {
    hide($("qSolutionImagePreview"));
    hide($("removeSolutionImageBtn"));
  }
  $("qSolutionImageFile").value = "";
  if (q.type === "mcq") {
    [0, 1, 2, 3].forEach(i => { $("qOpt" + i).value = q.options?.[i] || ""; });
    // v41: حرف الإجابة الصحيحة من مفتاح الامتحان (مع fallback لـ correctIndex للأسئلة اللي لسه ما اتزامنتش)
    document.querySelector(`input[name="qCorrect"][value="${editorAnswerKey[q.id] ?? q.correctIndex ?? 0}"]`).checked = true;
  }
  $("mcqOptions").style.display = q.type === "mcq" ? "" : "none";
  $("questionForm").scrollIntoView({ behavior: "smooth" });
}
function cancelEditQuestion() {
  editingQuestionId = null;
  $("questionFormTitle").textContent = "إضافة سؤال";
  $("addQuestionBtn").textContent = "إضافة السؤال";
  hide($("cancelEditQBtn"));
  $("qText").value = ""; $("qImageUrl").value = ""; $("qImageFile").value = "";
  pendingImageData = ""; hide($("qImagePreview"));
  removeQuestionSolutionImage(); // v45: صفّر صورة الحل كمان
  [0, 1, 2, 3].forEach(i => { $("qOpt" + i).value = ""; });
}

async function addQuestion() {
  const err = $("addQuestionError"); hide(err);
  if (!currentExamId) return;
  // v48: صورة لسه بتتجهز (FileReader) — الحفظ قبل ما تخلص كان بيحفظ
  // السؤال من غير الصورة بصمت
  if (pendingImageProcessing || pendingSolutionImageProcessing) {
    err.textContent = "استنى ثانية لحد ما الصورة تتجهز وبعدين احفظ."; show(err); return;
  }
  const type = $("qType").value;
  const text = $("qText").value.trim();
  const marks = parseFloat($("qMarks").value);
  const imageUrl = pendingImageData || $("qImageUrl").value.trim();
  if ((!text && !imageUrl) || !marks || marks <= 0) { err.textContent = "اكتب نص السؤال أو أضف صورة، وحدد الدرجة."; show(err); return; }
  // v48: صورة السؤال + صورة الحل في نفس المستند — مجموعهم لازم يدخل
  // حد Firestore وإلا الحفظ بيفشل (وكان بيفشل بصمت)
  if (!questionDocSizeOk(imageUrl.startsWith("data:") ? imageUrl.length : 0, pendingSolutionImageData.length)) {
    err.textContent = "صورة السؤال وصورة الحل مع بعض كبار أوي. صغّر واحدة فيهم أو استخدم رابط لصورة السؤال."; show(err); return;
  }
  const data = { examId: currentExamId, type, text, imageUrl, marks, createdAt: serverTimestamp(), solutionImage: pendingSolutionImageData }; // v45: صورة حل السؤال (فاضية = مفيش)
  // v41: الإجابة الصحيحة ما بتتكتبش في مستند السؤال أبدًا — بتتكتب في answerKeys/{examId} بس
  let correctIndex = null;
  if (type === "mcq") {
    const options = [0, 1, 2, 3].map(i => $("qOpt" + i).value.trim());
    if (options.some(o => !o)) { err.textContent = "الاختياري لازم 4 اختيارات كاملة."; show(err); return; }
    data.options = options;
    correctIndex = parseInt(document.querySelector('input[name="qCorrect"]:checked').value, 10);
  }
  try {
    if (editingQuestionId) {
      delete data.createdAt;
      await updateDoc(doc(db, "questions", editingQuestionId), data);
      if (type === "mcq") await writeAnswerKeyEntry(currentExamId, editingQuestionId, correctIndex);
      else await deleteAnswerKeyEntry(currentExamId, editingQuestionId); // اتحوّل لمقالي — امسح إجابته من المفتاح
      cancelEditQuestion();
    } else {
      const existing = await getQuestions(currentExamId);
      data.order = nextQuestionOrder(existing); // v48: بعد أكبر order مش عدد الأسئلة
      const ref = await addDoc(collection(db, "questions"), data);
      if (type === "mcq") await writeAnswerKeyEntry(currentExamId, ref.id, correctIndex);
      $("qText").value = ""; $("qImageUrl").value = ""; $("qImageFile").value = "";
      pendingImageData = ""; hide($("qImagePreview"));
      removeQuestionSolutionImage(); // v45: صفّر صورة الحل كمان
      [0, 1, 2, 3].forEach(i => { $("qOpt" + i).value = ""; });
    }
    await renderQuestions();
  } catch (e) {
    err.textContent = "حصلت مشكلة أثناء حفظ السؤال: " + e.message; show(err);
  }
}

// ---------- رفع صور أسئلة بالجملة ----------
// تصغير صورة ملف بنفس طريقة صورة السؤال الواحد (questionImageDataUrl —
// عرض أقصى 2400 بجودة 0.88 مع تخفيض تدريجي عند الحاجة)
function shrinkImageFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("read"));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("image"));
      img.onload = () => resolve(questionImageDataUrl(img));
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

// ---------- تكبير صورة السؤال (نافذة داخل نفس الصفحة) ----------
// الضغط على أي صورة سؤال بيفتحها كبيرة على الشاشة كلها، والضغط في أي مكان بيقفلها.
// نافذة DOM داخلية بس — من غير تنقّل ولا نافذة جديدة، فما بتفعّلش حماية الخروج من الامتحان.
function openImageZoom(src) {
  const overlay = $("imgZoomOverlay");
  const big = $("imgZoomImg");
  if (!overlay || !big || !src) return;
  big.src = src;
  big.classList.remove("zoom-fit");
  overlay.scrollTop = 0;
  overlay.scrollLeft = 0;
  show(overlay);
}
function closeImageZoom() {
  const overlay = $("imgZoomOverlay");
  if (overlay) hide(overlay);
}

const BULK_IMAGE_MAX = 950000;    // نفس حد حجم الصورة الواحدة في addQuestion
const BULK_TOTAL_MAX = 25000000;  // حد الحجم الكلي لكل الصور مجتمعة (حروف base64)
let bulkImageItems = [];          // { dataUrl, tooBig, failed, marks, type, correctIndex }

function resetBulkImages() {
  bulkImageItems = [];
  const f = $("bulkImagesFile"); if (f) f.value = "";
  hide($("bulkImagesError")); hide($("bulkImagesSaved")); hide($("bulkImagesProgress"));
  renderBulkImagesList();
}

async function handleBulkImagesSelection() {
  const err = $("bulkImagesError"); hide(err);
  hide($("bulkImagesSaved"));
  const files = Array.from($("bulkImagesFile").files || []);
  bulkImageItems = [];
  renderBulkImagesList();
  if (!files.length) return;
  const prog = $("bulkImagesProgress");
  prog.textContent = `بيجهّز الصور... 0/${files.length}`;
  show(prog);
  for (let i = 0; i < files.length; i++) {
    try {
      const dataUrl = await shrinkImageFile(files[i]);
      bulkImageItems.push({ dataUrl, tooBig: dataUrl.length > BULK_IMAGE_MAX, failed: false, marks: 1, type: "mcq", correctIndex: 0 });
    } catch {
      bulkImageItems.push({ dataUrl: "", tooBig: false, failed: true, marks: 1, type: "mcq", correctIndex: 0 });
    }
    prog.textContent = `بيجهّز الصور... ${i + 1}/${files.length}`;
  }
  hide(prog);
  renderBulkImagesList();
}

function renderBulkImagesList() {
  const list = $("bulkImagesList");
  if (!list) return;
  const letters = ["أ", "ب", "ج", "د"];
  list.innerHTML = bulkImageItems.map((it, i) => `
    <div class="list-item bulk-item">
      <div class="item-main">
        <span class="item-title">سؤال ${i + 1}</span>
        ${it.failed
          ? `<div class="error-text">⚠️ الصورة دي ما اتقرتش. امسحها وجرّب تاني.</div>`
          : `<img class="bulk-thumb" src="${esc(it.dataUrl)}" alt="صورة السؤال ${i + 1}">`}
        ${it.tooBig ? `<div class="error-text">⚠️ الصورة كبيرة أوي حتى بعد التصغير. امسحها واستخدم صورة أصغر.</div>` : ""}
        <div class="bulk-controls">
          <label class="field"><span>🍎 الدرجة</span><input type="number" class="bulk-marks" min="0.25" step="0.25" value="${it.marks}"></label>
          <label class="field"><span>🍎 النوع</span>
            <select class="bulk-type">
              <option value="mcq"${it.type === "mcq" ? " selected" : ""}>اختياري (4 اختيارات)</option>
              <option value="essay"${it.type === "essay" ? " selected" : ""}>مقالي</option>
            </select>
          </label>
        </div>
        <div class="bulk-correct" style="display:${it.type === "mcq" ? "" : "none"}">
          <span class="hint">الإجابة الصحيحة:</span>
          ${letters.map((L, j) => `<label class="bulk-letter"><input type="radio" name="bulkCorrect-${i}" value="${j}"${j === it.correctIndex ? " checked" : ""}> ${L}</label>`).join("")}
        </div>
      </div>
      <div class="item-actions">
        <button class="btn btn-danger btn-small" data-bulk-del="${i}" type="button">حذف</button>
      </div>
    </div>`).join("");
  list.querySelectorAll("[data-bulk-del]").forEach(b =>
    b.addEventListener("click", () => {
      bulkImageItems.splice(parseInt(b.dataset.bulkDel, 10), 1);
      renderBulkImagesList();
    }));
  list.querySelectorAll(".bulk-item").forEach((row, i) => {
    row.querySelector(".bulk-marks").addEventListener("input", e => {
      bulkImageItems[i].marks = parseFloat(e.target.value);
    });
    const sel = row.querySelector(".bulk-type");
    const corr = row.querySelector(".bulk-correct");
    sel.addEventListener("change", () => {
      bulkImageItems[i].type = sel.value;
      corr.style.display = sel.value === "mcq" ? "" : "none";
    });
    row.querySelectorAll(`input[name="bulkCorrect-${i}"]`).forEach(r =>
      r.addEventListener("change", () => { bulkImageItems[i].correctIndex = parseInt(r.value, 10); }));
  });
  const has = bulkImageItems.length > 0;
  $("saveBulkImagesBtn").classList.toggle("hidden", !has);
  const summary = $("bulkImagesSummary");
  if (has) {
    const totalKB = Math.round(bulkImageItems.reduce((s, it) => s + it.dataUrl.length, 0) * 0.75 / 1024);
    summary.textContent = `عدد الأسئلة الجاهزة: ${bulkImageItems.length} — الحجم الكلي للصور تقريبًا: ${totalKB} كيلوبايت. راجع الدرجة والنوع والإجابة الصحيحة لكل سؤال وبعدين احفظ.`;
    show(summary);
  } else hide(summary);
}

async function saveBulkImageQuestions() {
  const err = $("bulkImagesError"); hide(err);
  hide($("bulkImagesSaved"));
  if (!currentExamId) return;
  const examId = currentExamId;
  if (!bulkImageItems.length) { err.textContent = "اختار صور الأسئلة الأول."; show(err); return; }

  const badMarks = bulkImageItems.findIndex(it => !it.marks || it.marks <= 0);
  if (badMarks >= 0) { err.textContent = `حدد درجة صحيحة للسؤال رقم ${badMarks + 1}.`; show(err); return; }
  const badImg = bulkImageItems.findIndex(it => it.failed || !it.dataUrl);
  if (badImg >= 0) { err.textContent = `الصورة رقم ${badImg + 1} ما اتقرتش. امسحها من القائمة وجرّب تاني.`; show(err); return; }
  const bigImg = bulkImageItems.findIndex(it => it.tooBig);
  if (bigImg >= 0) { err.textContent = `الصورة رقم ${bigImg + 1} كبيرة أوي حتى بعد التصغير. امسحها واستخدم صورة أصغر.`; show(err); return; }
  const totalLen = bulkImageItems.reduce((s, it) => s + it.dataUrl.length, 0);
  if (totalLen > BULK_TOTAL_MAX) { err.textContent = "الحجم الكلي للصور كبير أوي. قسّمهم على دفعتين أو استخدم صور أصغر."; show(err); return; }

  const btn = $("saveBulkImagesBtn");
  btn.disabled = true;
  const prog = $("bulkImagesProgress");
  show(prog);
  let saved = 0;
  try {
    const existing = await getQuestions(examId);
    let order = nextQuestionOrder(existing);
    for (const it of bulkImageItems) {
      prog.textContent = `بيتحفظ... ${saved + 1}/${bulkImageItems.length}`;
      const data = { examId, type: it.type, text: "", imageUrl: it.dataUrl, marks: it.marks, createdAt: serverTimestamp(), order: order++ };
      if (it.type === "mcq") {
        // الاختيارات مكتوبة في الصورة نفسها، فالطالب بيختار الحرف
        data.options = ["أ", "ب", "ج", "د"];
        // v41: الإجابة الصحيحة في answerKeys بس — مش في مستند السؤال
      }
      const ref = await addDoc(collection(db, "questions"), data);
      if (it.type === "mcq") await writeAnswerKeyEntry(examId, ref.id, it.correctIndex);
      saved++;
    }
    bulkImageItems = [];
    $("bulkImagesFile").value = "";
    renderBulkImagesList();
    $("bulkImagesSaved").textContent = `اتحفظ ${saved} سؤال ✅`;
    show($("bulkImagesSaved"));
    await renderQuestions();
  } catch (e) {
    // شيل اللي اتحفظ فعلًا عشان ما يتكررش، وسيب الباقي في القائمة
    bulkImageItems.splice(0, saved);
    renderBulkImagesList();
    err.textContent = `اتحفظ ${saved} سؤال وبعدين حصلت مشكلة: ${e?.message || e}. الباقي لسه في القائمة، جرّب تحفظ تاني.`;
    show(err);
    await renderQuestions();
  } finally {
    hide(prog);
    btn.disabled = false;
  }
}

async function publishExam() {
  const err = $("publishError"); hide(err);
  if (!currentExamId) return;
  try {
    const questions = await getQuestions(currentExamId);
    if (questions.length === 0) { err.textContent = "لازم تضيف سؤال واحد على الأقل قبل النشر."; show(err); return; }
    // v48: سؤال اختياري من غير مفتاح إجابة ما يعديش للنشر — كان بيعدي
    // وتصحيح كل الطلبة يفشل بعد التسليم
    const keyMap = await getAnswerKeySafe(currentExamId);
    const missingKeys = missingMcqKeys(questions, keyMap);
    if (missingKeys.length) {
      err.textContent = `فيه ${missingKeys.length} سؤال اختياري من غير إجابة صحيحة متسجلة — عدّل كل سؤال فيهم واختار الإجابة الصحيحة واحفظه، وبعدين انشر.`;
      show(err); return;
    }
    const examSnap = await getDoc(doc(db, "exams", currentExamId));
    const exam = examSnap.data();
    // v48: النشر بيحفظ تعديلات المحرر الأول (العنوان/الصف/المدة/الموعد/
    // فيديو وصور الحل) — قبل كده كان بيحفظ قايمة الطلبة بس والتعديلات
    // اللي ما اتحفظتش بتضيع والامتحان يتنشر بالبيانات القديمة.
    const title = $("editExamTitle").value.trim() || exam.title;
    const publishClassId = $("editExamClass")?.value || exam.classId;
    const durationMin = parseInt($("editExamDuration").value, 10) || exam.durationMin;
    const startVal = $("editExamStartAt").value;
    const startAt = startVal ? new Date(startVal) : null;
    const solutionVideoUrl = $("editExamSolutionVideoUrl").value.trim();
    if (solutionVideoUrl && !/^https?:\/\//i.test(solutionVideoUrl)) {
      err.textContent = "رابط فيديو الحل لازم يبدأ بـ https:// — أو سيبه فاضي."; show(err); return;
    }
    const allowedStudentIds = await computeAllowedStudentIds(publishClassId);
    // v48: إعادة النشر بعد غلق ما بتكررش إشعارات «امتحان جديد»
    const firstPublish = exam.everPublished !== true;
    await updateDoc(doc(db, "exams", currentExamId), {
      title, classId: publishClassId, durationMin, startAt,
      solutionVideoUrl, solutionImages: pendingSolutionImages,
      status: "published", publishedAt: serverTimestamp(), allowedStudentIds,
      everPublished: true
    });

    if (firstPublish) {
      // طابور إشعارات الموبايل: امتحان جديد اتنشر (بيقراه مرسل الإشعارات)
      const restrictedTo = allowedStudentIds.length ? allowedStudentIds : null;
      try {
        const queueDoc = {
          type: "exam_published", examId: currentExamId, classId: publishClassId,
          examTitle: title, sent: false, createdAt: serverTimestamp()
        };
        if (restrictedTo) queueDoc.allowedStudentIds = restrictedTo;
        await addDoc(collection(db, "notifyQueue"), queueDoc);
      } catch { /* تجاهل */ }

      // إشعارات لطلبة الصف وأولياء أمورهم (اللي الامتحان متاح لهم بس لو فيه تقييد)
      // v48: الإشعارات بتروح لصف الامتحان المحفوظ فعلًا (مش الصف القديم)
      const studentsSnap = await getDocs(query(collection(db, "students"), where("classId", "==", publishClassId)));
      for (const d of studentsSnap.docs) {
        if (restrictedTo && !restrictedTo.includes(d.id)) continue;
        const st = { id: d.id, ...d.data() };
        let uid = null;
        try {
          const li = await getDoc(doc(db, "loginIndex", st.code));
          if (li.exists()) uid = li.data().uid || null;
        } catch { /* تجاهل */ }
        await notifyStudentAndParent(st, "exam_published",
          `امتحان جديد: «${title}» — المدة ${durationMin} دقيقة${startAt ? " — يبدأ " + fmtDate(startAt) : ""}.`, uid);
      }
    }
    await renderExams();
    await openExamEditor(currentExamId);
  } catch (e) {
    err.textContent = "حصلت مشكلة أثناء النشر: " + e.message; show(err);
  }
}

// ---------- تصحيح المقالي ----------
let gradingPending = null;              // قائمة التصحيح الحالية في الذاكرة (اعتماد الدرجة بيحدّثها محليًا من غير إعادة تحميل)
let gradingQuestionsByExam = new Map(); // كاش أسئلة كل امتحان (تتجاب مرة واحدة مش لكل محاولة)
let gradingStudentNames = new Map();    // studentId -> الاسم (للعرض المحلي)
let gradingExamTitles = new Map();      // examId -> العنوان (للعرض المحلي)

// v41 (W5): كل محاولة بتظهر لوحدها في الطابور (بتاريخ تسليمها)،
// والمحاولة الأحدث (canonical — اللي فهرس المحاولات بيشاور عليها)
// بتتعلم «الأحدث». مفيش دمج «الأحدث بس» يخفي إجابات محاولات أقدم
// لسه مستنية تصحيح — المنطق النقي في grading-utils.js (buildPendingEssays).
async function getPendingEssays() {
  // v48: المحاولات المستنية تصحيح حالتها submitted بس — الاستعلام
  // بيجيب دول بس بدل كل المحاولات في التاريخ (قراءات أقل بكتير)
  const [snap, indexSnap] = await Promise.all([
    getDocs(query(collection(db, "attempts"), where("status", "in", ["submitted", "graded"]))),
    getDocs(collection(db, "attemptIndex"))
  ]);
  const attempts = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  const canonicalByKey = new Map(indexSnap.docs.map(d => {
    const data = d.data();
    return [`${data.studentId}|${data.examId}`, data.attemptId];
  }));
  gradingQuestionsByExam = new Map();
  for (const a of attempts) {
    if (a.status === "reset") continue;
    if (!gradingQuestionsByExam.has(a.examId)) {
      gradingQuestionsByExam.set(a.examId, await getQuestions(a.examId));
    }
  }
  return buildPendingEssays(attempts, gradingQuestionsByExam, canonicalByKey);
}

function paintGradingBadge(count) {
  const badge = $("gradingBadge");
  badge.textContent = count;
  badge.classList.toggle("hidden", count === 0);
}

async function updateGradingBadge() {
  // v48: الشارة من watchFeed (مستندات المستني بس) بدل قراءة كل
  // المحاولات والفهرس عند كل دخول مدرس
  try {
    const snap = await getDocs(collection(db, "watchFeed"));
    const count = snap.docs.reduce((sum, d) => sum + (d.data().pendingEssays || 0), 0);
    paintGradingBadge(count);
  } catch { /* تجاهل — الشارة مش شرط */ }
}

async function renderGradingQueue() {
  gradingPending = await getPendingEssays();
  const studentsSnap = await getDocs(collection(db, "students"));
  gradingStudentNames = new Map(studentsSnap.docs.map(d => [d.id, d.data().name || "—"]));
  const exams = await getExams();
  gradingExamTitles = new Map(exams.map(e => [e.id, e.title || "—"]));
  paintGradingQueue();
}

// العرض من البيانات المحلية بس (من غير أي تحميل من Firestore) — متجمع حسب الامتحان + السؤال
function paintGradingQueue() {
  const list = $("gradingList");
  const pending = gradingPending || [];
  if (pending.length === 0) { list.innerHTML = `<p class="hint">مفيش إجابات مقالية مستنية تصحيح. 🎉</p>`; return; }

  const groups = new Map(); // examId|questionId -> {examId, question, items}
  for (const p of pending) {
    const key = `${p.attempt.examId}|${p.question.id}`;
    if (!groups.has(key)) groups.set(key, { examId: p.attempt.examId, question: p.question, items: [] });
    groups.get(key).items.push(p);
  }

  list.innerHTML = [...groups.values()].map(g => `
    <div class="list-item">
      <div class="item-main">
        <span class="item-title">${esc(gradingExamTitles.get(g.examId) || "—")}</span>
        <div><strong>السؤال:</strong> ${esc(g.question.text)} (${g.question.marks} درجة)</div>
        ${g.question.imageUrl ? `<img class="question-img" src="${esc(g.question.imageUrl)}" alt="صورة السؤال">` : ""}
        ${g.items.map(p => `
        <div style="border-top:1px solid var(--card-border); margin-top:10px; padding-top:8px">
          <span class="item-title">${esc(gradingStudentNames.get(p.attempt.studentId) || "—")}</span>${p.isCanonical ? ` <span class="status-chip status-published">الأحدث 🍎</span>` : ""}${p.attempt.reentryCount ? ` <span class="status-chip status-auto">استكمال تلقائي ×${p.attempt.reentryCount} 🍎</span>` : ""}
          <div class="hint">سلّم: ${fmtDate(p.attempt.submittedAt)}</div>
          ${pasteFlagText(p.attempt, p.question.id) ? `<div><span class="status-chip status-warn">${esc(pasteFlagText(p.attempt, p.question.id))}</span></div>` : ""}
          ${fastFlagText(p.attempt) ? `<div><span class="status-chip status-warn">${esc(fastFlagText(p.attempt))}</span></div>` : ""}
          <div><strong>إجابة الطالب:</strong> ${esc(p.attempt.answers?.[p.question.id] || "(من غير إجابة نصية)")}</div>
          ${p.attempt.answerImages?.[p.question.id] ? `<img class="question-img" src="${esc(p.attempt.answerImages[p.question.id])}" alt="صورة حل الطالب">` : ""}
          <textarea id="comment-${p.attempt.id}-${p.question.id}" rows="2" placeholder="تعليق للطالب 🍎 (اختياري)" style="margin-top:8px">${esc(p.attempt.essayComments?.[p.question.id] || "")}</textarea>
          <div class="row" style="margin-top:8px">
            <input type="number" min="0" max="${p.question.marks}" step="0.25" id="grade-${p.attempt.id}-${p.question.id}" placeholder="الدرجة من ${p.question.marks}" style="max-width:160px">
            <button class="btn btn-green btn-small" data-grade-attempt="${p.attempt.id}" data-grade-question="${p.question.id}" type="button">اعتماد الدرجة</button>
          </div>
        </div>`).join("")}
      </div>
    </div>`).join("");

  list.querySelectorAll("[data-grade-attempt]").forEach(btn =>
    btn.addEventListener("click", async () => {
      const attemptId = btn.dataset.gradeAttempt;
      const questionId = btn.dataset.gradeQuestion;
      const idx = gradingPending.findIndex(p => p.attempt.id === attemptId && p.question.id === questionId);
      if (idx < 0) return;
      const p = gradingPending[idx];
      const val = parseFloat($(`grade-${attemptId}-${questionId}`).value);
      if (isNaN(val) || val < 0 || val > p.question.marks) {
        alert("اكتب درجة صحيحة بين 0 و " + p.question.marks); return;
      }
      btn.disabled = true;
      try {
        const comment = $(`comment-${attemptId}-${questionId}`)?.value ?? "";
        await gradeEssay(p.attempt, p.question, val, gradingQuestionsByExam.get(p.attempt.examId), comment);
        p.attempt.essayGrades = { ...(p.attempt.essayGrades || {}), [questionId]: val };
        p.attempt.essayComments = { ...(p.attempt.essayComments || {}) };
        if (comment.trim()) p.attempt.essayComments[questionId] = comment.trim();
        else delete p.attempt.essayComments[questionId];
        gradingPending.splice(idx, 1);
        paintGradingQueue();
        paintGradingBadge(gradingPending.length);
      } catch (e) {
        btn.disabled = false;
        alert("حصلت مشكلة أثناء اعتماد الدرجة: " + e.message);
      }
    }));
}

async function gradeEssay(attempt, question, val, questionsOpt, comment) {
  const essayGrades = { ...(attempt.essayGrades || {}), [question.id]: val };
  const essayComments = { ...(attempt.essayComments || {}) };
  if (typeof comment === "string") {
    if (comment.trim()) essayComments[question.id] = comment.trim();
    else delete essayComments[question.id];
  }
  const questions = questionsOpt || await getQuestions(attempt.examId);
  const essays = questions.filter(q => q.type === "essay");
  const allGraded = essays.every(q => essayGrades[q.id] !== undefined);
  const essayScore = essays.reduce((sum, q) => sum + (essayGrades[q.id] || 0), 0);
  // v41: لو درجة الاختياري لسه null (فشل قراءة المفتاح أثناء التسليم)،
  // نحسبها الأول من مفاتيح الإجابات عشان المجموع ما يطلعش ناقص.
  // لو القراءة فشلت برضه: ما نعتمدش درجة ناقصة — نرمي خطأ والمتصل يعرضه.
  let mcqScore = attempt.mcqScore;
  let mcqCorrect = attempt.mcqCorrect;
  // v61: إعادة الحساب لو الخريطة ناقصة كمان، مش الدرجة null بس
  const needsMcqRecalc = attemptMcqNeedsRecalc(questions, attempt);
  if (needsMcqRecalc) {
    try {
      const keyMap = await getAnswerKey(attempt.examId);
      assertKeyComplete(questions, keyMap);
      const graded = computeMcq(questions, attempt.answers || {}, keyMap);
      mcqScore = graded.mcqScore;
      mcqCorrect = graded.mcqCorrect;
    } catch (e) {
      // لو المشكلة إن المفاتيح لسه ما اتزامنتش، الرسالة نفسها بتقول للمستر يعمل إيه
      if (e?.message?.includes("ما اتزامنتش")) throw e;
      throw new Error("مش قادر أقرأ مفاتيح الإجابات — جرّب «إعادة حساب الدرجة» من تبويب النتائج الأول");
    }
  }
  const finalScore = (mcqScore || 0) + essayScore;
  const totalMarks = questions.reduce((sum, q) => sum + q.marks, 0);

  // v48: الكتابة بمسارات حقول للسؤال ده بس — كتابة خريطة essayGrades
  // كلها من نسخة محلية قديمة كانت بتمسح تصحيح سؤال تاني اتعمل من
  // تبويب/جهاز تاني في نفس الوقت
  const update = {
    [`essayGrades.${question.id}`]: val,
    finalScore,
    ...(needsMcqRecalc ? { mcqScore, mcqCorrect } : {}),
    status: allGraded ? "graded" : "submitted"
  };
  if (typeof comment === "string") {
    update[`essayComments.${question.id}`] = comment.trim() ? comment.trim() : deleteField();
  }
  await updateDoc(doc(db, "attempts", attempt.id), update);

  // تحديث/مسح تنبيه التصحيح (watchFeed)
  try {
    const pendingLeft = essays.filter(q => essayGrades[q.id] === undefined).length;
    if (pendingLeft === 0) await deleteDoc(doc(db, "watchFeed", attempt.id));
    else await setDoc(doc(db, "watchFeed", attempt.id), { pendingEssays: pendingLeft }, { merge: true });
  } catch { /* تجاهل */ }

  // v48: إشعار الدرجة بيتبعت مرة واحدة عند الانتقال لـ graded —
  // إعادة اعتماد نفس الدرجة ما بتكررش «درجتك ظهرت»
  if (allGraded && attempt.status !== "graded") {
    const studentSnap = await getDoc(doc(db, "students", attempt.studentId));
    const examSnap = await getDoc(doc(db, "exams", attempt.examId));
    if (studentSnap.exists() && examSnap.exists()) {
      const s = { id: studentSnap.id, ...studentSnap.data() };
      await notifyStudentAndParent(s, "grade_approved",
        `درجة «${s.name}» في امتحان «${examSnap.data().title}»: ${finalScore} من ${totalMarks}.`,
        attempt.uid || null);
      // طابور إشعارات الموبايل: الدرجة ظهرت (بيقراه مرسل الإشعارات)
      try {
        await addDoc(collection(db, "notifyQueue"), {
          type: "grade", studentId: attempt.studentId, examId: attempt.examId,
          examTitle: examSnap.data().title, finalScore, totalMarks,
          sent: false, createdAt: serverTimestamp()
        });
      } catch { /* تجاهل */ }
    }
  }
}

async function resetAttempt(attemptId) {
  // v48: تأكيد واضح بالاسم والامتحان والدرجة قبل أي مسح — التأكيد
  // العام القديم مسح درجة نهائية 17/17 لطالبة من غير ما المدرس ياخد
  // باله. والإجابات والدرجات ما بتتمسحش من المستند (الحالة reset بس)
  // عشان يبقى فيه أثر قابل للمراجعة، وتصحيح المقالي المستني بيتلغي
  // زي ما المستر طلب (الطابور بيستثني reset + watchFeed بيتمسح).
  let att = null;
  try {
    const snap = await getDoc(doc(db, "attempts", attemptId));
    if (snap.exists()) att = { id: snap.id, ...snap.data() };
  } catch (e) { alert("حصلت مشكلة في قراءة المحاولة: " + e.message); return; }
  if (!att) { alert("المحاولة دي مش موجودة."); return; }

  let studentName = att.studentName || "الطالب";
  let examTitle = "الامتحان";
  let totalMarks = null;
  let allAttempts = [att];
  try {
    const [studentSnap, examSnap, questions, allSnap] = await Promise.all([
      getDoc(doc(db, "students", att.studentId)),
      getDoc(doc(db, "exams", att.examId)),
      getQuestions(att.examId),
      getDocs(query(collection(db, "attempts"),
        where("studentId", "==", att.studentId), where("examId", "==", att.examId)))
    ]);
    if (studentSnap.exists()) studentName = studentSnap.data().name || studentName;
    if (examSnap.exists()) examTitle = examSnap.data().title || examTitle;
    totalMarks = questions.reduce((sum, q) => sum + q.marks, 0) || null;
    allAttempts = allSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (e) { alert("حصلت مشكلة قبل إعادة المحاولة: " + e.message); return; }

  const toReset = allAttempts.filter(a => a.status !== "reset");
  if (!confirm(resetConfirmText({
    studentName, examTitle, status: att.status,
    finalScore: att.finalScore, totalMarks, attemptsCount: toReset.length
  }))) return;

  try {
    // إعادة المحاولة بتلغي كل محاولات الطالب في الامتحان ده (مش المحاولة
    // اللي اتداس عليها بس) عشان تصحيح المقالي المستني يتلغي خالص حتى
    // لو في محاولة قديمة تانية — طلب المستر الأصلي.
    for (const a of toReset) {
      await updateDoc(doc(db, "attempts", a.id), {
        status: "reset", resetAt: serverTimestamp()
      });
      try { await deleteDoc(doc(db, "watchFeed", a.id)); } catch { /* تجاهل */ }
    }
    // مفيش أي محاولة باقية — نمسح فهرس المحاولات عشان الطالب يقدر يدخل من جديد
    await deleteDoc(doc(db, "attemptIndex", attemptIndexId(att.studentId, att.examId)));
    // امسح جلسة الامتحان كمان عشان «إعادة المحاولة» تبدأ جلسة جديدة بوقت كامل
    try { await deleteDoc(doc(db, "examSessions", examSessionId(att.studentId, att.examId))); } catch { /* تجاهل */ }
  } catch (e) {
    // v48: الأخطاء بتظهر بدل ما تتبلع — المدرس لازم يعرف إن الإعادة ما تمتش
    alert("حصلت مشكلة أثناء إعادة المحاولة: " + e.message);
    return;
  }
  await renderResults();
  updateGradingBadge();
}

// v41 — إعادة حساب درجة الاختياري لمحاولة (المدرس بس):
// من answerKeys — للمحاولات اللي درجة الاختياري فيها null
// (فشل قراءة المفتاح أثناء التسليم) أو اللي ناقصها خريطة mcqCorrect
// (محاولات قديمة من قبل v41). بيعيد حساب المجموع من درجة المقالي المعتمدة.
async function recalcMcqScore(attempt, questions) {
  const keyMap = await getAnswerKey(attempt.examId);
  assertKeyComplete(questions, keyMap);
  const { mcqScore, mcqCorrect } = computeMcq(questions, attempt.answers || {}, keyMap);
  const essays = questions.filter(q => q.type === "essay");
  const essayScore = essays.reduce((s, q) => s + (attempt.essayGrades?.[q.id] || 0), 0);
  const allGraded = essays.every(q => attempt.essayGrades?.[q.id] !== undefined);
  await updateDoc(doc(db, "attempts", attempt.id), {
    mcqScore, mcqCorrect, finalScore: mcqScore + essayScore,
    status: allGraded ? "graded" : "submitted",
    gradedAt: serverTimestamp()
  });
}

// ---------- النتائج ----------
async function renderResults() {
  const examId = $("resultsExam").value;
  const list = $("resultsList");
  // v44: تغيير الامتحان بيخفي قايمة «اللي ممتحنتش» القديمة
  const ntPanel = $("notTakenPanel");
  if (ntPanel) { ntPanel.innerHTML = ""; hide(ntPanel); }
  if (!examId) { list.innerHTML = ""; return; }
  const [attemptsSnap, studentsSnap, questions] = await Promise.all([
    getDocs(query(collection(db, "attempts"), where("examId", "==", examId))),
    getDocs(collection(db, "students")),
    getQuestions(examId)
  ]);
  const totalMarks = questions.reduce((s, q) => s + q.marks, 0);
  const studentName = (id) => studentsSnap.docs.find(d => d.id === id)?.data().name || "—";
  const studentCode = (id) => studentsSnap.docs.find(d => d.id === id)?.data().code || "";
  const attempts = attemptsSnap.docs.map(d => ({ id: d.id, ...d.data() }))
    .filter(a => a.status !== "reset")
    .sort((a, b) => (b.finalScore ?? -1) - (a.finalScore ?? -1));

  // نسبة الطالب جنب المجموع في قايمة النتائج (v50)
  const pctLabel = (score, total) => (score == null || !total) ? "" : ` (<bdi dir="ltr">${Math.round((score / total) * 100)}%</bdi>)`;
  list.innerHTML = attempts.map(a => `
    <div class="list-item">
      <div class="item-main">
        <span class="item-title">${esc(studentName(a.studentId))}</span>
        <span class="status-chip ${a.status === "graded" ? "status-done" : a.status === "superseded" ? "status-auto" : "status-pending"}">${a.status === "graded" ? "درجة نهائية" : a.status === "superseded" ? "مستبدَلة — أُعيد فتحها تلقائيًا" : "مستني تصحيح المقالي"}</span>
        ${a.reentryCount ? `<span class="status-chip status-auto">استكمال تلقائي ×${a.reentryCount} 🍎</span>` : ""}
        ${pasteFlagText(a) ? `<span class="status-chip status-warn">${esc(pasteFlagText(a))}</span>` : ""}
        ${fastFlagText(a) ? `<span class="status-chip status-warn">${esc(fastFlagText(a))}</span>` : ""}
        <div class="item-sub">الاختياري: ${a.mcqScore ?? "—"} — المجموع: ${a.finalScore ?? a.mcqScore ?? "—"} من ${totalMarks}${pctLabel(a.finalScore ?? a.mcqScore, totalMarks)} — سلّم: ${fmtDate(a.submittedAt)} — من ${fmtTime(a.startedAt)} إلى ${fmtTime(a.submittedAt)} — مدة الامتحان: ${fmtDuration(a.durationSec)} — التليفون: ${esc(a.deviceName || "—")} — مرات الخروج: ${formatViolations(a.violations)}${a.violations ? ` (مجموع وقت الخروج: ${fmtDuration(Math.round((a.hiddenTotalMs || 0) / 1000))})` : ""}</div>
      </div>
      <div class="item-actions">
        <button class="btn btn-ghost btn-small" data-answers="${a.id}" type="button">عرض الإجابات 🍎</button>
        <button class="btn btn-primary btn-small" data-regrade="${a.id}" type="button">تعديل التصحيح</button>
        ${attemptMcqNeedsRecalc(questions, a) ? `<button class="btn btn-small" data-recalc="${a.id}" type="button">إعادة حساب الدرجة 🍎</button>` : ""}
        <button class="btn btn-small" data-reset="${a.id}" type="button">إعادة المحاولة 🍎</button>
      </div>
      <div id="answers-${a.id}"></div>
      <div id="regrade-${a.id}"></div>
    </div>`).join("");
  list.querySelectorAll("[data-reset]").forEach(b =>
    b.addEventListener("click", () => resetAttempt(b.dataset.reset)));
  list.querySelectorAll("[data-recalc]").forEach(b =>
    b.addEventListener("click", async () => {
      const a = attempts.find(x => x.id === b.dataset.recalc);
      if (!a) return;
      b.disabled = true;
      try {
        await recalcMcqScore(a, questions);
        await renderResults();
      } catch (e) {
        b.disabled = false;
        alert("حصلت مشكلة أثناء إعادة الحساب: " + e.message);
      }
    }));
  list.querySelectorAll("[data-regrade]").forEach(b =>
    b.addEventListener("click", () => {
      const a = attempts.find(x => x.id === b.dataset.regrade);
      if (a) openRegrade(a, questions);
    }));
  list.querySelectorAll("[data-answers]").forEach(b =>
    b.addEventListener("click", () => {
      const a = attempts.find(x => x.id === b.dataset.answers);
      if (a) toggleAttemptAnswers(a, questions, studentName, studentCode, totalMarks);
    }));
}

// ---------- v68: تصدير (منقول من الحي v66) نتائج الامتحان CSV ----------
// ملف يفتح في Excel أو Google Sheets بنفس بيانات شاشة النتائج.
// BOM في أول الملف عشان Excel يقرأ العربي صح.
function csvCell(v) {
  let s = String(v ?? "");
  // v68: تحييد صيغ Excel — قيمة نصية تبدأ بـ = + - @ لا تُنفَّذ كصيغة
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function csvDate(ts) {
  const d = ts?.toDate ? ts.toDate() : (ts ? new Date(ts) : null);
  if (!d || isNaN(d.getTime())) return "";
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
// دالة نقية: بتبني نص الـCSV من صفوف النتائج — عشان تتختبر لوحدها
export function buildResultsCsv(rows, totalMarks) {
  const header = ["اسم الطالب", "الكود", "الحالة", "درجة الاختياري", "الدرجة النهائية",
    "من", "النسبة %", "وقت التسليم", "مدة الحل (ثانية)", "مرات الخروج",
    "وقت الخروج (ثانية)", "استكمال تلقائي", "الجهاز", "تنبيه لزق نص (مشتبه)", "تنبيه إنهاء سريع (مشتبه)"];
  const statusText = (st) => st === "graded" ? "درجة نهائية"
    : st === "superseded" ? "مستبدَلة" : "مستني تصحيح المقالي";
  const lines = (rows || []).map(r => {
    const score = r.finalScore ?? r.mcqScore ?? null;
    const pct = (score != null && totalMarks) ? Math.round((score / totalMarks) * 100) : "";
    return [
      r.name || "", r.code || "", statusText(r.status),
      r.mcqScore ?? "", score ?? "", totalMarks ?? "",
      pct, csvDate(r.submittedAt), r.durationSec ?? "",
      r.violations ?? 0, Math.round((r.hiddenTotalMs || 0) / 1000),
      r.reentryCount ?? 0, r.deviceName || "",
      pasteFlagText(r), fastFlagText(r)
    ].map(csvCell).join(",");
  });
  return "\ufeff" + [header.map(csvCell).join(","), ...lines].join("\r\n");
}

async function exportResultsCsv() {
  const examId = $("resultsExam").value;
  if (!examId) { alert("اختار الامتحان الأول."); return; }
  const btn = $("exportResultsCsvBtn");
  if (btn) btn.disabled = true;
  try {
    const [attemptsSnap, questions, examSnap] = await Promise.all([
      getDocs(query(collection(db, "attempts"), where("examId", "==", examId))),
      getQuestions(examId),
      getDoc(doc(db, "exams", examId))
    ]);
    const totalMarks = questions.reduce((s, q) => s + q.marks, 0);
    // v68: نقرأ طلبة المحاولات فقط لا مجموعة students كلها (توفير حصة)
    const studentIds = [...new Set(attemptsSnap.docs.map(d => d.data().studentId).filter(Boolean))];
    const studentSnaps = await Promise.all(studentIds.map(id => getDoc(doc(db, "students", id))));
    const byId = new Map(studentSnaps.filter(s => s.exists()).map(s => [s.id, s.data()]));
    const rows = attemptsSnap.docs.map(d => ({ id: d.id, ...d.data() }))
      .filter(a => a.status !== "reset")
      .sort((a, b) => (b.finalScore ?? b.mcqScore ?? -1) - (a.finalScore ?? a.mcqScore ?? -1))
      .map(a => ({
        ...a,
        name: byId.get(a.studentId)?.name || a.studentName || "—",
        code: byId.get(a.studentId)?.code || ""
      }));
    if (!rows.length) { alert("مفيش نتائج في الامتحان ده لسه."); return; }
    const title = (examSnap.exists() ? examSnap.data().title : "امتحان") || "امتحان";
    const safeTitle = String(title).replace(/[\\/:*?"<>|]+/g, "-").slice(0, 60);
    const blob = new Blob([buildResultsCsv(rows, totalMarks)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `نتائج-${safeTitle}-${csvDate(new Date()).slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (e) {
    alert("حصلت مشكلة أثناء تحميل النتائج: " + e.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------- v44: الطلبة اللي ممتحنتش ----------
async function showNotTaken() {
  const examId = $("resultsExam").value;
  const panel = $("notTakenPanel");
  if (!examId || !panel) return;
  show(panel);
  panel.innerHTML = `<p class="hint">جاري التحميل…</p>`;
  try {
    const examSnap = await getDoc(doc(db, "exams", examId));
    if (!examSnap.exists()) { panel.innerHTML = `<p class="hint">الامتحان ده مش موجود.</p>`; return; }
    const exam = { id: examSnap.id, ...examSnap.data() };
    const [studentsSnap, attemptsSnap, classes, sessionsSnap] = await Promise.all([
      getDocs(collection(db, "students")),
      getDocs(query(collection(db, "attempts"), where("examId", "==", examId))),
      getClasses(),
      // v48: جلسات نشطة = بدأوا ولسه ما سلّموش (بيتميزوا في القايمة)
      getDocs(query(collection(db, "examSessions"), where("examId", "==", examId))).catch(() => ({ docs: [] }))
    ]);
    const students = studentsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    const attempts = attemptsSnap.docs.map(d => d.data());
    const startedIds = new Set(sessionsSnap.docs
      .filter(d => d.data().status === "active")
      .map(d => d.data().studentId));
    const { missing, started, takenCount, totalCount } = computeNotTaken(exam, students, attempts, startedIds);
    const startedIdSet = new Set(started.map(s2 => s2.id));
    if (!missing.length) {
      panel.innerHTML = `<div class="card"><p class="success-text">كل الطلبة امتحنوا ✅ (${takenCount} من ${totalCount})</p></div>`;
      return;
    }
    const groups = groupStudentsByClass(missing, classes);
    const copyText = buildNotTakenCopyText(groups);
    panel.innerHTML = `
      <div class="card">
        <p><strong>ممتحنش: ${missing.length} من ${totalCount}</strong> — امتحن: ${takenCount}${started.length ? ` — بدأوا ولسه ما سلّموش: ${started.length}` : ""}</p>
        <button class="btn btn-primary btn-small" id="copyNotTakenBtn" type="button">نسخ القائمة 📋</button>
        <span id="copyNotTakenMsg" class="success-text hidden">اتنسخت ✅</span>
        ${groups.map(g => `
          <h4 class="class-group-title">🍎 ${esc(g.className)} (${g.students.length})</h4>
          ${g.students.map(s => `
            <div class="list-item"><div class="item-main">
              <span class="item-title">${esc(s.name)}</span>${startedIdSet.has(s.id) ? ` <span class="status-chip status-pending">بدأ ولسه ما سلّمش</span>` : ""}
              <div class="item-sub">الكود: <span data-nt-code-mask="${s.id}">••••</span> — الصف: ${esc(g.className)}</div>
            </div><div class="item-actions"><button class="btn btn-small" data-nt-show-code="${s.id}" type="button">إظهار الكود</button></div></div>`).join("")}`).join("")}
      </div>`;
    // v66: أكواد «اللي ممتحنتش» مخفية افتراضيًا — إظهار صريح لكل طالب
    panel.querySelectorAll("[data-nt-show-code]").forEach(btn =>
      btn.addEventListener("click", () => {
        const st = missing.find(x => x.id === btn.dataset.ntShowCode);
        const mask = panel.querySelector(`[data-nt-code-mask="${btn.dataset.ntShowCode}"]`);
        if (!st || !mask) return;
        const showing = mask.textContent !== "••••";
        mask.textContent = showing ? "••••" : (st.code || "—");
        btn.textContent = showing ? "إظهار الكود" : "إخفاء الكود";
      }));
    $("copyNotTakenBtn").addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(copyText); }
      catch { const ta = document.createElement("textarea"); ta.value = copyText; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
      show($("copyNotTakenMsg"));
    });
  } catch (e) {
    panel.innerHTML = `<p class="error-text">حصلت مشكلة: ${esc(e.message)}</p>`;
  }
}

// ---------- v44: التقرير الأسبوعي + الرسم البياني ----------
let weeklyWeeksAgo = 0;
async function renderWeeklyReport() {
  const list = $("weeklyReportList");
  const chartWrap = $("weeklyChartWrap");
  const label = $("weeklyRangeLabel");
  if (!list) return;
  list.innerHTML = `<p class="hint">جاري التحميل…</p>`;
  chartWrap.innerHTML = "";
  hide($("copyWeeklyMsg"));
  try {
    const [studentsSnap, attemptsSnap, exams, classes] = await Promise.all([
      getDocs(collection(db, "students")),
      getDocs(collection(db, "attempts")),
      getExams(),
      getClasses()
    ]);
    const students = studentsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    const attempts = attemptsSnap.docs.map(d => d.data());
    const { startMs, endMs } = weekRange(Date.now(), weeklyWeeksAgo);
    const tsMs = (ts) => (ts && typeof ts.seconds === "number" ? ts.seconds * 1000 : null);
    const examIdsInWeek = [...new Set(attempts.filter(a =>
      (a.status === "submitted" || a.status === "graded") &&
      tsMs(a.submittedAt) != null && tsMs(a.submittedAt) >= startMs && tsMs(a.submittedAt) <= endMs
    ).map(a => a.examId))];
    const examTotals = new Map();
    await Promise.all(examIdsInWeek.map(async (eid) => {
      const ex = exams.find(x => x.id === eid);
      if (!ex) return; // v48: امتحان محذوف — برّه النسبة خالص
      const qs = await getQuestions(eid);
      examTotals.set(eid, { title: ex.title || "امتحان", total: qs.reduce((s, q) => s + q.marks, 0) });
    }));
    const { groups, range } = computeWeeklyReport(students, attempts, examTotals, classes, Date.now(), weeklyWeeksAgo);
    label.textContent = `الفترة: ${range.label}`;
    // الرسم البياني: عمود لكل طالب (النسبة الكلية) — مجمّع حسب الصف،
    // واللي ماعندوش درجة نهائية بيظهر 0% / «لا توجد درجات» مش بيختفي.
    chartWrap.innerHTML = groups.map(g => `
      <h4 class="class-group-title">🍎 ${esc(g.className)}</h4>
      <div class="chart-wrap">${buildBarChartSVG(g.rows.map(r => ({ label: r.student.name, pct: r.totalPct })))}</div>
    `).join("") || `<p class="hint">مفيش طلبة.</p>`;
    list.innerHTML = groups.map(g => `
      <h4 class="class-group-title">🍎 ${esc(g.className)}</h4>
      ${g.rows.map(r => `
        <div class="list-item">
          <div class="item-main">
            <span class="item-title">${esc(r.student.name)}</span>
            <div class="item-sub">امتحانات: ${r.takenCount} — النسبة الكلية: ${r.totalPct == null ? "—" : `<bdi dir="ltr">${r.totalPct}%</bdi>`}${r.pendingCount ? ` — ⏳ مستني التصحيح: ${r.pendingCount}` : ""}${r.takenCount === 0 ? " — ممتحنش الأسبوع ده" : ""}</div>
            ${r.exams.map(e => `<div class="item-sub">• ${esc(e.title)}: ${e.deleted ? "مش محسوب في النسبة" : e.graded ? `<bdi dir="ltr">${e.score}/${e.total} (${e.pct ?? "—"}%)</bdi>` : "مستني التصحيح"}</div>`).join("")}
          </div>
          <div class="item-actions"><button class="btn btn-ghost btn-small" data-trend="${r.student.id}" type="button">📊 اتجاه المستوى</button></div>
          <div id="trend-${r.student.id}"></div>
        </div>`).join("")}`).join("");
    list.querySelectorAll("[data-trend]").forEach(b => b.addEventListener("click", () => {
      const row = groups.flatMap(g => g.rows).find(r => r.student.id === b.dataset.trend);
      const box = $("trend-" + b.dataset.trend);
      if (!box || !row) return;
      if (box.innerHTML) { box.innerHTML = ""; return; }
      if (!row.exams.length) { box.innerHTML = `<p class="hint">ممتحنش الأسبوع ده — مفيش درجات.</p>`; return; }
      // v46: سهم اتجاه المستوى بدل الأعمدة (طلب المستر: سهم مش أعمدة)
      const arrow = buildArrowChartSVG(row.exams.map(e => ({ label: e.title, pct: e.pct })));
      const caption = trendCaption(row.exams);
      box.innerHTML = arrow
        ? `<div class="trend-box chart-wrap">${arrow}${caption ? `<p class="hint trend-caption">${esc(caption)}</p>` : ""}</div>`
        : `<p class="hint">⏳ مستني التصحيح — مفيش درجات نهائية لسه.</p>`;
    }));
    const copyText = buildWeeklyCopyText(groups, range.label);
    $("copyWeeklyBtn").onclick = async () => {
      try { await navigator.clipboard.writeText(copyText); }
      catch { const ta = document.createElement("textarea"); ta.value = copyText; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
      show($("copyWeeklyMsg"));
    };
    $("weekCurrentBtn").classList.toggle("btn-primary", weeklyWeeksAgo === 0);
    $("weekCurrentBtn").classList.toggle("btn-ghost", weeklyWeeksAgo !== 0);
    $("weekPrevBtn").classList.toggle("btn-primary", weeklyWeeksAgo === 1);
    $("weekPrevBtn").classList.toggle("btn-ghost", weeklyWeeksAgo !== 1);
  } catch (e) {
    list.innerHTML = `<p class="error-text">حصلت مشكلة: ${esc(e.message)}</p>`;
  }
}

// عرض إجابات طالب واحد سؤال سؤال (قراءة بس — من غير أي تعديل أو حفظ)
// v41: الإجابة الصحيحة بتتقرأ من answerKeys (المدرس بس) — مش من مستند السؤال
async function toggleAttemptAnswers(attempt, questions, studentName, studentCode, totalMarks) {
  const box = $("answers-" + attempt.id);
  if (!box) return;
  if (box.innerHTML) { box.innerHTML = ""; return; } // دوسة تانية بتقفل العرض
  const letters = ["أ", "ب", "ج", "د"];
  const code = studentCode(attempt.studentId);
  const header = `<div class="q-student">👤 ${esc(studentName(attempt.studentId))}${code ? " — كود: " + esc(code) : ""} — المجموع: ${attempt.finalScore ?? attempt.mcqScore ?? 0} من ${totalMarks}</div>`
    + (fastFlagText(attempt) ? `<div><span class="status-chip status-warn">${esc(fastFlagText(attempt))}</span></div>` : "")
    + (pasteFlagText(attempt) ? `<div><span class="status-chip status-warn">${esc(pasteFlagText(attempt))}</span></div>` : "");
  const keyMap = await getAnswerKeySafe(attempt.examId);
  const items = questions.map((q, i) => {
    const ans = attempt.answers?.[q.id];
    if (q.type === "mcq") {
      // fallback لـ correctIndex للأسئلة اللي لسه ما اتزامنتش (عرض مدرس بس)
      const correct = keyMap[q.id] ?? q.correctIndex;
      const ok = correct !== undefined && correct !== null && ans === correct;
      return `
      <div class="review-item">
        <div><strong>س${i + 1}:</strong> ${esc(q.text)} (${q.marks} درجة)</div>
        ${q.imageUrl ? `<img class="question-img" src="${esc(q.imageUrl)}" alt="صورة السؤال">` : ""}
        <div>إجابة الطالب: ${ans === undefined ? "(من غير إجابة)" : letters[ans] + ") " + esc(q.options[ans])}</div>
        <div>الإجابة الصحيحة: ${correct === undefined || correct === null ? "(مش متسجلة — دوس «مزامنة مفاتيح الإجابات»)" : letters[correct] + ") " + esc(q.options[correct])}</div>
        <div class="${ok ? "mark-ok" : "mark-bad"}">${ok ? "✅ صح" : "❌ غلط"} — ${ok ? q.marks : 0} من ${q.marks}</div>
      </div>`;
    }
    const grade = attempt.essayGrades?.[q.id];
    const hasText = typeof ans === "string" && ans.trim() !== "";
    const ansImg = attempt.answerImages?.[q.id];
    return `
    <div class="review-item">
      <div><strong>س${i + 1} (مقالي):</strong> ${esc(q.text)} (${q.marks} درجة)</div>
      ${q.imageUrl ? `<img class="question-img" src="${esc(q.imageUrl)}" alt="صورة السؤال">` : ""}
      ${pasteFlagText(attempt, q.id) ? `<div><span class="status-chip status-warn">${esc(pasteFlagText(attempt, q.id))}</span></div>` : ""}
      <div>إجابة الطالب: ${hasText ? esc(ans) : (ansImg ? "(صورة)" : "سابها فاضية")}</div>
      ${ansImg ? `<img class="question-img" src="${esc(ansImg)}" alt="صورة حل الطالب">` : ""}
      <div class="${grade === undefined ? "mark-pending" : "mark-ok"}">${grade === undefined ? "⏳ لسه ما اتصححش" : `الدرجة: ${grade} من ${q.marks}`}</div>
      ${attempt.essayComments?.[q.id] ? `<div class="teacher-comment">تعليق المستر 🍎: ${esc(attempt.essayComments[q.id])}</div>` : ""}
    </div>`;
  }).join("");
  box.innerHTML = `<div class="regrade-panel">${header}<div class="review-list">${items}</div></div>`;
}

function openRegrade(attempt, questions) {
  const box = $("regrade-" + attempt.id);
  const essays = questions.filter(q => q.type === "essay");
  if (!essays.length) { box.innerHTML = `<p class="hint">الامتحان ده مفيهوش أسئلة مقالية.</p>`; return; }
  box.innerHTML = `<div class="regrade-panel">
    ${essays.map(q => `
      <label class="field"><span>درجة: ${esc(q.text || "سؤال مقالي")} (من ${q.marks})</span>
      <input type="number" min="0" max="${q.marks}" step="0.25" id="rg-${attempt.id}-${q.id}" value="${attempt.essayGrades?.[q.id] ?? ""}"></label>
      <label class="field"><span>تعليق للطالب 🍎 (اختياري)</span>
      <textarea id="rgc-${attempt.id}-${q.id}" rows="2">${esc(attempt.essayComments?.[q.id] || "")}</textarea></label>`).join("")}
    <button class="btn btn-primary btn-small" id="rg-save-${attempt.id}" type="button">حفظ التصحيح</button>
    <p class="error-text hidden" id="rg-err-${attempt.id}"></p>
  </div>`;
  $("rg-save-" + attempt.id).addEventListener("click", async () => {
    const essayGrades = { ...(attempt.essayGrades || {}) };
    const essayComments = { ...(attempt.essayComments || {}) };
    for (const q of essays) {
      const v = parseFloat($("rg-" + attempt.id + "-" + q.id).value);
      if (isNaN(v) || v < 0 || v > q.marks) {
        const e = $("rg-err-" + attempt.id);
        e.textContent = "اكتب درجة صحيحة لكل سؤال مقالي (من 0 لدرجة السؤال)."; show(e); return;
      }
      essayGrades[q.id] = v;
      const c = ($("rgc-" + attempt.id + "-" + q.id)?.value || "").trim();
      if (c) essayComments[q.id] = c; else delete essayComments[q.id];
    }
    const essayScore = essays.reduce((sum, q) => sum + (essayGrades[q.id] || 0), 0);
    const errEl = $("rg-err-" + attempt.id);
    try {
      // v48: لو درجة الاختياري لسه null (فشل تصحيح أثناء التسليم) نحسبها
      // من المفاتيح الأول — المجموع كان بيطلع ناقص ونهائي بصمت
      let mcqScore = attempt.mcqScore;
      let mcqCorrect = attempt.mcqCorrect;
      const needsMcqRecalc = attemptMcqNeedsRecalc(questions, attempt);
      if (needsMcqRecalc) {
        const keyMap = await getAnswerKey(attempt.examId);
        assertKeyComplete(questions, keyMap);
        const graded = computeMcq(questions, attempt.answers || {}, keyMap);
        mcqScore = graded.mcqScore;
        mcqCorrect = graded.mcqCorrect;
      }
      const finalScore = mcqScore + essayScore;
      await updateDoc(doc(db, "attempts", attempt.id), {
        essayGrades, essayComments, finalScore,
        ...(needsMcqRecalc ? { mcqScore, mcqCorrect } : {}),
        status: "graded"
      });
      try { await deleteDoc(doc(db, "watchFeed", attempt.id)); } catch { /* تجاهل */ }
      // v48: الطالب بيوصله إشعار بتعديل التصحيح (كان صامت تمامًا)
      try {
        const [studentSnap, examSnap] = await Promise.all([
          getDoc(doc(db, "students", attempt.studentId)),
          getDoc(doc(db, "exams", attempt.examId))
        ]);
        if (studentSnap.exists() && examSnap.exists()) {
          const st = { id: studentSnap.id, ...studentSnap.data() };
          const totalMarks = questions.reduce((sum, q) => sum + q.marks, 0);
          await notifyStudentAndParent(st, "grade_approved",
            `درجة «${st.name}» في امتحان «${examSnap.data().title}»: ${finalScore} من ${totalMarks}.`,
            attempt.uid || null);
          await addDoc(collection(db, "notifyQueue"), {
            type: "grade", studentId: attempt.studentId, examId: attempt.examId,
            examTitle: examSnap.data().title, finalScore, totalMarks,
            sent: false, createdAt: serverTimestamp()
          });
        }
      } catch { /* التصحيح اتحفظ — الإشعار مش شرط */ }
      await renderResults();
    } catch (e) {
      if (errEl) { errEl.textContent = "حصلت مشكلة أثناء حفظ التصحيح: " + e.message; show(errEl); }
    }
  });
}

// ---------- إشعارات المدرس ----------
async function renderTeacherNotifications() {
  // v48: آخر 100 بس من السيرفر بدل قراءة المجموعة كلها كل فتح
  let snap;
  try {
    snap = await getDocs(query(collection(db, "notifications"),
      orderBy("createdAt", "desc"), limit(100)));
  } catch {
    snap = await getDocs(collection(db, "notifications")); // fallback لو الفهرس مش جاهز
  }
  const items = snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0))
    .slice(0, 100);
  $("notificationsList").innerHTML = items.map(n => `
    <div class="list-item">
      <div class="item-main">
        <span class="item-title">${n.target === "parent" ? "ولي أمر" : "طالب"}: ${esc(n.studentName)}</span>
        <div>${esc(n.message)}</div>
        <div class="item-sub">${fmtDate(n.createdAt)}</div>
      </div>
    </div>`).join("");
}

// ---------- الإعدادات ----------
async function loadSettings() {
  const snap = await getDoc(doc(db, "settings", "site"));
  if (snap.exists()) $("platformUrl").value = snap.data().platformUrl || "";
}

async function saveSettings() {
  await setDoc(doc(db, "settings", "site"), { platformUrl: $("platformUrl").value.trim() }, { merge: true });
  show($("settingsSaved"));
  setTimeout(() => hide($("settingsSaved")), 2500);
}

// ============================================================
// شاشة الطالب
// ============================================================
async function enterStudent() {
  cancelAutoReentry(); // لو فيه عدّ تنازلي لإعادة دخول شغال، وقفه لما يرجع للقايمة
  showScreen("studentScreen");
  startPresence();
  $("studentWelcome").textContent = "أهلاً بيك، " + session.name + " 👋";

  // رابط المنصة
  const siteSnap = await getDoc(doc(db, "settings", "site"));
  const platformUrl = siteSnap.exists() ? siteSnap.data().platformUrl : "";
  if (platformUrl) { $("platformLink").href = platformUrl; show($("platformLink")); }
  else hide($("platformLink"));

  await renderStudentExams();
  await renderStudentNotifications();
  refreshPushButton($("studentPushBtn"), $("studentPushStatus"), session.studentId, session.classId);

  // v42 — الدخول التلقائي: لو فيه امتحان جلسة نشطة ووقته لسه شغال
  // (تحديث صفحة، أو تسليم تلقائي بفقدان تركيز/مهلة)، الطالب بيدخل
  // الامتحان على طول من غير أي ضغطة — من شاشة الدخول أو الجلسة
  // المستعادة أو زر «رجوع لامتحاناتي». لو الطالب لغى إعادة الدخول
  // من شاشة النتيجة (suppressAutoResume) ما بندخلش تلقائيًا لحد
  // تحميل الصفحة الجاي.
  await tryAutoResume();
}

// v42: دخول تلقائي لأقرب امتحان قابل للاستئناف (الأقرب لانتهاء الوقت).
// بترجع true لو دخل امتحان فعلًا. لو الدخول فشل (شبكة/قواعد)، الامتحان
// بيتسجل في autoResumeFailedExams وبتتعاد رسم القايمة عشان يظهر
// الزر اليدوي «ادخل الامتحان 🍎» بديل.
async function tryAutoResume() {
  if (suppressAutoResume) return false;
  const next = (autoResumableExams || []).slice()
    .sort((a, b) => a.deadlineMs - b.deadlineMs)[0];
  if (!next) return false;
  cancelAutoReentry();
  const ok = await startExam(next.examId, { auto: true });
  if (!ok) {
    autoResumeFailedExams.add(next.examId);
    await renderStudentExams();
  }
  return ok;
}

// فهرس المحاولات: مستند لكل طالب+امتحان اتسلّم، مربوط بالطالب نفسه (studentId)
// مش بهوية المتصفح (uid) — عشان المنع يشتغل حتى من جهاز أو متصفح مختلف.
// وجود المستند = الطالب سلّم خلاص؛ المستر بيمسحه لما يعمل «إعادة المحاولة».
function attemptIndexId(studentId, examId) { return `${studentId}_${examId}`; }
// عقد الدالة (v28 — fail-closed): ترجع بيانات المستند لو موجود، وnull لو مش موجود فعلًا،
// وترمي خطأ لو القراءة فشلت (بعد محاولة تانية واحدة) — المتصل لازم يمنع الدخول/التسليم وقتها
// بدل ما يفتح الباب على أساس «مفيش فهرس» وهو مش متأكد.
async function getAttemptIndex(studentId, examId) {
  if (!studentId || !examId) return null;
  const ref = doc(db, "attemptIndex", attemptIndexId(studentId, examId));
  try {
    const snap = await getDoc(ref);
    return snap.exists() ? snap.data() : null;
  } catch {
    await new Promise(r => setTimeout(r, 600));
    const snap = await getDoc(ref); // لو فشلت تاني الخطأ بيترمي للمتصل
    return snap.exists() ? snap.data() : null;
  }
}

// ============================================================
// جلسات الامتحان على السيرفر (v41) — examSessions/{studentId}_{examId}
// ============================================================
// الجلسة بتتخلق أول ما الطالب يبدأ الامتحان، وفيها الموعد النهائي
// (endsAt) كـ Timestamp من السيرفر. تحديث الصفحة أو قفل التبويب أو
// الرجوع بزر الرجوع ما بيرجعش وقت جديد — الدخول التاني بيكمّل على
// نفس الموعد النهائي. قواعد Firestore v7 هي اللي بتحمي الجلسة
// (إنشاء لو signedIn + ربط uid، قراءة للمالك/المدرس، تحديث للمدرس
// إلا تغيير الحالة من المالك وهي نشطة).
// شكل المستند: { studentId, examId, uid, startedAt, durationMs, endsAt, status: "active",
//   answers: {questionId: اختيار/نص}, answerImages: {questionId: dataUrl},
//   reentryCount: 0, reentryForAttemptId: null, updatedAt }
// (v42: answers/answerImages بيتحدثوا تدريجيًا أثناء الحل — شوف saveExamProgress —
// وreentryCount بيعدّ مرات الدخول التلقائي بعد التسليم التلقائي، بحد أقصى 3.)

// قراءة جلسة الامتحان: بترجع بيانات المستند لو موجود، وnull لو مش موجود فعلًا،
// وبترمي خطأ لو القراءة فشلت (بعد محاولة تانية واحدة) — المتصل يقرر يعمل إيه
// (بدء الامتحان بيكمل بالمؤقت المحلي، والتسليم بيكمل مع تحذير في الكونسول).
async function getExamSession(studentId, examId) {
  if (!studentId || !examId) return null;
  const ref = doc(db, "examSessions", examSessionId(studentId, examId));
  try {
    const snap = await getDoc(ref);
    return snap.exists() ? snap.data() : null;
  } catch {
    await new Promise(r => setTimeout(r, 600));
    const snap = await getDoc(ref); // لو فشلت تاني الخطأ بيترمي للمتصل
    return snap.exists() ? snap.data() : null;
  }
}

// إنشاء جلسة جديدة بوقت كامل — endsAt Timestamp من Date.now()+durationMs
// (القيمة نفسها بتتكتب Timestamp عشان الموعد النهائي يبقى ثابت على السيرفر،
// وstartedAt serverTimestamp عشان وقت البدء يبقى من السيرفر).
// بترجع endsAt بالمللي ثانية، أو null لو الكتابة فشلت.
async function createExamSession(studentId, examId, durationMs) {
  try {
    const endsAt = Timestamp.fromMillis(Date.now() + durationMs);
    await setDoc(doc(db, "examSessions", examSessionId(studentId, examId)), {
      studentId, examId,
      uid: currentUid(),
      startedAt: serverTimestamp(),
      durationMs,
      endsAt,
      status: "active",
      // v42: تقدّم الإجابات بيبدأ فاضي وبيتملى تدريجيًا أثناء الحل،
      // وعدّاد الدخول التلقائي بيبدأ صفر (reentryForAttemptId: المحاولة
      // اللي اتعمل لها دخول تلقائي — عشان تحديث الصفحة ما يعدّش دخول جديد).
      answers: {},
      answerImages: {},
      reentryCount: 0,
      reentryForAttemptId: null,
      pickingCount: 0, // v44 (قديم — للتوافق)
      pickCounts: {}, // v48: لقطات ناجحة لكل سؤال مقالي
      violations: 0, hiddenTotalMs: 0 // v48: مخالفات الخروج بتفضل بعد التحديث
    });
    return endsAt.toMillis();
  } catch (e) {
    // لو إنشاء الجلسة فشل (شبكة/قواعد): المؤقت المحلي بديل — تحذير في الكونسول بس
    console.warn("تعذّر إنشاء جلسة الامتحان — سيتم استخدام المؤقت المحلي", e);
    return null;
  }
}

// ============================================================
// الدخول التلقائي بعد قفل الامتحان (v42)
// ============================================================
// إعادة دخول بعد تسليم تلقائي: الجلسة نفسها بتفضل بنفس الموعد النهائي
// الأصلي (endsAt ما بيتغيرش — مفيش وقت جديد)، بس بنعدّ دخول واحد
// وبنسجّل المحاولة اللي اتعمل لها الدخول ده (reentryForAttemptId)
// عشان تحديث الصفحة أثناء الامتحان المستأنف ما يعدّش دخول جديد.
// بترمي خطأ لو الكتابة فشلت — المتصل بيمنع الدخول وقتها (fail-closed)
// عشان العدّاد ما يضيعش بصمت.
async function reenterExamSession(studentId, examId, newCount, oldAttemptId) {
  await updateDoc(doc(db, "examSessions", examSessionId(studentId, examId)), {
    status: "active",
    reentryCount: newCount,
    reentryForAttemptId: oldAttemptId || null,
    updatedAt: serverTimestamp()
  });
}

// ---------- الحفظ التدريجي للإجابات أثناء الحل ----------
// كل تغيير في إجابة (اختياري/نص مقالي/صورة) بيجدول حفظ بعد ~2 ثانية
// (debounce — مش كل ضغطة بتكتب على السيرفر). الحفظ نفسه best-effort:
// فشله ما بيوقفش الامتحان ولا بيطلّع رسالة للطالب — أقصى خسارة إن
// آخر ثانيتين من الإجابات ما يترجعوش بعد تحديث الصفحة، والتسليم
// نفسه بياخد الإجابات من الذاكرة مش من الجلسة.
let progressSaveTimer = null;
function scheduleProgressSave() {
  if (!examRun || examRun.submitted || !examRun.sessionId) return;
  backupAnswersLocal();
  if (progressSaveTimer) clearTimeout(progressSaveTimer);
  progressSaveTimer = setTimeout(saveExamProgress, 2000);
}
// v48: نسخة احتياطية محلية فورية لإجابات الاختياري ونصوص المقالي —
// لو الكاميرا قتلت التبويب قبل ما الحفظ يوصل السيرفر، الإجابات
// بترجع من هنا عند الاستكمال (الصور كبيرة على localStorage فمش هنا).
function backupAnswersLocal() {
  if (!examRun || !session?.studentId) return;
  try {
    localStorage.setItem(`tafaha_backup_${session.studentId}_${examRun.examId}`,
      JSON.stringify({ answers: examRun.answers || {}, pasteEvents: examRun.pasteEvents || [], at: Date.now() }));
  } catch { /* تجاهل */ }
}
function readAnswersLocal(studentId, examId) {
  try {
    const raw = localStorage.getItem(`tafaha_backup_${studentId}_${examId}`);
    return raw ? (JSON.parse(raw).answers || {}) : {};
  } catch { return {}; }
}
// v69: أحداث اللزق بترجع من النسخة المحلية عند الاستكمال (قواعد
// examSessions الحالية ما بتسمحش بحقل جديد في تحديث الجلسة، فالحفظ
// الخادمي بيحصل مرة واحدة في مستند المحاولة عند التسليم — إنشاء
// المحاولة مش مقيد بقائمة حقول في قواعد v17).
function readPasteLocal(studentId, examId) {
  try {
    const raw = localStorage.getItem(`tafaha_backup_${studentId}_${examId}`);
    const list = raw ? JSON.parse(raw).pasteEvents : null;
    return Array.isArray(list) ? list.slice(-PASTE_EVENTS_CAP) : [];
  } catch { return []; }
}
function clearAnswersLocal(studentId, examId) {
  try { localStorage.removeItem(`tafaha_backup_${studentId}_${examId}`); } catch { /* تجاهل */ }
}
async function saveExamProgress() {
  progressSaveTimer = null;
  if (!examRun || examRun.submitted || !examRun.sessionId || !db) return;
  backupAnswersLocal();
  // v48: الصور اللي تعدّي السقف بتتخطى — والطالب بيتنبّه صراحة إن
  // الصورة دي مش محفوظة على السيرفر بدل ما تضيع بصمت بعد التحديث
  const payload = buildProgressPayloadDetailed(examRun.answers || {}, examRun.answerImages || {});
  const dropped = new Set(payload.droppedImageQids);
  examRun.droppedImageQids = dropped;
  for (const q of examRun.questions || []) {
    if (q.type !== "essay") continue;
    const status = document.querySelector(`[data-essay-status="${q.id}"]`);
    if (!status) continue;
    if (dropped.has(q.id)) {
      status.textContent = "⚠️ الصورة دي كبيرة ومش محفوظة على السيرفر — لو الصفحة اتحدثت هتضيع. امسحها وصوّر من مسافة أقرب.";
      show(status);
    } else if (status.textContent.includes("مش محفوظة على السيرفر")) {
      status.textContent = "";
      hide(status);
    }
  }
  try {
    await updateDoc(doc(db, "examSessions", examRun.sessionId), {
      answers: payload.answers,
      answerImages: payload.answerImages,
      updatedAt: serverTimestamp()
    });
  } catch { /* تجاهل — الحفظ التدريجي مش شرط لاستمرار الامتحان */ }
  saveExamCounters();
}
// v48: عدّادات اللقطات لكل سؤال + مخالفات الخروج بتتحفظ في الجلسة
// (كتابة منفصلة best-effort — لو قواعد Firestore لسه ما اتحدثتش
// الرفض ما بيكسرش حفظ الإجابات نفسه)
function saveExamCounters() {
  if (!examRun || !examRun.sessionId || !db) return;
  updateDoc(doc(db, "examSessions", examRun.sessionId), {
    pickCounts: examRun.pickCounts || {},
    violations: examRun.violations || 0,
    hiddenTotalMs: examRun.hiddenTotalMs || 0,
    updatedAt: serverTimestamp()
  }).catch(() => { /* تجاهل */ });
}

// قراءة حالة الدخول التلقائي لامتحان: الفهرس + المحاولة المفهرسة + الجلسة،
// وقرار decideAutoResume النقي. بترجع { index, attempt, session, decision }.
// أي فشل في القراءة = decision { action: "blocked", reason: "error" } —
// المتصل بيمنع الدخول (fail-closed) بدل ما يفتح على حالة مش معروفة.
async function fetchReentryState(studentId, examId) {
  try {
    const [idx, sess] = await Promise.all([
      getAttemptIndex(studentId, examId),
      getExamSession(studentId, examId)
    ]);
    let attempt = null;
    if (idx?.attemptId) {
      try {
        const s = await getDoc(doc(db, "attempts", idx.attemptId));
        if (s.exists()) attempt = { id: s.id, ...s.data() };
      } catch { /* قراءة المحاولة فشلت — القرار هيبقى blocked/error تحت */ }
    }
    // v48: فهرس يتيم بيشاور على محاولة مش موجودة (اتحذفت يدويًا أو حذف
    // امتحان جزئي) كان طريق مسدود برسالة «حدّث الصفحة» — دلوقتي بيتعامل
    // كأنه مفيش محاولة، والطالب يقدر يبدأ والفهرس هيتكتب فوقه عند التسليم
    const effectiveIdx = idx && attempt ? idx : null;
    const decision = decideAutoResume(sess, attempt, Date.now());
    return { index: effectiveIdx, attempt, session: sess, decision };
  } catch {
    return { index: null, attempt: null, session: null, decision: { action: "blocked", reason: "error" } };
  }
}

// استعادة الإجابات المحفوظة في الجلسة على شاشة الامتحان بعد renderExamQuestions:
// اختياري متعلم، نص مقالي مكتوب، وصور حل ظاهرة مع زر المسح.
function restoreSavedAnswers() {
  if (!examRun) return;
  for (const [qid, val] of Object.entries(examRun.answers || {})) {
    if (typeof val === "number") {
      const input = document.querySelector(`input[name="ans-${qid}"][value="${val}"]`);
      if (input) {
        input.checked = true;
        input.closest(".exam-q")?.querySelectorAll(".choice").forEach(c =>
          c.classList.toggle("selected", c.dataset.choice === String(val)));
      }
    } else if (typeof val === "string") {
      const t = document.querySelector(`[data-essay="${qid}"]`);
      if (t) t.value = val;
    }
  }
  for (const [qid, img] of Object.entries(examRun.answerImages || {})) {
    const prev = document.querySelector(`[data-essay-preview="${qid}"]`);
    if (prev) { prev.src = img; show(prev); }
    const delBtn = document.querySelector(`[data-essay-del="${qid}"]`);
    if (delBtn) show(delBtn);
  }
}

// ---------- إعادة الدخول التلقائي بعد التسليم التلقائي ----------
// بعد تسليم تلقائي ولسه فيه وقت متبقي: عدّ تنازلي
// 5 ثواني على شاشة النتيجة وبعدين دخول تلقائي للامتحان. الطالب يقدر
// يلغي من زر «مش عايز أكمل دلوقتي» — وقتها الدخول التلقائي بيتكتم
// لحد تحميل الصفحة الجاي (suppressAutoResume)، بس الجلسة بتفضل نشطة
// فالدخول من شاشة الدخول/تحديث الصفحة يفضل متاح.
let autoReentryTimer = null;
let autoReentryCountdownId = null;
let suppressAutoResume = false;
function cancelAutoReentry() {
  if (autoReentryTimer) { clearTimeout(autoReentryTimer); autoReentryTimer = null; }
  if (autoReentryCountdownId) { clearInterval(autoReentryCountdownId); autoReentryCountdownId = null; }
  hide($("autoReentryBox"));
}
function scheduleAutoReentry(examId) {
  cancelAutoReentry();
  const box = $("autoReentryBox");
  if (!box) return;
  let secs = 5;
  const render = () => {
    const el = $("autoReentryText");
    if (el) el.textContent = `🔄 الامتحان اتقفل تلقائيًا — هرجعك للامتحان تاني تلقائيًا خلال ${secs} ثواني، والوقت المتبقي زي ما هو وإجاباتك محفوظة.`;
  };
  render();
  show(box);
  autoReentryCountdownId = setInterval(() => {
    secs--;
    if (secs <= 0) {
      cancelAutoReentry();
      startExam(examId, { auto: true });
      return;
    }
    render();
  }, 1000);
}

// امتحانات ينفع تدخل تلقائيًا — بتتملى في renderStudentExams
// (عناصر { examId, deadlineMs })، وenterStudent بيدخل أقربها لانتهاء الوقت.
let autoResumableExams = [];
// امتحانات فشل دخولها التلقائي قبل كده (شبكة مثلًا) — بيظهر لها زر يدوي بديل.
const autoResumeFailedExams = new Set();

async function renderStudentExams() {
  // v48: المحاولات بالطالب نفسه (studentId) مش بالجهاز (uid) — دخول
  // من جهاز تاني كان بيوري تقرير فاضي و«سلّمت» من غير نتيجة. لو
  // الاستعلام اترفض من القواعد بنرجع لاستعلام الـuid القديم، والمحاولة
  // المفهرسة بتتجاب بمستندها تحت كمان فالنتيجة تظهر في كل الأحوال.
  const fetchAttempts = async () => {
    try {
      const snap = await getDocs(query(collection(db, "attempts"),
        where("studentId", "==", session.studentId)));
      return snap.docs.map(d => ({ id: d.id, ...d.data() }));
    } catch {
      const snap = await getDocs(query(collection(db, "attempts"),
        where("uid", "==", currentUid())));
      return snap.docs.map(d => ({ id: d.id, ...d.data() }));
    }
  };
  const [exams, attempts] = await Promise.all([getExams(), fetchAttempts()]);
  const now = new Date();
  // v59: + الامتحانات القديمة اللي سلّمها حتى لو اتقفلت (للطباعة)
  const mine = studentExamList(exams, attempts, session.classId, session.studentId);

  // فهرس المحاولات (مربوط بالطالب نفسه): بيمنع الدخول التاني حتى من جهاز/متصفح مختلف
  // لو قراءة الفهرس فشلت لامتحان معين (fail-closed): ما نعرضش «ابدأ الامتحان» خالص،
  // نعرض تنبيه «حدّث الصفحة» بدلها — ممنوع فتح الدخول وحالة الحاجز مش معروفة.
  const indexByExam = new Map();
  const indexErrorExams = new Set();
  await Promise.all(mine.map(async (e) => {
    try {
      const idx = await getAttemptIndex(session.studentId, e.id);
      if (idx) indexByExam.set(e.id, idx);
    } catch { indexErrorExams.add(e.id); }
  }));

  // v41 — جلسة نشطة من قبل (تحديث صفحة/خروج ورجوع): الامتحان بيظهر
  // «استكمال الامتحان 🍎» وبيكمل على نفس الموعد النهائي من السيرفر،
  // ولو وقت الجلسة خلص بيظهر «انتهى الوقت» وبيتمنع الدخول من جديد.
  // الجلسة بتتفحص بس للامتحانات اللي لسه ما اتسلمتش (من غير محاولة ولا فهرس).
  // v42 — الدخول التلقائي: الجلسة بتتفحص كمان لو فيه فهرس/محاولة،
  // عشان محاولة اتسلمت تلقائيًا ولسه وقتها شغال ترجع الطالب للامتحان
  // تلقائيًا من غير ما يرجع للمستر (decideAutoResume). الامتحانات اللي
  // ينفع تدخل تلقائيًا بتتسجل في autoResumableExams وenterStudent
  // بيدخل أول واحد فيها (الأقرب لانتهاء الوقت) من غير أي ضغطة.
  // لو الدخول التلقائي فشل قبل كده (شبكة مثلًا)، الزر اليدوي بيرجع
  // كبديل — شوف autoResumeFailedExams.
  // v48: محاولة مفهرسة مش ظاهرة في القايمة (اتسلمت من جهاز تاني
  // واستعلام studentId اترفض) — بتتجاب بمستندها عشان زر «عرض النتيجة»
  // والدرجة يظهروا بدل شريحة «سلّمت الامتحان» بس
  await Promise.all([...indexByExam.entries()].map(async ([examId, idx]) => {
    if (!idx?.attemptId) return;
    if (attempts.some(a => a.id === idx.attemptId)) return;
    try {
      const snap = await getDoc(doc(db, "attempts", idx.attemptId));
      if (snap.exists()) attempts.push({ id: snap.id, ...snap.data() });
    } catch { /* تجاهل */ }
  }));

  const sessionByExam = new Map(); // examId -> { remainingMs } أو { expired: true } أو { reenter: true, remainingMs }
  autoResumableExams = [];
  await Promise.all(mine.map(async (e) => {
    // v60: امتحان مقفول/مسودة (امتحان قديم) مفيش دخول تلقائي ولا شارة
    // «هتدخل الامتحان تلقائيًا» — الشارة للمنشور فعلًا بس، والدخول نفسه
    // كان بيترفض فالشارة كانت مضللة.
    if (e.status !== "published") return;
    if (indexErrorExams.has(e.id)) return;
    const liveAttempt = attempts.find(a => a.examId === e.id && a.status !== "reset" && a.status !== "superseded");
    if (liveAttempt && liveAttempt.autoSubmitted !== true) return; // محاولة يدوية نهائية — مفيش جلسة تهم
    // (لو فيه فهرس بس المحاولة مش ظاهرة في استعلام الـ uid — جهاز تاني —
    // بنكمّل للفحص: fetchReentryState بيقرأ المحاولة المفهرسة نفسها.)
    try {
      const sess = await getExamSession(session.studentId, e.id);
      if (!sess || sess.status !== "active") return;
      const endsAtMs = sessionEndsAtMs(sess);
      if (endsAtMs == null) return;
      if (endsAtMs <= Date.now()) {
        sessionByExam.set(e.id, { expired: true });
        // الجلسة منتهية — علّمها مكتملة (best effort) عشان ما تفضلش نشطة
        try { await updateDoc(doc(db, "examSessions", examSessionId(session.studentId, e.id)), { status: "completed" }); } catch { /* تجاهل */ }
        return;
      }
      const remainingMs = sessionRemainingMs(endsAtMs, Date.now());
      // لو فيه محاولة مفهرسة: الدخول التلقائي مسموح بس لو اتسلمت تلقائيًا
      // ولسه وقت الجلسة شغال (decideAutoResume).
      const idx = indexByExam.get(e.id);
      if (idx) {
        const st = await fetchReentryState(session.studentId, e.id);
        if (st.decision.action === "reenter") {
          sessionByExam.set(e.id, { reenter: true, remainingMs });
          autoResumableExams.push({ examId: e.id, deadlineMs: endsAtMs });
        } else if (st.decision.action === "resume") {
          sessionByExam.set(e.id, { remainingMs });
          autoResumableExams.push({ examId: e.id, deadlineMs: endsAtMs });
        }
        // blocked/expired: مفيش دخول — العرض العادي («سلّمت») هو اللي يظهر
        return;
      }
      sessionByExam.set(e.id, { remainingMs });
      autoResumableExams.push({ examId: e.id, deadlineMs: endsAtMs });
    } catch { /* قراءة الجلسة فشلت — نعرض «ابدأ» عادي، وبدء الامتحان هيتعامل مع الجلسة */ }
  }));

  $("studentExamsList").innerHTML = mine.map(e => {
    const attempt = attempts.find(a => a.examId === e.id && a.status !== "reset" && a.status !== "superseded");
    const idx = indexByExam.get(e.id);
    const idxErr = indexErrorExams.has(e.id);
    const startAt = e.startAt ? (e.startAt.toDate ? e.startAt.toDate() : new Date(e.startAt)) : null;
    const notYet = startAt && startAt > now;
    const sessInfo = sessionByExam.get(e.id);
    const autoFailed = autoResumeFailedExams.has(e.id);
    let action = "";
    // محاولة تلقائية قابلة للاستئناف: الدخول التلقائي هو اللي بيدخل
    // (enterStudent) — القايمة بتعرض شريحة بس، والزر اليدوي بيظهر
    // بس لو الدخول التلقائي فشل قبل كده.
    if (e.status === "published" && !notYet && (sessInfo?.reenter || (sessInfo && !attempt && !idx))) {
      action = autoFailed
        ? `<button class="btn btn-green btn-small" data-start="${e.id}" type="button">ادخل الامتحان 🍎</button>`
        : `<span class="status-chip status-auto">⏳ هتدخل الامتحان تلقائيًا 🍎</span>`;
    }
    else if (attempt) action = `<button class="btn btn-primary btn-small" data-result="${attempt.id}" type="button">عرض النتيجة</button>`;
    else if (idx) action = `<span class="status-chip status-done">سلّمت الامتحان</span>`;
    else if (idxErr) action = `<span class="status-chip status-pending">حدّث الصفحة</span>`;
    else if (notYet) action = `<span class="status-chip status-pending">يبدأ ${fmtDate(startAt)}</span>`;
    else if (sessInfo?.expired) action = `<span class="status-chip status-pending">انتهى الوقت</span>`;
    else if (sessInfo) action = `<button class="btn btn-green btn-small" data-start="${e.id}" type="button">استكمال الامتحان 🍎</button>`;
    else action = `<button class="btn btn-green btn-small" data-start="${e.id}" type="button">ابدأ الامتحان</button>`;
    const subExtra = sessInfo?.reenter ? " — الامتحان اتقفل تلقائيًا وهترجع تكمله: متبقّي " + fmtDuration(Math.round(sessInfo.remainingMs / 1000))
      : attempt ? " — " + (e.status !== "published" ? "امتحان قديم — " : "") + (attempt.status === "graded" ? "نتيجتك جاهزة 🍎" : "سلّمت، مستني تصحيح المقالي")
      : idx ? " — سلّمت الامتحان ده قبل كده"
      : sessInfo?.expired ? " — انتهى وقت الامتحان"
      : sessInfo ? " — استكمال الجلسة: متبقّي " + fmtDuration(Math.round(sessInfo.remainingMs / 1000)) : "";
    return `
    <div class="list-item">
      <div class="item-main">
        <span class="item-title">${esc(e.title)}</span>
        <div class="item-sub">المدة: ${e.durationMin} دقيقة${subExtra}</div>
      </div>
      <div class="item-actions">${action}</div>
    </div>`;
  }).join("") || `<p class="hint">مفيش امتحانات منشورة لصفك دلوقتي.</p>`;

  $("studentExamsList").querySelectorAll("[data-start]").forEach(b =>
    b.addEventListener("click", () => startExam(b.dataset.start)));
  $("studentExamsList").querySelectorAll("[data-result]").forEach(b =>
    b.addEventListener("click", () => showResult(b.dataset.result)));
  // v46: تقرير الطالب — من غير انتظار (الدخول التلقائي للامتحان أهم)
  renderStudentReport(exams, attempts).catch(() => {});
}

// ---------- v46: تقرير الطالب الأسبوعي (سهم المستوى) ----------
// بيظهر في شاشة الطالب درجاته هو بس (آخر 7 أيام، نفس قواعد تقرير
// المدرس): الامتحانات + النسبة الكلية + سهم اتجاه المستوى. بيستخدم
// الامتحانات والمحاولات اللي renderStudentExams حمّلتهم أصلًا (مفيش
// قراءة محاولات/امتحانات زيادة)، وبيقرأ أسئلة الامتحانات اللي الطالب
// سلّمها الأسبوع ده بس عشان مجموع الدرجات — وبيتخزن في كاش عشان
// إعادة الرسم ما تعيدش القراءة (ترشيد قراءات Firestore).
const studentReportTotalsCache = new Map(); // examId -> total marks
async function renderStudentReport(exams, attempts) {
  const box = $("studentReport");
  if (!box || !session || session.role !== "student") return;
  try {
    const { startMs, endMs } = weekRange(Date.now(), 0);
    const tsMs = (ts) => (ts && typeof ts.seconds === "number" ? ts.seconds * 1000 : null);
    const weekExamIds = [...new Set((attempts || []).filter(a =>
      a.studentId === session.studentId &&
      (a.status === "submitted" || a.status === "graded") &&
      tsMs(a.submittedAt) != null && tsMs(a.submittedAt) >= startMs && tsMs(a.submittedAt) <= endMs
    ).map(a => a.examId))];
    const examTotals = new Map();
    await Promise.all(weekExamIds.map(async (eid) => {
      const ex = (exams || []).find(x => x.id === eid);
      if (!ex) return; // امتحان محذوف — برّه النسبة
      if (!studentReportTotalsCache.has(eid)) {
        const qs = await getQuestions(eid);
        studentReportTotalsCache.set(eid, qs.reduce((s, q) => s + q.marks, 0));
      }
      examTotals.set(eid, { title: ex?.title || "امتحان", total: studentReportTotalsCache.get(eid) });
    }));
    const report = computeStudentReport(attempts, examTotals, Date.now(), session.studentId);
    const arrow = buildArrowChartSVG(report.exams.map(e => ({ label: e.title, pct: e.pct })));
    const caption = trendCaption(report.exams);
    const totalLine = report.totalPct == null
      ? `<p class="hint">لا توجد درجات بعد${report.pendingCount ? " — ⏳ مستني تصحيح المقالي" : ""}</p>`
      : `<p class="report-total">النسبة الكلية الأسبوع ده: <strong><bdi dir="ltr">${report.totalPct}%</bdi></strong> — امتحانات: ${report.takenCount}${report.pendingCount ? ` — ⏳ مستني التصحيح: ${report.pendingCount}` : ""}</p>`;
    const list = report.exams.map(e => `
      <div class="list-item"><div class="item-main">
        <span class="item-title">${esc(e.title)}</span>
        <div class="item-sub">${e.deleted ? "مش محسوب في النسبة" : e.graded ? `<bdi dir="ltr">${e.score}/${e.total} (${e.pct ?? "—"}%)</bdi>` : "⏳ مستني التصحيح"}</div>
      </div>${e.attemptId && !e.deleted ? `<div class="item-actions"><button class="btn btn-primary btn-small" data-result="${e.attemptId}" type="button">عرض النتيجة</button></div>` : ""}</div>`).join("");
    box.innerHTML = totalLine
      + (arrow ? `<div class="chart-wrap">${arrow}${caption ? `<p class="hint trend-caption">${esc(caption)}</p>` : ""}</div>` : "")
      + (list || `<p class="hint">ممتحنتش الأسبوع ده لسه 🍎</p>`);
    // v59: من التقرير يقدر يفتح نتيجة امتحان قديم ويطبعها
    box.querySelectorAll("[data-result]").forEach(b =>
      b.addEventListener("click", () => showResult(b.dataset.result)));
  } catch {
    box.innerHTML = `<p class="hint">معرفناش نحمّل تقريرك دلوقتي — حدّث الصفحة وحاول تاني.</p>`;
  }
}

async function renderStudentNotifications() {
  // v58: الإشعارات مربوطة بالطالب نفسه (studentId) مش بالجهاز.
  // الاستعلام القديم بشرطين (studentId + target) كان ممكن يفشل
  // (فهرس مركب مش موجود) فيرجع لاستعلام uid الجهاز بس — فإشعار
  // اتنشر قبل أول دخول (uid فاضي) أو من جهاز قديم يختفي بصمت.
  // دلوقتي: استعلام studentId لوحده (من غير فهرس مركب) + استعلام
  // uid الحالي كتكملة لأي إشعارات قديمة، والفلترة/الدمج محليًا.
  // قواعد v16 بتسمح بالقراءة للطالب المربوط (isBoundStudent).
  const queries = [
    getDocs(query(collection(db, "notifications"),
      where("studentId", "==", session.studentId))),
    getDocs(query(collection(db, "notifications"),
      where("uid", "==", currentUid())))
  ];
  const results = await Promise.allSettled(queries);
  const docs = results.flatMap(r => r.status === "fulfilled" ? r.value.docs : []);
  const items = selectStudentNotifications(
    docs.map(d => ({ id: d.id, ...d.data() })), session.studentId, currentUid());
  $("studentNotifications").innerHTML = items.map(n => `
    <div class="list-item">
      <div class="item-main">
        <div>${esc(n.message)}</div>
        <div class="item-sub">${fmtDate(n.createdAt)}</div>
      </div>
    </div>`).join("") || `<p class="hint">مفيش إشعارات.</p>`;
}

// ============================================================
// خوض الامتحان
// ============================================================
// v42: opts.auto = الدخول ده تلقائي (من enterStudent أو العدّ التنازلي
// بعد تسليم تلقائي) — بيظهر تنبيه «رجعتك للامتحان تلقائيًا» جوه الامتحان.
// بترجع true لو الامتحان بدأ فعلًا، وfalse لو اتمنع (مع رسالة خطأ ظاهرة).
async function startExam(examId, opts = {}) {
  clearError();
  cancelAutoReentry();
  // حاجز الدخول مرة واحدة — مربوط بالطالب نفسه (studentId) وبالـ uid،
  // بيشتغل حتى لو فتح من جهاز/متصفح تاني.
  // v42: الفهرس موجود = الطالب سلّم — إلا لو المحاولة المفهرسة اتسلمت
  // تلقائيًا ولسه وقت الجلسة شغال (decideAutoResume
  // بيرجع "reenter")، فالدخول مسموح كاستئناف تلقائي من غير المستر.
  // لو قراءة الفهرس فشلت (fail-closed): نمنع الدخول بدل ما نفتحه وحالة الحاجز مش معروفة.
  let idxAtStart = null;
  try { idxAtStart = await getAttemptIndex(session.studentId, examId); }
  catch { showError("في مشكلة في الاتصال، حدّث الصفحة وحاول تاني."); return false; }
  let indexedAttempt = null;
  if (idxAtStart?.attemptId) {
    try {
      const s = await getDoc(doc(db, "attempts", idxAtStart.attemptId));
      if (s.exists()) indexedAttempt = { id: s.id, ...s.data() };
    } catch { showError("في مشكلة في الاتصال، حدّث الصفحة وحاول تاني."); return false; }
    // v48: فهرس يتيم (المحاولة مش موجودة) مش طريق مسدود — بيتعامل
    // كأنه مفيش فهرس والطالب يبدأ، والفهرس هيتكتب فوقه عند التسليم
    if (!indexedAttempt) idxAtStart = null;
  }
  // محاولة تانية لنفس الامتحان (من الـ uid): المحاولة المستبدَلة
  // (superseded) ما بتمنعش، والمحاولة المفهرسة نفسها (اللي بنستأنفها)
  // ما بتمنعش — أي محاولة تانية غير reset/superseded بتمنع الدخول.
  const existing = await getDocs(query(collection(db, "attempts"),
    where("uid", "==", currentUid()), where("examId", "==", examId)));
  const blockingAttempt = existing.docs.find(d => {
    const st = d.data().status;
    return st !== "reset" && st !== "superseded" && d.id !== idxAtStart?.attemptId;
  });
  if (blockingAttempt) { showError("انت سلّمت الامتحان ده قبل كده، والدخول مرة واحدة بس."); return false; }

  // v43: أكّد ربط الـuid قبل ما يبدأ الامتحان — من غير الربط ده إنشاء
  // الجلسة (createExamSession) والتسليم هيفشلوا من القواعد (uidLinks)،
  // والامتحان هيشتغل بالمؤقت المحلي بس وتسليمه مضمون فشله.
  if (!(await ensureUidLink(currentUid(), session.studentId, session.classId))) {
    showError("تعذّر تأكيد ربط حسابك — حدّث الصفحة وحاول تاني.");
    return false;
  }

  const examSnap = await getDoc(doc(db, "exams", examId));
  if (!examSnap.exists()) { showError("الامتحان مش موجود."); return false; }
  const exam = examSnap.data();
  if (!examVisibleToStudent(exam, session.studentId)) { showError("الامتحان ده مش متاح ليك."); return false; }
  // v48: موعد البدء بيتمنع هنا كمان مش في قايمة العرض بس (إلا لو
  // جلسة نشطة أصلًا — الطالب جوّه الامتحان وبيستكمل)
  const examStartMs = exam.startAt ? (exam.startAt.toDate ? exam.startAt.toDate().getTime() : new Date(exam.startAt).getTime()) : null;
  if (examStartMs && examStartMs > Date.now() && !opts.auto) {
    const sessCheck = await getExamSession(session.studentId, examId).catch(() => null);
    if (!sessCheck || sessCheck.status !== "active") {
      showError("الامتحان ده لسه ما بدأش — يبدأ " + fmtDate(exam.startAt) + ".");
      return false;
    }
  }
  const questions = await getQuestions(examId);
  if (questions.length === 0) { showError("الامتحان ده لسه مفيهوش أسئلة."); return false; }

  // v41 — جلسة امتحان على السيرفر (examSessions/{studentId}_{examId}):
  // لو فيه جلسة نشطة بنكمّل على نفس الموعد النهائي بتاعها (من السيرفر)،
  // فتحديث الصفحة أو قفل التبويب أو الرجوع ما بيرجعش وقت جديد.
  // لو قراءة/إنشاء الجلسة فشلت، بنكمّل بالمؤقت المحلي (تحذير في الكونسول بس).
  // v42 — القرار بقى decideAutoResume (الجلسة + المحاولة المفهرسة):
  // "resume" = استكمال عادي بإجابات محفوظة، "reenter" = دخول تلقائي
  // بعد تسليم تلقائي (بيعدّ دخول واحد وبيحفظ إجاباتك — من غير سقف)،
  // "blocked" = تسليم يدوي نهائي، "expired" = الوقت خلص.
  const durationMs = exam.durationMin * 60 * 1000;
  let sessionId = null;
  let deadlineMs = Date.now() + durationMs;
  let startedAtMs = Date.now();
  let resumed = false;
  let savedAnswers = {};
  let savedImages = {};
  let savedPickCounts = {};
  let savedViolations = 0;
  let savedHiddenTotalMs = 0;
  let reentryCount = 0;
  let resumedFromAttemptId = null;
  let autoReentered = false;
  try {
    const sess = await getExamSession(session.studentId, examId);
    const decision = decideAutoResume(sess, indexedAttempt, Date.now());
    if (decision.action === "expired") {
      // الوقت خلص والجلسة لسه نشطة — امنع الدخول وعلّم الجلسة مكتملة (best effort)
      try { await updateDoc(doc(db, "examSessions", examSessionId(session.studentId, examId)), { status: "completed" }); } catch { /* تجاهل */ }
      showError("انتهى الوقت — مدة الامتحان ده خلصت ومش هتقدر تدخله تاني.");
      return false;
    }
    if (decision.action === "blocked" || (idxAtStart && decision.action === "none")) {
      // فهرس موجود بس الدخول التلقائي مش مسموح: تسليم يدوي نهائي
      // (الجلسة خلصت أصلًا — decision "none")، أو مشكلة قراءة (fail-closed).
      if (decision.reason === "error") showError("في مشكلة في الاتصال، حدّث الصفحة وحاول تاني.");
      else showError("انت سلّمت الامتحان ده قبل كده، والدخول مرة واحدة بس.");
      return false;
    }
    if (decision.action === "reenter") {
      // دخول تلقائي بعد تسليم تلقائي: نفس الموعد النهائي الأصلي —
      // من غير وقت جديد — وعدّ دخول واحد (من غير سقف). لو كتابة العدّاد
      // فشلت بنمنع الدخول (fail-closed) عشان العدّاد ما يضيعش بصمت.
      const newCount = (sess.reentryCount || 0) + 1;
      try {
        await reenterExamSession(session.studentId, examId, newCount, decision.oldAttemptId);
      } catch {
        showError("في مشكلة في الاتصال، حدّث الصفحة وحاول تاني.");
        return false;
      }
      sessionId = examSessionId(session.studentId, examId);
      deadlineMs = decision.deadlineMs;
      startedAtMs = decision.startedAtMs;
      resumed = true;
      autoReentered = true;
      reentryCount = newCount;
      resumedFromAttemptId = decision.oldAttemptId;
      savedAnswers = decision.savedAnswers;
      savedImages = decision.savedImages;
      savedPickCounts = normalizePickCounts(sess);
      savedViolations = sess.violations || 0;
      savedHiddenTotalMs = sess.hiddenTotalMs || 0;
    } else if (decision.action === "resume") {
      // استكمال: نفس الموعد النهائي من السيرفر — من غير وقت جديد،
      // ومن غير عدّ دخول جديد (ده استكمال جلسة، أو تحديث صفحة
      // أثناء امتحان مستأنف — reentryForAttemptId متسجل خلاص).
      sessionId = examSessionId(session.studentId, examId);
      deadlineMs = decision.deadlineMs;
      startedAtMs = decision.startedAtMs;
      resumed = true;
      reentryCount = decision.reentryCount;
      resumedFromAttemptId = decision.oldAttemptId;
      savedAnswers = decision.savedAnswers;
      savedImages = decision.savedImages;
      savedPickCounts = normalizePickCounts(sess);
      savedViolations = sess.violations || 0;
      savedHiddenTotalMs = sess.hiddenTotalMs || 0;
    } else {
      // "none" (مفيش جلسة نشطة): الجلسة خلصت والمستر عمل إعادة محاولة،
      // أو أول دخول — أنشئ جلسة جديدة بوقت كامل
      const endsAtMs = await createExamSession(session.studentId, examId, durationMs);
      if (endsAtMs != null) {
        sessionId = examSessionId(session.studentId, examId);
        deadlineMs = endsAtMs;
        startedAtMs = Date.now();
      }
      // لو endsAtMs null: إنشاء الجلسة فشل — المؤقت المحلي بديل (اتحذّر في الكونسول جوه createExamSession)
    }
  } catch (e) {
    // قراءة الجلسة نفسها فشلت — المؤقت المحلي بديل (تحذير في الكونسول بس)
    console.warn("تعذّر قراءة جلسة الامتحان — سيتم استخدام المؤقت المحلي", e);
  }

  // v48: دمج النسخة الاحتياطية المحلية فوق إجابات الجلسة (ممكن تكون
  // أحدث لو التبويب اتقتل قبل ما الحفظ يوصل السيرفر)
  if (resumed) savedAnswers = { ...savedAnswers, ...readAnswersLocal(session.studentId, examId) };

  examRun = {
    examId, exam, questions,
    // v42: الإجابات المحفوظة في الجلسة بترجع هنا (استكمال/دخول تلقائي) —
    // ده اللي بيصلّح قيد v41 المعروف (التحديث كان بيرجع الوقت بس من غير إجابات).
    answers: savedAnswers,
    answerImages: savedImages,
    // v48: مخالفات الخروج والخروج التراكمي بيترجعوا من الجلسة —
    // تحديث الصفحة ما بيصفّرش العدّاد ويلغي حد الـ60 ثانية
    violations: savedViolations,
    hiddenTotalMs: savedHiddenTotalMs,
    hiddenSince: null,
    pickingImage: false,
    pickingSince: 0,
    pickCounts: savedPickCounts,
    pasteEvents: resumed ? readPasteLocal(session.studentId, examId) : [], // v69: رصد لزق المقالي
    pickingQid: null,
    imageProcessing: null,
    pickingEndedWhileHidden: false,
    shieldWatchdogId: null,
    hideTimer: null,
    startedAtMs,
    deadline: deadlineMs,
    timerId: null,
    submitted: false,
    sessionId,
    sessionRefreshId: null,
    // v42: عدّاد الدخول التلقائي + المحاولة اللي بنستأنفها (بتتستخدم
    // في submitExam عشان يبدّل المحاولة القديمة بالجديدة)، وعلم
    // keepSessionActive (الجلسة بتفضل نشطة بعد التسليم التلقائي بس
    // لو لسه فيه وقت — شوف submitExam).
    reentryCount,
    resumedFromAttemptId,
    autoReentered,
    keepSessionActive: false
  };

  $("examRunTitle").textContent = exam.title;
  $("examRunMeta").textContent = `${questions.length} سؤال — المجموع ${questions.reduce((s, q) => s + q.marks, 0)} درجة — المدة ${exam.durationMin} دقيقة${resumed ? " — استكمال جلسة سابقة (الوقت بيكمل من حيث وقفت)" : ""}${autoReentered ? ` — دخول تلقائي رقم ${reentryCount}` : ""}`;
  hide($("violationsWarn"));
  renderExamQuestions();
  // v42: رجّع الإجابات المحفوظة على الشاشة (اختياري/نص/صور)، ولو الدخول
  // ده استكمال أو تلقائي ورّي تنبيه «رجعتك للامتحان تلقائيًا».
  if (resumed) {
    restoreSavedAnswers();
    const notice = $("autoResumeNotice");
    if (notice) {
      notice.textContent = autoReentered
        ? `🔄 رجعتك للامتحان تلقائيًا — إجاباتك المحفوظة رجعت، والوقت بيكمل من حيث وقفت (دخول تلقائي رقم ${reentryCount}).`
        : "🔄 رجعتك للامتحان تلقائيًا — إجاباتك المحفوظة رجعت، والوقت بيكمل من حيث وقفت.";
      show(notice);
    }
  } else {
    hide($("autoResumeNotice"));
  }
  showScreen("examScreen");
  writePresence("exam", examId, exam.title);

  // ملء الشاشة إن أمكن
  try { await document.documentElement.requestFullscreen(); } catch { /* مش متاح على كل الأجهزة */ }

  // منع النسخ أثناء الامتحان
  document.body.classList.add("no-copy");
  document.addEventListener("contextmenu", blockCopy);
  document.addEventListener("copy", blockCopy);
  document.addEventListener("visibilitychange", onVisibilityChange);
  const wm = $("examWatermark");
  if (wm && session?.name) {
    const label = session.name;
    wm.innerHTML = Array(12).fill(`<span>${esc(label)}</span>`).join("");
  }

  applyTimerVisibility();
  tickTimer();
  examRun.timerId = setInterval(tickTimer, 1000);
  // v41: إعادة قراءة الجلسة من السيرفر كل 30 ثانية (لو الموعد النهائي اتغير
  // أو الجلسة اتنهت من برّه، المؤقت/التسليم بيتحدث — شوف startSessionRefresh)
  if (sessionId) startSessionRefresh();
  return true;
}

function blockCopy(e) { e.preventDefault(); }

function onVisibilityChange() {
  if (!examRun || examRun.submitted) return;
  if (document.visibilityState === "hidden") {
    // v44: قبل أي حاجة — احفظ اللي اتكتب لحد دلوقتي فورًا على السيرفر
    // (الكاميرا ممكن تقتل التبويب ويرجع يتحدث — الإجابات لازم تكون محفوظة).
    saveExamProgress();
    const decision = decideHiddenEvent({
      pickingImage: examRun.pickingImage, pickingSince: examRun.pickingSince,
      hideTimerActive: !!examRun.hideTimer
    }, Date.now());
    // v44: التصوير شغال (الدرع حالة مش وقت) — لا مهلة 15 ثانية
    // ولا عدّاد تراكمي ولا أي حاجة لحد ما الصورة تتأكد أو تتلغي.
    if (decision === "shielded") return;
    if (decision === "already-timing") return;
    beginHiddenGrace();
  } else if (document.visibilityState === "visible") {
    // v44: لو تدفق التصوير خلص والصفحة كانت لسه مخفية، اقفل الدرع دلوقتي
    // (حدث change/cancel بيوصل والمتصفح لسه مخفي على أندرويد).
    const v = decideVisibleEvent({
      pickingImage: examRun.pickingImage,
      pickingEndedWhileHidden: examRun.pickingEndedWhileHidden,
      hideTimerActive: !!examRun.hideTimer
    });
    if (v.clearShield) {
      examRun.pickingImage = false;
      examRun.pickingEndedWhileHidden = false;
      maybeSubmitAfterPicking();
    }
    // v48: رجعنا ظاهرين والتدفق لسه «شغال» — ممكن يكون المتصفح ما
    // بعتش cancel عند الإلغاء والدرع هيفضل مرفوع 10 دقائق والخروج
    // الحقيقي يعدي محمي. فحص بعد 2.5 ثانية: لو لسه الدرع مرفوع ومفيش
    // صورة بتتعالج، اقفله.
    if (v.scheduleShieldCheck) {
      if (examRun.shieldCheckId) clearTimeout(examRun.shieldCheckId);
      examRun.shieldCheckId = setTimeout(() => {
        if (!examRun || examRun.submitted) return;
        if (document.visibilityState !== "visible") return;
        if (examRun.pickingImage && !examRun.imageProcessing) {
          examRun.pickingImage = false;
          examRun.pickingEndedWhileHidden = false;
          if (examRun.shieldWatchdogId) { clearTimeout(examRun.shieldWatchdogId); examRun.shieldWatchdogId = null; }
          maybeSubmitAfterPicking();
        }
      }, 2500);
    }
    // رجع للشاشة خلال المهلة — نلغي التسليم التلقائي والامتحان يكمل عادي،
    // بس مدة الخروج دي بتتجمع للمجموع التراكمي (من غير وقت الكاميرا —
    // الدرع بيرجع بدري من فوق قبل ما أي مؤقت يبدأ).
    if (v.cancelTimer) {
      clearTimeout(examRun.hideTimer);
      examRun.hideTimer = null;
      if (examRun.hiddenSince) {
        const acc = accumulateHidden(examRun.hiddenTotalMs, examRun.hiddenSince, Date.now());
        examRun.hiddenTotalMs = acc.totalMs;
        examRun.hiddenSince = null;
        saveExamCounters();
        hide($("violationsWarn"));
        // v41: تجاوز 60 ثانية خروج متراكم (من غير وقت الكاميرا) = تسليم تلقائي
        if (acc.shouldSubmit) { submitExam(true, "cumulative-hidden"); return; }
      } else {
        hide($("violationsWarn"));
      }
    }
  }
}

// بداية مهلة الخروج الحقيقي (15 ثانية) — بتتنده من onVisibilityChange
// ومن حارس انتهاء درع التصوير (بعد 10 دقائق في الكاميرا من غير رجوع).
function beginHiddenGrace() {
  if (!examRun || examRun.submitted || examRun.hideTimer) return;
  // v41: كل مرة خروج بتتحسب مخالفة، ومدة الخروج بتتجمع عبر كل المرات
  // (مش 15 ثانية لكل مرة لوحدها) — لو المجموع عدّى 60 ثانية الامتحان بيتسلّم.
  // وقت الكاميرا/المعرض (الدرع) ما بيتجمعش هنا أبدًا — الدرع بيرجع بدري
  // من onVisibilityChange قبل ما نوصل هنا.
  examRun.violations++;
  examRun.hiddenSince = Date.now();
  saveExamCounters();
  const warn = $("violationsWarn");
  warn.textContent = "خرجت من شاشة الامتحان — لو ما رجعتش خلال دقيقة، أو مجموع خروجك عدّى 3 دقايق، هيتم التسليم تلقائيًا منعًا للغش.";
  show(warn);
  examRun.hideTimer = setTimeout(() => {
    if (!examRun || examRun.submitted) return;
    examRun.hideTimer = null;
    submitExam(true);
  }, HIDE_GRACE_MS);
}

// v44: حارس انتهاء درع التصوير — بعد 10 دقائق في الكاميرا من غير رجوع،
// الخروج بيتعامل كخروج حقيقي (مهلة 15 ثانية). بيتجدول مع كل ضغطة 📷
 // وبيتلغي لما التدفق يخلص (endPickingFlow) أو الامتحان ينتهي.
function scheduleShieldWatchdog() {
  if (examRun?.shieldWatchdogId) clearTimeout(examRun.shieldWatchdogId);
  if (!examRun) return;
  examRun.shieldWatchdogId = setTimeout(() => {
    if (!examRun || examRun.submitted) return;
    if (!examRun.pickingImage) return;
    if (document.visibilityState !== "hidden") return;
    if (!shieldWatchdogDue(examRun.pickingSince, Date.now())) return;
    // الدرع خلص والطالب لسه برّه — خروج حقيقي من هنا
    examRun.pickingImage = false;
    examRun.pickingEndedWhileHidden = false;
    beginHiddenGrace();
  }, CAMERA_SHIELD_MAX_MS + 1000);
}

function tickTimer() {
  if (!examRun) return;
  // v41: الوقت المتبقي بيتحسب من موعد نهاية الجلسة على السيرفر
  // (examRun.deadline — من endsAt بتاع الجلسة، أو من المؤقت المحلي
  // كبديل لو الجلسة ما اتعملتش)، مش من وقت بدء محلي.
  const remain = timerRemainingMs(examRun.deadline, Date.now());
  const totalSec = Math.ceil(remain / 1000);
  const mm = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const ss = String(totalSec % 60).padStart(2, "0");
  const timerEl = $("examTimer");
  timerEl.textContent = `${mm}:${ss}`;
  timerEl.classList.toggle("low", totalSec <= 60);
  if (remain <= 0) {
    // v48: الوقت خلص وهو في الكاميرا أو الصورة بتتعالج — ما نسلّمش
    // قبل ما الصورة تتثبت فالمقالي يتحسب فاضي صفر بالغلط. التسليم
    // بيحصل فور انتهاء التدفق (maybeSubmitAfterPicking)، وحارس الدرع
    // (10 دقائق) بيمنع التعليق للأبد.
    if (examRun.pickingImage || examRun.imageProcessing) {
      examRun.submitWhenPickingDone = true;
      return;
    }
    submitExam(true);
  }
}
// v48: تسليم مؤجل لحد ما تدفق التصوير يخلص (انتهاء الوقت أثناء التصوير)
function maybeSubmitAfterPicking() {
  if (!examRun || examRun.submitted) return;
  if (examRun.pickingImage || examRun.imageProcessing) return;
  if (examRun.submitWhenPickingDone || Date.now() >= examRun.deadline) {
    examRun.submitWhenPickingDone = false;
    submitExam(true);
  }
}

// v41: إعادة قراءة الجلسة من السيرفر كل 30 ثانية أثناء الامتحان —
// لو الموعد النهائي اتغير (المستر مدّ الوقت مثلًا) المؤقت بيتحدث،
// ولو الجلسة ما بقتش نشطة (اتنهت من برّه) الامتحان بيتسلّم تلقائيًا.
// أي فشل في القراءة بيتجاهل — المؤقت المحلي بيكمل عادي، والمحاولة
// الجاية بعد 30 ثانية هتحاول تاني. (بيتوقف في stopExamRun)
function startSessionRefresh() {
  if (!examRun?.sessionId) return;
  stopSessionRefresh();
  examRun.sessionRefreshId = setInterval(async () => {
    if (!examRun || examRun.submitted || !examRun.sessionId) return;
    try {
      const sess = await getExamSession(session.studentId, examRun.examId);
      if (!examRun || examRun.submitted) return;
      if (!sess) return; // الجلسة اتمسحت — نكمّل بالمؤقت المحلي
      if (sess.status !== "active") { submitExam(true); return; }
      const endsAtMs = sessionEndsAtMs(sess);
      if (endsAtMs != null && endsAtMs !== examRun.deadline) examRun.deadline = endsAtMs;
    } catch { /* تجاهل — المحاولة الجاية هتحاول تاني */ }
  }, 30000);
}
function stopSessionRefresh() {
  if (examRun?.sessionRefreshId) {
    clearInterval(examRun.sessionRefreshId);
    examRun.sessionRefreshId = null;
  }
}

// إخفاء/إظهار المؤقت أثناء الامتحان — العدّ نفسه شغال دايمًا، ده إخفاء عرض بس
let timerHiddenFallback = false;
function isTimerHidden() {
  try { return localStorage.getItem("hideExamTimer") === "1"; } catch { return timerHiddenFallback; }
}
function setTimerHidden(v) {
  timerHiddenFallback = v;
  try { localStorage.setItem("hideExamTimer", v ? "1" : "0"); } catch { /* تجاهل */ }
}
function applyTimerVisibility() {
  const hidden = isTimerHidden();
  const el = $("examTimer");
  if (el) el.classList.toggle("hidden", hidden);
  const btn = $("timerToggleBtn");
  if (btn) btn.textContent = hidden ? "إظهار المؤقت" : "إخفاء المؤقت";
}
function toggleTimerVisibility() {
  setTimerHidden(!isTimerHidden());
  applyTimerVisibility();
}

function renderExamQuestions() {
  const letters = ["أ", "ب", "ج", "د"];
  $("examQuestions").innerHTML = examRun.questions.map((q, i) => `
    <div class="exam-q">
      <div class="q-head"><span>السؤال ${i + 1}</span><span>${q.marks} درجة</span></div>
      <div class="q-student">👤 ${esc(session?.name || "")}${session?.code ? " — كود: " + esc(session.code) : ""}</div>
      <div class="q-text">${esc(q.text)}</div>
      ${q.imageUrl ? `<img class="question-img" src="${esc(q.imageUrl)}" alt="صورة السؤال">` : ""}
      ${q.type === "mcq"
        ? q.options.map((o, j) => `
          <label class="choice" data-q="${q.id}" data-choice="${j}">
            <input type="radio" name="ans-${q.id}" value="${j}">
            <span>${letters[j]}) ${esc(o)}</span>
          </label>`).join("")
        : `<textarea data-essay="${q.id}" rows="4" placeholder="اكتب إجابتك هنا"></textarea>
           <div class="essay-img-row">
             <label class="btn btn-small">📷 صوّر الحل بالكاميرا 🍎<input type="file" accept="image/*" capture="environment" data-essay-img="${q.id}" hidden></label>
             <label class="btn btn-small btn-ghost">🖼️ اختر صورة من المعرض<input type="file" accept="image/*" data-essay-img="${q.id}" hidden></label>
             <span class="hint">أو اكتب الإجابة نص فوق</span>
             <button class="btn btn-small btn-danger hidden" data-essay-del="${q.id}" type="button">🗑️ امسح الصورة</button>
           </div>
           <div class="hint hidden" data-essay-status="${q.id}"></div>
           <img class="question-img hidden" data-essay-preview="${q.id}" alt="صورة الحل">`}
    </div>`).join("");

  $("examQuestions").querySelectorAll('input[type="radio"]').forEach(r =>
    r.addEventListener("change", () => {
      examRun.answers[r.name.replace("ans-", "")] = parseInt(r.value, 10);
      r.closest(".exam-q").querySelectorAll(".choice").forEach(c =>
        c.classList.toggle("selected", c.dataset.choice === r.value));
      scheduleProgressSave(); // v42: حفظ تدريجي للإجابة في الجلسة
    }));
  $("examQuestions").querySelectorAll("[data-essay]").forEach(t => {
    t.addEventListener("input", () => { examRun.answers[t.dataset.essay] = t.value; scheduleProgressSave(); });
    // v69: رصد لزق نص منسوخ في المقالي — شارة عند المدرس ورسالة
    // فورية حازمة للطالب، من غير منع ولا عقاب تلقائي.
    const notePaste = (text) => {
      if (!examRun || examRun.submitted) return;
      const chars = typeof text === "string" ? text.length : 0;
      const before = (examRun.pasteEvents || []).length;
      examRun.pasteEvents = recordPasteEvent(examRun.pasteEvents, t.dataset.essay, chars,
        examRun.startedAtMs ? (Date.now() - examRun.startedAtMs) / 1000 : null);
      if (examRun.pasteEvents.length !== before) backupAnswersLocal();
      const msg = pasteStudentMessage(chars);
      if (msg) alert(msg); // v69: رسالة فورية للطالب بقرار المستر
    };
    t.addEventListener("paste", (e) => notePaste(e.clipboardData?.getData("text") || ""));
    t.addEventListener("drop", (e) => notePaste(e.dataTransfer?.getData("text") || ""));
  });
  $("examQuestions").querySelectorAll("[data-essay-img]").forEach(inp => {
    // v44: درع التصوير حالة مش وقت — من الضغطة على 📷 لحد ما الصورة
    // تتأكد (أو الإلغاء يتأكد) والصفحة ترجع ظاهرة.
    // v48: الحد بقى لقطات ناجحة لكل سؤال مقالي (مش 5 إجمالي بيتحسبوا
    // بالضغطة) — الإلغاء والفشل وإعادة التصوير المهزوز ما بياكلوش منه
    // إلا لما صورة تتثبت فعلًا.
    const qid = inp.dataset.essayImg;
    const endPickingFlow = () => {
      if (!examRun) return;
      if (examRun.shieldWatchdogId) { clearTimeout(examRun.shieldWatchdogId); examRun.shieldWatchdogId = null; }
      // حدث change/cancel ممكن يوصل والمتصفح لسه مخفي (أندرويد بيسلّم
      // الصورة قبل ما التبويب يرجع ظاهر) — بنعلّم إن التدفق خلص، والدرع
      // بيتقفل لما الصفحة ترجع ظاهرة (onVisibilityChange) مش دلوقتي.
      examRun.pickingEndedWhileHidden = document.visibilityState === "hidden";
      if (!examRun.pickingEndedWhileHidden) {
        examRun.pickingImage = false;
        maybeSubmitAfterPicking();
      }
    };
    inp.addEventListener("click", async (e) => {
      if (!examRun) return;
      if (inp.dataset.bypassSave === "1") { inp.dataset.bypassSave = ""; return; }
      if (!canPickForQuestion(examRun.pickCounts?.[qid])) {
        e.preventDefault();
        alert(`وصلت للحد الأقصى لصور السؤال ده (${MAX_PICKS_PER_QUESTION} صور ناجحة) — امسح الصورة الحالية لو عايز تصوّر غيرها، أو اكتب الإجابة نص.`);
        return;
      }
      // v48: استنى حفظ الإجابات على السيرفر قبل فتح الكاميرا (بمهلة
      // قصيرة عشان فتح منتقي الملفات يفضل جوّه إيماءة المستخدم) —
      // الكاميرا ممكن تقتل التبويب والإجابات لازم تكون وصلت.
      e.preventDefault();
      examRun.pickingImage = true; examRun.pickingSince = Date.now();
      examRun.pickingQid = qid;
      examRun.pickingEndedWhileHidden = false;
      scheduleShieldWatchdog();
      backupAnswersLocal();
      try {
        await Promise.race([
          saveExamProgress(),
          new Promise(r => setTimeout(r, 700))
        ]);
      } catch { /* الحفظ best-effort — الكاميرا تفتح برضه */ }
      if (!examRun || examRun.submitted) return;
      inp.dataset.bypassSave = "1";
      inp.click();
    });
    inp.addEventListener("change", () => {
      // الصورة بتتأكد في handleEssayImage (غير متزامن) — الدرع بيفضل
      // لحد ما الصورة تتثبت أو تفشل
      handleEssayImage(inp, endPickingFlow);
    });
    inp.addEventListener("cancel", endPickingFlow);
  });
  // v41 (W5): مسح صورة حل المقالي — مخرج الطالب لو الصورة طلعت كبيرة
  // أو غلط (من غيره التسليم بيتسدّ من غير حل).
  $("examQuestions").querySelectorAll("[data-essay-del]").forEach(btn => {
    btn.addEventListener("click", () => {
      const qid = btn.dataset.essayDel;
      if (examRun?.answerImages) delete examRun.answerImages[qid];
      const prev = document.querySelector(`[data-essay-preview="${qid}"]`);
      if (prev) { prev.src = ""; hide(prev); }
      const status = document.querySelector(`[data-essay-status="${qid}"]`);
      if (status) { status.textContent = ""; hide(status); }
      hide(btn);
      scheduleProgressSave(); // v42: حدّث الحفظ التدريجي بعد مسح الصورة
      // نفضّي اختيار الملف عشان نفس الصورة تتختار تاني لو حب
      document.querySelectorAll(`[data-essay-img="${qid}"]`).forEach(i => { i.value = ""; });
    });
  });
  // v48: مستمعات التركيز بتتضاف مرة واحدة بس (كانت بتتراكم مع كل دخول)
  if (!window.__tafahaFocusBound) {
    window.__tafahaFocusBound = true;
    window.addEventListener("focus", () => {
      document.body.classList.remove("exam-blur");
    });
    window.addEventListener("blur", () => {
      if (examRun && !examRun.submitted) document.body.classList.add("exam-blur");
    });
  }
}

// v48: ضغط صورة المقالي بسلّم تخفيض لحد هدف ESSAY_IMAGE_TARGET_MAX —
// صورة معقدة ما تفضلش فوق السقف وتمنع التسليم نهائيًا بعد انتهاء الوقت
function compressEssayImage(img) {
  let out = "";
  for (const [maxW, quality] of ESSAY_IMAGE_LADDER) {
    const scale = Math.min(1, maxW / img.width);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    out = canvas.toDataURL("image/jpeg", quality);
    if (out.length <= ESSAY_IMAGE_TARGET_MAX) break;
  }
  return out;
}

function handleEssayImage(inp, onDone) {
  const file = inp.files[0];
  if (!file) { onDone?.(); return; }
  const qid = inp.dataset.essayImg;
  const status = document.querySelector(`[data-essay-status="${qid}"]`);
  const delBtn = document.querySelector(`[data-essay-del="${qid}"]`);
  const prev = document.querySelector(`[data-essay-preview="${qid}"]`);
  if (status) { status.textContent = "جاري تجهيز الصورة…"; show(status); }
  // v48: علم معالجة — التسليم عند انتهاء الوقت بيستنى الصورة تتثبت،
  // ومهلة 30 ثانية عشان فك تشفير معلّق (HEIC مثلًا) ما يعلّقش الدرع
  let settled = false;
  const finish = (fn) => {
    if (settled) return;
    settled = true;
    if (examRun) examRun.imageProcessing = null;
    fn();
    onDone?.();
  };
  if (examRun) {
    examRun.imageProcessing = new Promise((resolve) => {
      setTimeout(() => {
        finish(() => {
          if (status) { status.textContent = "الصورة ما اتقرتش — جرّب تصوّر تاني."; show(status); }
          inp.value = "";
        });
        resolve();
      }, 30000);
    });
  }
  const fail = (msg) => finish(() => {
    if (status) { status.textContent = msg; show(status); }
    inp.value = "";
  });
  const reader = new FileReader();
  reader.onerror = () => fail("الصورة ما اتقرتش — جرّب تاني.");
  reader.onload = () => {
    const img = new Image();
    img.onerror = () => fail("الصورة ما اتقرتش — جرّب تاني (لو الصورة HEIC صوّر بالكاميرا على طول).");
    img.onload = () => finish(() => {
      if (!examRun) return;
      const dataUrl = compressEssayImage(img);
      // v52 (المستر): تنبيه لما مجموع الصور يعدّي سقف 850 ألف حرف
      if (Object.entries(examRun.answerImages || {}).reduce((s, kv) => kv[0] === qid ? s : s + String(kv[1] || "").length, 0) + dataUrl.length > 850000) {
        if (status) { status.textContent = "الصور وصلت للحد الأقصى — امسح صورة قديمة الأول أو صوّر ورقتين مع بعض."; show(status); }
        inp.value = "";
        return;
      }
      examRun.answerImages[qid] = dataUrl;
      // v48: اللقطة بتتحسب ناجحة بس لما الصورة تتثبت فعلًا
      examRun.pickCounts = examRun.pickCounts || {};
      examRun.pickCounts[qid] = (examRun.pickCounts[qid] || 0) + 1;
      saveExamCounters();
      scheduleProgressSave();
      if (prev) { prev.src = dataUrl; show(prev); }
      if (delBtn) show(delBtn);
      if (status) { status.textContent = ""; hide(status); }
    });
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

// ---------- الآلة الحاسبة العلمية ----------
// ---------- آلة حاسبة علمية بأسلوب كاسيو (CalcES) ----------
let calcExpr = "";
let calcAns = 0;
let calcShift = false, calcAlpha = false, calcHyp = false, calcSto = false;
let calcDeg = true, calcFrac = false;
const calcVars = { A: 0, B: 0, C: 0, D: 0, E: 0, F: 0, X: 0, Y: 0, M: 0 };
const alphaMap = { "(-)": "A", "hyp": "C", "sin(": "D", "cos(": "E", "tan(": "F", ")": "X", "S⇔D": "Y" };
const shiftMap = {
  "sin(": "asin(", "cos(": "acos(", "tan(": "atan(",
  "log(": "10^(", "ln(": "e^(", "√(": "∛(", "^2": "^3",
  "x⁻¹": "!", "×": "nPr", "÷": "nCr", "Ans": "%", "EXP": "×10^"
};

function calcShow() {
  $("calcDisplay").textContent = calcExpr || "0";
  $("calcIndShift").textContent = calcShift ? "S" : "";
  $("calcIndAlpha").textContent = calcAlpha ? "A" : "";
  $("calcIndMode").textContent = calcDeg ? "DEG" : "RAD";
  document.querySelectorAll('[data-k="SHIFT"]').forEach(b => b.classList.toggle("on", calcShift));
  document.querySelectorAll('[data-k="ALPHA"]').forEach(b => b.classList.toggle("on", calcAlpha));
}

function calcKey(k) {
  if (calcExpr === "خطأ" && k !== "AC") calcExpr = "";
  if (k === "SHIFT") { calcShift = !calcShift; calcAlpha = false; return calcShow(); }
  if (k === "ALPHA") { calcAlpha = !calcAlpha; calcShift = false; return calcShow(); }
  if (k === "MODE") { calcDeg = !calcDeg; return calcShow(); }
  if (k === "AC") { calcExpr = ""; calcShift = calcAlpha = calcHyp = calcSto = false; return calcShow(); }
  if (k === "DEL") { calcExpr = calcExpr.slice(0, -1); return calcShow(); }
  if (k === "◀" || k === "▶") return calcShow();
  if (k === "hyp") { calcHyp = true; return calcShow(); }
  if (k === "STO") { calcSto = true; calcAlpha = true; return calcShow(); }
  if (k === "RCL") { calcAlpha = true; return calcShow(); }
  if (k === "M+") {
    if (calcAlpha) { /* ALPHA+M+ = M */ }
    else { calcVars.M += calcAns; return calcShow(); }
  }
  if (k === "S⇔D" && !calcAlpha) {
    calcFrac = !calcFrac;
    if (calcFrac && calcExpr && !isNaN(parseFloat(calcExpr))) calcExpr = toFraction(parseFloat(calcExpr));
    else if (!calcFrac && calcExpr.includes("/")) { try { calcExpr = String(calcEval(calcExpr)); } catch {} }
    return calcShow();
  }
  if (calcAlpha) {
    const v = alphaMap[k];
    calcAlpha = false;
    if (v) {
      if (calcSto) { calcVars[v] = calcAns; calcSto = false; }
      else calcExpr += v;
    }
    return calcShow();
  }
  if (calcShift && shiftMap[k]) { k = shiftMap[k]; calcShift = false; }
  if (calcHyp && ["sin(", "cos(", "tan(", "asin(", "acos(", "atan("].includes(k)) {
    k = k.replace("sin(", "sinh(").replace("cos(", "cosh(").replace("tan(", "tanh(")
         .replace("asin(", "asinh(").replace("acos(", "acosh(").replace("atan(", "atanh(");
    calcHyp = false;
  }
  if (k === "CALC") {
    // زي كاسيو: يسأل عن قيمة كل متغير في التعبير وبعدين يحسب
    const vars = [...new Set((calcExpr.match(/(?<![a-zA-Z])[ABCDEFXY](?![a-zA-Z(])/g) || []))];
    for (const v of vars) {
      const val = prompt(`قيمة ${v}؟`, calcVars[v]);
      if (val === null) return calcShow();
      const n = parseFloat(val);
      if (!isNaN(n)) calcVars[v] = n;
    }
    try { calcAns = calcEval(calcExpr); calcExpr = String(calcAns); }
    catch { calcExpr = "خطأ"; }
    return calcShow();
  }
  if (k === "=") {
    try { calcAns = calcEval(calcExpr); calcExpr = String(calcAns); }
    catch { calcExpr = "خطأ"; }
    return calcShow();
  }
  if (k === "EXP") k = "×10^";
  if (k === "x⁻¹") k = "^(-1)";
  calcExpr += k;
  calcShow();
}

function toFraction(x) {
  if (!isFinite(x)) return String(x);
  const sign = x < 0 ? "-" : ""; x = Math.abs(x);
  let n1 = 1, d1 = 0, n2 = 0, d2 = 1, b = x;
  for (let i = 0; i < 20; i++) {
    const a = Math.floor(b);
    [n1, n2] = [a * n1 + n2, n1]; [d1, d2] = [a * d1 + d2, d1];
    if (Math.abs(x - n1 / d1) < 1e-10 || d1 > 10000) break;
    b = 1 / (b - a);
  }
  return d1 === 1 ? sign + n1 : sign + n1 + "/" + d1;
}

function fact(n) {
  if (n < 0 || !Number.isInteger(n)) throw new Error("bad");
  let r = 1; for (let i = 2; i <= n; i++) r *= i; return r;
}
function nPr(n, r) { return fact(n) / fact(n - r); }
function nCr(n, r) { return fact(n) / (fact(r) * fact(n - r)); }

function calcEval(expr) {
  const D = calcDeg ? Math.PI / 180 : 1;
  const helpers = {
    sin: (x) => Math.sin(x * D), cos: (x) => Math.cos(x * D), tan: (x) => Math.tan(x * D),
    asin: (x) => Math.asin(x) / D, acos: (x) => Math.acos(x) / D, atan: (x) => Math.atan(x) / D,
    sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh,
    asinh: Math.asinh, acosh: Math.acosh, atanh: Math.atanh,
    log: Math.log10, ln: Math.log, sqrt: Math.sqrt, cbrt: Math.cbrt, fact, nPr, nCr
  };
  let e = expr
    .replace(/×/g, "*").replace(/÷/g, "/").replace(/−/g, "-")
    .replace(/√\(/g, "sqrt(").replace(/∛\(/g, "cbrt(")
    .replace(/π/g, "(Math.PI)")
    .replace(/Ans/g, "(" + calcAns + ")")
    .replace(/nPr/g, " nPr ").replace(/nCr/g, " nCr ");
  // nPr/nCr كعوامل ثنائية: a nPr b -> nPr(a,b) تقريب بسيط للأرقام
  e = e.replace(/(\d+(?:\.\d+)?)\s*nPr\s*(\d+(?:\.\d+)?)/g, "nPr($1,$2)")
       .replace(/(\d+(?:\.\d+)?)\s*nCr\s*(\d+(?:\.\d+)?)/g, "nCr($1,$2)");
  e = e.replace(/(\d+(?:\.\d+)?)!/g, "fact($1)")
       .replace(/(\d+(?:\.\d+)?)%/g, "($1/100)")
       .replace(/\^/g, "**")
       .replace(/(?<![a-zA-Z])e(?![a-zA-Z])/g, "(Math.E)")
       .replace(/(?<![a-zA-Z])[ABCDEFXYM](?![a-zA-Z(])/g, (v) => "(" + calcVars[v] + ")");
  // ضرب ضمني
  e = e.replace(/(\d|\))\s*(\()/g, "$1*$2")
       .replace(/(\))\s*(\d)/g, "$1*$2")
       .replace(/(\d)\s*(sin|cos|tan|asin|acos|atan|sinh|cosh|tanh|asinh|acosh|atanh|log|ln|sqrt|cbrt)/g, "$1*$2")
       .replace(/(\d)\s*(Math\.PI|Math\.E)/g, "$1*$2");
  if (!/^[0-9+\-*/().,\sMathPIElogsqrtcbrtfactnPrnCrsinhcoshtan]*$/.test(e)) throw new Error("bad");
  const names = Object.keys(helpers);
  const val = Function(...names, '"use strict"; return (' + e + ')')(...names.map(n => helpers[n]));
  if (typeof val !== "number" || !isFinite(val)) throw new Error("bad");
  return Math.round(val * 1e10) / 1e10;
}

function solveEquation() {
  const type = $("eqType").value;
  const a = parseFloat($("eqA").value), b = parseFloat($("eqB").value), c = parseFloat($("eqC").value);
  const out = $("eqResult");
  const fmt = (n) => Math.round(n * 1e10) / 1e10;
  if (type === "lin") {
    if (isNaN(a) || isNaN(b)) { out.textContent = "اكتب a و b"; return; }
    if (a === 0) { out.textContent = b === 0 ? "حلول لا نهائية" : "لا يوجد حل"; return; }
    out.textContent = "x = " + fmt(-b / a);
    return;
  }
  if (type === "sys3") {
    const m = [];
    for (let r = 1; r <= 3; r++) {
      const row = [1, 2, 3, 4].map(cc => parseFloat($("s" + r + cc).value));
      if (row.some(isNaN)) { out.textContent = "اكتب معاملات المعادلات الثلاثة كاملة"; return; }
      m.push(row);
    }
    // حذف جاوس
    for (let col = 0; col < 3; col++) {
      let piv = col;
      for (let r = col + 1; r < 3; r++) if (Math.abs(m[r][col]) > Math.abs(m[piv][col])) piv = r;
      if (Math.abs(m[piv][col]) < 1e-12) { out.textContent = "لا يوجد حل وحيد (النظام غير قابل للحل)"; return; }
      [m[col], m[piv]] = [m[piv], m[col]];
      for (let r = col + 1; r < 3; r++) {
        const f = m[r][col] / m[col][col];
        for (let cc = col; cc < 4; cc++) m[r][cc] -= f * m[col][cc];
      }
    }
    const sol = [0, 0, 0];
    for (let r = 2; r >= 0; r--) {
      let sum = m[r][3];
      for (let cc = r + 1; cc < 3; cc++) sum -= m[r][cc] * sol[cc];
      sol[r] = sum / m[r][r];
    }
    out.textContent = `x = ${fmt(sol[0])} ، y = ${fmt(sol[1])} ، z = ${fmt(sol[2])}`;
    return;
  }
  if (isNaN(a) || isNaN(b) || isNaN(c)) { out.textContent = "اكتب a و b و c"; return; }
  if (a === 0) { out.textContent = b === 0 ? "لا يوجد حل" : "x = " + fmt(-c / b); return; }
  const D = b * b - 4 * a * c;
  if (D < 0) { out.textContent = "لا توجد حلول حقيقية (المميز سالب)"; return; }
  const x1 = (-b + Math.sqrt(D)) / (2 * a), x2 = (-b - Math.sqrt(D)) / (2 * a);
  out.textContent = D === 0 ? "x = " + fmt(x1) : `x₁ = ${fmt(x1)} ، x₂ = ${fmt(x2)}`;
}
function stopExamRun() {
  if (examRun?.timerId) clearInterval(examRun.timerId);
  if (examRun?.hideTimer) clearTimeout(examRun.hideTimer);
  if (examRun?.shieldWatchdogId) clearTimeout(examRun.shieldWatchdogId);
  if (examRun?.shieldCheckId) clearTimeout(examRun.shieldCheckId);
  if (progressSaveTimer) { clearTimeout(progressSaveTimer); progressSaveTimer = null; }
  stopSessionRefresh();
  // v41: الجلسة بتتعلّم «مكتملة» بس لو الامتحان اتسلّم فعلًا —
  // الخروج من الحساب من غير تسليم (logout) بيسيب الجلسة نشطة عشان
  // الطالب يقدر يكمّل بنفس الموعد النهائي لما يدخل تاني.
  // (best effort — فهرس المحاولات هو الحاجز الحقيقي ضد التسليم التاني)
  // v42: بعد تسليم تلقائي ولسه فيه وقت متبقي (keepSessionActive)، الجلسة
  // بتفضل «نشطة» عمدًا — عشان الدخول التلقائي يلاقيها ويرجع الطالب
  // يكمل بنفس الموعد النهائي. التسليم اليدوي أو انتهاء الوقت بيكملها عادي.
  if (examRun?.submitted && examRun?.sessionId && db && !examRun.keepSessionActive) {
    const sid = examRun.sessionId;
    updateDoc(doc(db, "examSessions", sid), { status: "completed" }).catch(() => {});
  }
  examRun = null;
  document.body.classList.remove("no-copy");
  document.removeEventListener("contextmenu", blockCopy);
  document.removeEventListener("copy", blockCopy);
  document.removeEventListener("visibilitychange", onVisibilityChange);
  const wm = $("examWatermark"); if (wm) wm.innerHTML = "";
  document.body.classList.remove("exam-blur");
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  // رجوع الحضور لـ«فاتح الموقع» بعد انتهاء الامتحان (مش أثناء الخروج — المؤقت بيكون وقف)
  if (presenceTimer) writePresence("online");
}

// v48: إعادة ضغط صورة موجودة بسلّم المقالي (لإنقاذ تسليم متعثر)
function recompressDataUrl(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => { try { resolve(compressEssayImage(img)); } catch (e) { reject(e); } };
    img.onerror = reject;
    img.src = dataUrl;
  });
}

async function submitExam(auto, reason) {
  if (!examRun || examRun.submitted) return;
  if (!auto) {
    // v48: تأكيد بيوري عدد الأسئلة اللي ما اتجاوبتش
    const missing = unansweredCount(examRun.questions || [], examRun.answers || {}, examRun.answerImages || {});
    const msg = missing > 0
      ? `لسه فيه ${missing} سؤال ما جاوبتش عليهم. متأكد إنك عايز تسلّم الامتحان؟ مش هتقدر تدخله تاني.`
      : "متأكد إنك عايز تسلّم الامتحان؟ مش هتقدر تدخله تاني.";
    if (!confirm(msg)) return;
  }
  // v48: صورة لسه بتتعالج — استناها تتثبت (بمهلة) قبل التسليم عشان
  // المقالي ما يتحسبش فاضي صفر
  if (examRun.imageProcessing) {
    await Promise.race([examRun.imageProcessing, new Promise(r => setTimeout(r, 5000))]);
    if (!examRun || examRun.submitted) return;
  }
  examRun.submitted = true;
  if (examRun.hideTimer) { clearTimeout(examRun.hideTimer); examRun.hideTimer = null; }
  // v42: التسليم التلقائي (فقدان تركيز/مهلة/انتهاء وقت) بيتعلم autoSubmitted
  // وبيسيب الجلسة نشطة لو لسه فيه وقت متبقي —
  // عشان الطالب يرجع يكمل تلقائيًا من غير المستر. التسليم اليدوي نهائي.
  const isAutoSubmit = auto === true;
  examRun.keepSessionActive = isAutoSubmit && Date.now() < examRun.deadline;
  // هيرجع تلقائيًا بعد التسليم ده؟ (بيتقرأ بعد stopExamRun — وexamRun
  // بيبقى null وقتها — فبنحفظها هنا.)
  const willAutoReenter = isAutoSubmit && examRun.keepSessionActive;
  const { examId, exam, questions, answers } = examRun;
  // v41: عدد مخالفات الخروج ومجموع وقت الخروج — بيتسجلوا في مستند المحاولة
  // (المدرس بيشوفهم في النتائج) حتى لو التسليم حصل من جهاز تاني بعد كده.
  const violations = examRun.violations || 0;
  const hiddenTotalMs = examRun.hiddenTotalMs || 0;
  // رسالة سبب التسليم التلقائي (بتظهر بعد ما النتيجة تظهر — شوف آخر التسليم)
  let studentFastWarning = ""; // v69: رسالة الإنهاء السريع للطالب بعد التسليم النهائي
  const noteSubmitReason = () => {
    if (reason === "cumulative-hidden") showError("تجاوزت مدة الخروج المسموحة (3 دقايق) — تم تسليم الامتحان تلقائيًا.");
  };

  // v41: درجة الاختياري ما بتتحسبش هنا خالص — مستندات الأسئلة مفيهاش correctIndex
  // من بعد المزامنة، والتصحيح بيتم بعد إنشاء المحاولة والفهرس، من answerKeys/{examId} (تحت).
  // لحد ما التصحيح يتم، الدرجات null والحالة 'submitted'.
  let mcqScore = null, finalScore = null, mcqCorrect = {};
  const totalMarks = questions.reduce((s, q) => s + q.marks, 0);

  let attemptId = null; // بيتملى بعد ما مستند المحاولة يتعمل فعلًا في Firestore
  try {
    let answerImages = examRun.answerImages || {};
    if (JSON.stringify(answerImages).length > 850000) {
      // v48: إعادة ضغط أقوى لكل الصور بدل رفض التسليم نهائيًا (كان
      // بيعلّق الطالب بعد انتهاء الوقت من غير مخرج)
      const recompressed = {};
      for (const [qid, url] of Object.entries(answerImages)) {
        recompressed[qid] = await recompressDataUrl(url).catch(() => url);
      }
      if (JSON.stringify(recompressed).length <= 850000) {
        answerImages = recompressed;
        examRun.answerImages = recompressed;
      } else {
        examRun.submitted = false;
        showSubmitErrorThrottled("صور الحل كبيرة أوي حتى بعد الضغط — امسح صورة سؤال وصوّرها من مسافة أقرب، أو اكتب الإجابة نص، وحاول تاني. إجاباتك محفوظة.");
        return;
      }
    }
    // v43 — شفاء ذاتي أخير قبل التسليم: أكّد ربط الـuid (ممكن يكون
    // اتغير بعد بدء الامتحان — متصفح جديد / مسح بيانات). لو الربط
    // فشل، بنوقف التسليم من غير ما نوقف الامتحان — إجابات الطالب لسه
    // في الذاكرة، والمؤقت (بعد انتهاء الوقت) هيحاول تاني كل ثانية،
    // فالربط لو اتصلّح التسليم بينجح من نفسه.
    if (!(await ensureUidLink(currentUid(), session.studentId, session.classId))) {
      examRun.submitted = false;
      showSubmitErrorThrottled("تعذّر تأكيد ربط حسابك — حدّث الصفحة وحاول تاني، وإجاباتك محفوظة.");
      return;
    }
    // منع التسليم المكرر: لو الطالب سلّم الامتحان ده قبل كده (محاولة مش reset)
    // ما نعملش محاولة جديدة — إلا لو دي محاولة مستأنفة تلقائيًا:
    // المحاولة المستبدَلة (superseded) ما بتمنعش، والمحاولة المفهرسة
    // اللي دخلنا بيها (examRun.resumedFromAttemptId) ما بتمنعش —
    // دي بالذات اللي التسليم ده بيبدّلها (v42).
    const dupSnap = await getDocs(query(collection(db, "attempts"),
      where("uid", "==", currentUid()), where("examId", "==", examId)));
    const dupDoc = dupSnap.docs.find(d => {
      const st = d.data().status;
      return st !== "reset" && st !== "superseded" && d.id !== examRun.resumedFromAttemptId;
    });
    if (dupDoc) {
      stopExamRun();
      showError("انت سلّمت الامتحان ده قبل كده.");
      await showResult(dupDoc.id);
      return;
    }
    // نفس الحاجز مربوط بالطالب نفسه (studentId) — بيمنع التسليم التاني من جهاز/متصفح مختلف
    // لو قراءة الفهرس فشلت (fail-closed): نوقف التسليم من غير ما نعمل المحاولة،
    // ونسيب الامتحان شغال (من غير stopExamRun) عشان الطالب يدوس تسليم تاني.
    // v42: لو الفهرس بيشاور على المحاولة اللي دخلنا بيها (تسليم تلقائي
    // سابق ولسه وقتها شغال)، ده تسليم استئناف — بنكمّل، والمحاولة
    // القديمة هتتبدل بالجديدة بعد إنشائها (تحت).
    let idxData = null;
    let reentryOldAttemptId = null;
    try { idxData = await getAttemptIndex(session.studentId, examId); }
    catch {
      examRun.submitted = false;
      showError("في مشكلة في الاتصال، حدّث الصفحة وحاول تاني.");
      return;
    }
    // v43 — بوابة التسليم الوحيدة (submitMayProceed): الفهرس موجود =
    // الطالب سلّم، إلا لو الفهرس بيشاور على المحاولة اللي بنستأنفها
    // (تسليم تلقائي سابق ولسه وقتها شغال) — والمحاولة اليدوية بتمنع
    // أي تسليم جديد. القواعد في Firestore هي الحارس الحقيقي ورا ده،
    // والبوابة دي للرسالة الواضحة قبل ما نوصل لرفض القواعد.
    let indexedAttempt = null;
    if (idxData?.attemptId) {
      try {
        const s = await getDoc(doc(db, "attempts", idxData.attemptId));
        if (s.exists()) indexedAttempt = { id: s.id, ...s.data() };
      } catch { /* القراءة فشلت — القواعد هتمنع التسليم لو كان مرفوضًا */ }
    }
    const gate = submitMayProceed({
      uidLinkOk: true, // اتأكد فوق بـ ensureUidLink قبل أي كتابة
      index: idxData,
      resumedFromAttemptId: examRun.resumedFromAttemptId || null,
      indexedAttempt
    });
    if (!gate.proceed) {
      stopExamRun();
      showError("انت سلّمت الامتحان ده قبل كده.");
      if (idxData?.attemptId) { try { await showResult(idxData.attemptId); } catch { /* النتيجة اتسلمت من جهاز تاني */ } }
      return;
    }
    if (idxData) reentryOldAttemptId = idxData.attemptId;
    // v41 — إعادة التحقق قبل التسليم: الامتحان لازم يكون لسه منشور،
    // وجلسة الامتحان لازم تكون نشطة (إلا لو المستر عمل «إعادة المحاولة»
    // فالفهرس فاضي — اتأكدنا منه فوق — أو الجلسة أصلًا ما اتعملتش
    // فالامتحان شغال بالمؤقت المحلي كبديل).
    // لو الامتحان اتقفل (أو وقت الجلسة خلص): بنوقف المؤقت ونسيب الامتحان
    // مفتوح — الطالب يقدر يسلّم يدويًا لو المستر نشره تاني، وإجاباته ما بتضيعش.
    // لو قراءة الامتحان فشلت (شبكة): بنمنع التسليم دلوقتي من غير ما نوقف
    // المؤقت — المحاولة التلقائية الجاية (كل ثانية بعد انتهاء الوقت)
    // أو دوسة التسليم اليدوية هتحاول تاني.
    let examNow = null;
    try {
      const es = await getDoc(doc(db, "exams", examId));
      examNow = es.exists() ? es.data() : null;
    } catch {
      examRun.submitted = false;
      showError("في مشكلة في الاتصال، حدّث الصفحة وحاول تاني.");
      return;
    }
    if (!examNow || examNow.status !== "published") {
      // v48: الامتحان اتقفل وهو جوّه — المؤقت بيفضل شغال (ما بيقفش
      // ويعلّقه)، وإجاباته محفوظة تدريجيًا، ويقدر يخرج لصفحته من غير
      // تسليم بدل ما يفضل محبوس في الشاشة. لو المستر نشره تاني يقدر
      // يسلّم اللي حلّه.
      examRun.submitted = false;
      backupAnswersLocal();
      saveExamProgress();
      showError("الامتحان اتقفل من المستر ومش هينفع يتسلم دلوقتي — إجاباتك محفوظة. لو نشره تاني دوس «تسليم الامتحان»، أو ارجع لصفحتك من زر الخروج فوق.");
      const exitBtn = $("examExitBtn");
      if (exitBtn) show(exitBtn);
      return;
    }
    // جلسة الامتحان: لازم تكون نشطة، إلا لو المستر عمل «إعادة المحاولة»
    // (الفهرس فاضي — اتأكدنا منه فوق). الفحص ده بيشتغل بس لو المحاولة دي
    // ماشية على جلسة فعلًا (examRun.sessionId)؛ لو الجلسة ما اتعملتش
    // (المؤقت المحلي كبديل — مثلًا بعد «إعادة المحاولة» والكتابة فوق
    // الجلسة القديمة اترفضت من القواعد) بنتخطى الفحص — الجلسة القديمة
    // بتاعة محاولة سابقة ما ينفعش تمنع تسليم محاولة جديدة مشروعة.
    // لو قراءة الجلسة فشلت بنكمّل مع تحذير في الكونسول — فهرس المحاولات
    // هو الحاجز الحقيقي ضد التسليم التاني.
    let sess = null, sessReadFailed = false;
    if (examRun.sessionId) {
      try { sess = await getExamSession(session.studentId, examId); }
      catch (e) { sessReadFailed = true; console.warn("تعذّر قراءة جلسة الامتحان أثناء التسليم — سيتم إكمال التسليم", e); }
    }
    if (!sessReadFailed && sess && sess.status !== "active") {
      const endsAtMs = sessionEndsAtMs(sess);
      if (endsAtMs != null && endsAtMs <= Date.now()) {
        // الجلسة خلصت فعلًا (وقتها انتهى) — امنع التسليم المتأخر
        examRun.submitted = false;
        if (examRun.timerId) { clearInterval(examRun.timerId); examRun.timerId = null; }
        showError("انتهى الوقت — مدة الامتحان خلصت ومش هينفع يتسلم.");
        return;
      }
      // غير كده: الجلسة خلصت بس الفهرس فاضي = «إعادة المحاولة» من المستر — نكمّل التسليم
    }
    // المقالي الفاضي تمامًا (لا نص ولا صورة) بيتصحح صفر مباشرة ومبيستناش تصحيح المستر
    const essayGrades = {};
    let pendingEssays = 0;
    for (const q of questions) {
      if (q.type !== "essay") continue;
      const txt = answers[q.id];
      const hasText = typeof txt === "string" && txt.trim() !== "";
      const hasImage = !!answerImages[q.id];
      if (!hasText && !hasImage) essayGrades[q.id] = 0;
      else pendingEssays++;
    }
    const allEssaysGraded = pendingEssays === 0;
    const essayScore = questions.filter(q => q.type === "essay").reduce((sum, q) => sum + (essayGrades[q.id] || 0), 0);
    // الدرجات النهائية بتتكتب null في المحاولة لحد ما تتقرأ مفاتيح الإجابات بعد إنشاء الفهرس (تحت)
    // مدة الامتحان: وقت البدء والمدة بالثواني (لو وقت البدء مش متاح تتساب فاضية)
    const startedAtMs = examRun.startedAtMs || null;
    const durationSec = startedAtMs ? Math.max(0, Math.round((Date.now() - startedAtMs) / 1000)) : null;
    // v69: تنبيهات المدرس — أحداث لزق المقالي + علم الإنهاء السريع
    // المشبوه (أقل من 20% من المدة في امتحان 20 دقيقة+ مع إجابة 80%+).
    const answeredCount = questions.filter(q => q.type === "mcq"
      ? answers[q.id] !== undefined && answers[q.id] !== null
      : (typeof answers[q.id] === "string" && answers[q.id].trim() !== "") || !!answerImages[q.id]).length;
    const answeredRatio = questions.length ? answeredCount / questions.length : 0;
    const examDurationMin = exam.durationMin || null;
    const fastFinishSuspect = isFastFinishSuspect(durationSec, examDurationMin, answeredRatio);
    if (fastFinishSuspect && !willAutoReenter) studentFastWarning = fastStudentMessage(durationSec, examDurationMin);
    const { deviceUA, deviceName } = await getDeviceInfo();
    const ref = await addDoc(collection(db, "attempts"), {
      examId, studentId: session.studentId, studentName: session.name,
      uid: currentUid(),
      answers, answerImages, mcqScore: null, mcqCorrect: {},
      essayGrades,
      finalScore: null,
      status: "submitted",
      // v42: تسليم تلقائي (فقدان تركيز/مهلة) ولا يدوي؟ اليدوي نهائي،
      // والتلقائي بيسمح بالدخول التلقائي من غير سقف طول ما الوقت شغال
      // والطالب مداسش «تسليم» بنفسه.
      autoSubmitted: isAutoSubmit,
      // v42: عدّاد الدخول التلقائي اللي وصلت له المحاولة دي + المحاولة
      // اللي اتبدلت بيها — للمدرس في النتائج (شارة «استكمال تلقائي ×N»).
      reentryCount: examRun.reentryCount || 0,
      ...(reentryOldAttemptId ? { resumedFrom: reentryOldAttemptId } : {}),
      // v41: مخالفات الخروج من شاشة الامتحان (للمدرس في النتائج)
      violations, hiddenTotalMs,
      pasteEvents: examRun.pasteEvents || [], // v69: للمدرس بس
      examDurationMin, answeredRatio, fastFinishSuspect,
      startedAt: startedAtMs ? new Date(startedAtMs) : null,
      durationSec,
      deviceUA, deviceName,
      submittedAt: serverTimestamp()
    });
    attemptId = ref.id;
    clearAnswersLocal(session.studentId, examId);

    // فهرس المحاولات: تسجيل إن الطالب ده سلّم الامتحان ده (مربوط بالطالب مش بالمتصفح)
    // مهم من v28: قواعد Firestore v5 بتمنع أي محاولة جديدة لو الفهرس موجود، فكتابة الفهرس
    // بتتحاول تاني مرة لو فشلت (لسه best-effort بعدها — التسليم نفسه نجح والتسليم مقفول)
    const indexRef = doc(db, "attemptIndex", attemptIndexId(session.studentId, examId));
    const indexData = {
      studentId: session.studentId, examId, attemptId: ref.id,
      submittedAt: serverTimestamp()
    };
    try { await setDoc(indexRef, indexData); }
    catch { try { await setDoc(indexRef, indexData); } catch { /* التسليم نفسه نجح — الفهرس مش شرط */ } }

    // v42 — تسليم استئناف: بعد ما الفهرس اتنقل للمحاولة الجديدة،
    // المحاولة القديمة (تسليم تلقائي سابق) بتتعلم «superseded» —
    // بتختفي من طابور التصحيح (buildPendingEssays) عشان ما يتصححش
    // إجابات اتبدلت. best-effort: لو فشلت، المحاولة القديمة بتفضل
    // «submitted» بس الفهرس خلاص بيشاور على الجديدة.
    if (reentryOldAttemptId) {
      try {
        await updateDoc(doc(db, "attempts", reentryOldAttemptId), { status: "superseded" });
      } catch (e) { console.warn("تعذّر تعليم المحاولة القديمة كمستبدَلة", e); }
      // تنبيه التصحيح القديم (watchFeed) بيتلغي هو كمان عشان فحص
      // التنبيه الدوري ما ينبهش المستر على إجابات اتبدلت — بس قواعد
      // v8 بتسمح بالحذف للمدرس/الأتمتة بس، فالطالب هنا هيترفض بصمت
      // (الطابور نفسه بيستثني المستبدَلة — شوف buildPendingEssays).
      try { await deleteDoc(doc(db, "watchFeed", reentryOldAttemptId)); } catch { /* تجاهل */ }
    }

    // v41 — تصحيح الاختياري (بعد إنشاء المحاولة والفهرس — الترتيب إلزامي):
    // قراءة answerKeys/{examId} مسموحة للطالب بس لو فهرس المحاولة موجود (قواعد v7)،
    // فالتصحيح بيحصل هنا مش قبل التسليم. القراءة بتتحاول مرتين.
    // لو فشلت برضه: الدرجات بتفضل null والحالة 'submitted' — من غير أي درجة مفبركة —
    // والمستر يصححها من زر «إعادة حساب الدرجة» في النتائج.
    let gradingFailed = false;
    try {
      const keyMap = await readAnswerKeyWithRetry(examId);
      assertKeyComplete(questions, keyMap); // امتحان ما اتزامنش = ما نحسبش درجة غلط
      const graded = computeMcq(questions, answers, keyMap);
      mcqScore = graded.mcqScore;
      mcqCorrect = graded.mcqCorrect;
      finalScore = mcqScore + essayScore;
      // v61: الدرجة وخريطة صح/غلط والحالة في تحديث واحد. قبل كده
      // الخريطة كانت تحديثًا منفصلًا بعد قلب الحالة لـ graded، وقواعد
      // Firestore بتسمح بتحديث الطالب بس طول ما الحالة submitted —
      // فالتحديث التاني كان بيترفض بصمت كل ما المقالي يبقى مصحح
      // (فاضي/صفر) عند التسليم، وتفضل الخريطة {} والأسئلة تظهر
      // «لسه ما اتحسبتش» رغم إن الدرجة نهائية. لو التحديث الواحد
      // فشل، الدرجات بتفضل null والمستر يعيد الحساب من النتائج.
      await updateDoc(doc(db, "attempts", ref.id), {
        mcqScore, mcqCorrect, finalScore,
        status: allEssaysGraded ? "graded" : "submitted",
        gradedAt: serverTimestamp()
      });
    } catch {
      gradingFailed = true;
    }

    // تنبيه تصحيح المقالي (watchFeed) — بيقراه فحص التنبيه الدوري
    if (pendingEssays > 0) {
      try {
        await setDoc(doc(db, "watchFeed", ref.id), {
          attemptId: ref.id, examId, examTitle: exam.title,
          studentId: session.studentId, studentName: session.name,
          pendingEssays,
          createdAt: serverTimestamp()
        });
      } catch { /* التسليم نفسه نجح — التنبيه مش شرط */ }
    }

    // إشعار انتهاء الامتحان للطالب وولي الأمر (best-effort — التسليم نفسه نجح خلاص)
    try {
      // v66: تسليم تلقائي وهيرجع يكمل — مفيش درجة في الإشعار قبل التسليم النهائي
      const gradeLine = willAutoReenter
        ? " الامتحان اتقفل تلقائيًا وهيكمل من نفس الوقت المتبقي."
        : gradingFailed
        ? " حصلت مشكلة في حساب درجة الاختياري، والمستر هيراجعها."
        : pendingEssays > 0
          ? " الدرجة النهائية هتظهر بعد تصحيح الأسئلة المقالية."
          : ` الدرجة: ${finalScore} من ${totalMarks}.`;
      await notifyStudentAndParent({ id: session.studentId, name: session.name }, "exam_ended",
        `«${session.name}» سلّم امتحان «${exam.title}».${gradeLine}`,
        auth.currentUser?.uid || session.uid || null);
    } catch { /* التسليم نجح — الإشعار مش شرط */ }

    // طابور إشعارات الموبايل: الدرجة ظهرت (تصحيح تلقائي كامل عند التسليم)
    // — بس لو التصحيح نجح فعلًا؛ لو فشل، الإشعار بيتبعت بعد ما المستر يعيد الحساب
    if (allEssaysGraded && !gradingFailed && !willAutoReenter) { // v66: إشعار الدرجة بعد التسليم النهائي بس
      try {
        await addDoc(collection(db, "notifyQueue"), {
          type: "grade", examId, studentId: session.studentId,
          examTitle: exam.title, finalScore, totalMarks,
          sent: false, createdAt: serverTimestamp()
        });
      } catch { /* تجاهل */ }
    }

    stopExamRun();
    // v66: هيرجع للامتحان تلقائيًا — شاشة انتظار بس، من غير نتيجة ولا حل
    if (willAutoReenter) showAutoReentryWaiting(exam.title);
    else await showResult(ref.id);
    if (studentFastWarning) showError(studentFastWarning);
    noteSubmitReason();
    // v42: تسليم تلقائي ولسه فيه وقت متبقي —
    // عدّ تنازلي 5 ثواني على شاشة النتيجة وبعدين دخول تلقائي للامتحان.
    if (willAutoReenter) scheduleAutoReentry(examId);
  } catch (e) {
    if (!attemptId) {
      // المحاولة لسه ما اتعملتش في Firestore — افتح التسليم تاني عشان الطالب يحاول
      if (examRun) examRun.submitted = false;
      // v43: الرسالة بتتخنق (10 ثواني) — المؤقت بعد انتهاء الوقت
      // بيحاول التسليم كل ثانية، ومن غير الخنق الشاشة بتتغرق.
      showSubmitErrorThrottled("حصلت مشكلة أثناء التسليم: " + e.message);
    } else {
      // المحاولة اتسجلت فعلًا — ممنوع نفتح التسليم تاني (ده كان بيسبب محاولات مكررة)
      try { stopExamRun(); if (willAutoReenter) showAutoReentryWaiting(exam.title); else await showResult(attemptId); if (studentFastWarning) showError(studentFastWarning); noteSubmitReason(); if (willAutoReenter) scheduleAutoReentry(examId); }
      catch { showError("تم تسليم الامتحان. لو النتيجة ما ظهرتش، ارجع لقائمة الامتحانات وهتلاقيها هناك."); }
    }
  }
}

// ============================================================
// النتيجة ومراجعة الإجابات
// ============================================================
// استخراج معرّف فيديو YouTube من رابط (watch / youtu.be / shorts / embed) — يرجع "" لو مش YouTube
function youtubeVideoId(url) {
  const m = String(url || "").match(/(?:youtube\.com\/(?:watch\?[^#]*v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{6,})/);
  return m ? m[1] : "";
}

// v66: شاشة انتظار إعادة الدخول — من غير درجة ولا إجابات تفصيلية ولا
// صور/فيديو حل ولا طباعة، طول ما الطالب هيرجع يكمل الامتحان تلقائيًا.
function showAutoReentryWaiting(examTitle) {
  $("resultTitle").textContent = "«" + (examTitle || "الامتحان") + "»";
  $("resultBody").innerHTML = `
    <div class="score-big">⏳</div>
    <p class="score-comment">الامتحان اتقفل تلقائيًا — هترجع تكمله</p>
    <p class="hint">إجاباتك محفوظة والوقت المتبقي زي ما هو. النتيجة هتظهر بعد التسليم النهائي أو انتهاء الوقت واكتمال التصحيح.</p>`;
  $("toggleDetailedBtn").classList.add("hidden");
  $("printQuestionsBtn").classList.add("hidden");
  $("printAnswersBtn").classList.add("hidden");
  lastResultPrint = null;
  showScreen("resultScreen");
}

// v66: المحاولة دي تسليم تلقائي ولسه قابلة للاستئناف (جلسة نشطة ووقت
// متبقي وامتحان منشور)؟ لو أيوه ممنوع عرض أي نتيجة/حل — حتى لو الطالب
// وصل لشاشة النتيجة من قائمة الامتحانات أو تقريره الأسبوعي بعد إلغاء
// إعادة الدخول. فشل قراءة الجلسة/الامتحان = ممنوع برضه (fail-closed).
async function attemptStillResumable(attempt) {
  if (!attempt || attempt.autoSubmitted !== true) return false;
  if (attempt.status === "reset" || attempt.status === "superseded") return false;
  try {
    const [examSnap, sess] = await Promise.all([
      getDoc(doc(db, "exams", attempt.examId)),
      getExamSession(session.studentId, attempt.examId)
    ]);
    if (!examSnap.exists() || examSnap.data().status !== "published") return false;
    if (!sess || sess.status !== "active") return false;
    const endsAtMs = sessionEndsAtMs(sess);
    return endsAtMs != null && endsAtMs > Date.now();
  } catch { return true; }
}

async function showResult(attemptId) {
  const snap = await getDoc(doc(db, "attempts", attemptId));
  if (!snap.exists()) return;
  const attempt = snap.data();
  // v66: تسليم تلقائي ولسه هيرجع يكمل — انتظار وإعادة دخول بس
  if (await attemptStillResumable(attempt)) {
    let title = "الامتحان";
    try { const es = await getDoc(doc(db, "exams", attempt.examId)); if (es.exists()) title = es.data().title || title; } catch { /* العنوان مش شرط */ }
    showAutoReentryWaiting(title);
    if (!suppressAutoResume) scheduleAutoReentry(attempt.examId);
    return;
  }
  let examSnap, questions;
  try {
    [examSnap, questions] = await Promise.all([
      getDoc(doc(db, "exams", attempt.examId)),
      getQuestions(attempt.examId)
    ]);
  } catch {
    // v59: امتحان قديم اتقفل وقواعد v17 لسه ما اتنشرتش — رسالة واضحة
    // بدل ما الزرار يبقى ميت من غير أي رد فعل.
    alert("مش قادر أفتح نتيجة الامتحان ده دلوقتي — حدّث الصفحة وحاول تاني، ولو فضلت كده بلّغ المستر.");
    return;
  }
  const exam = examSnap.exists() ? examSnap.data() : { title: "الامتحان" };
  const totalMarks = questions.reduce((s, q) => s + q.marks, 0);
  const letters = ["أ", "ب", "ج", "د"];

  $("resultTitle").textContent = "نتيجتك في «" + exam.title + "»";
  // v57: النهائية مش بالحالة بس — لو فيه أي سؤال مقالي من غير درجة
  // (محاولة اتقفلت graded غلط أو أسئلة اتعدلت بعد التسليم) النتيجة
  // مش نهائية ومفيش درجات تظهر لحد ما المستر يصحح المقالي كله.
  // v61: وتصحيح الاختياري لازم يكون مكتمل كمان (درجة + خريطة صح/غلط
  // لكل سؤال) — محاولات قديمة اتقفلت graded وخريطتها {} فاضية بسبب
  // كتابة منفصلة اترفضت من القواعد. لو المحاولة graded والمقالي
  // كامل والخريطة ناقصة، بنحسبها محليًا من مفاتيح الإجابات للعرض
  // والطباعة بس (من غير كتابة — القواعد ما بتسمحش للطالب يكتب على
  // محاولة graded، والمستر يقدر يثبتها بـ«إعادة حساب الدرجة»).
  // لو المفاتيح مش متاحة/ناقصة: مفيش درجة نهائية، رسالة انتظار.
  let { pendingEssayCount, mcqComplete, isFinal } = resultFinality(questions, attempt);
  if (!isFinal && attempt.status === "graded" && pendingEssayCount === 0 && !mcqComplete) {
    try {
      const keyMap = {};
      for (const q of questions) {
        if (q.type === "mcq" && q.correctIndex !== undefined && q.correctIndex !== null) keyMap[q.id] = q.correctIndex;
      }
      try { Object.assign(keyMap, await readAnswerKeyWithRetry(attempt.examId)); } catch { /* fallback correctIndex */ }
      assertKeyComplete(questions, keyMap);
      const gradedMcq = computeMcq(questions, attempt.answers || {}, keyMap);
      const essayScore = questions.filter(q => q.type === "essay")
        .reduce((sum, q) => sum + (attempt.essayGrades?.[q.id] || 0), 0);
      attempt.mcqCorrect = gradedMcq.mcqCorrect;
      attempt.mcqScore = gradedMcq.mcqScore;
      attempt.finalScore = gradedMcq.mcqScore + essayScore;
      ({ pendingEssayCount, mcqComplete, isFinal } = resultFinality(questions, attempt));
    } catch { /* المفاتيح ناقصة — النتيجة تفضل مش نهائية تحت */ }
  }

  // الإجابات التفصيلية بتظهر تلقائيًا أول ما النتيجة تبقى نهائية (المحاولة اتصححت كلها) — من غير تفعيل من المدرس
  // v45: فيديو وصور الحل بنفس البوابة — بعد النتيجة النهائية بس
  const showDetailed = isFinal && shouldShowSolutionMedia(attempt.status);
  const studentLine = `👤 ${esc(session?.name || attempt.studentName || "")}${session?.code ? " — كود: " + esc(session.code) : ""}`;
  let reviewHtml = "";
  if (showDetailed) {
    const videoUrl = (exam.solutionVideoUrl || "").trim();
    const vid = youtubeVideoId(videoUrl);
    const videoHtml = !videoUrl ? "" : `
      <div class="review-item solution-video">
        <div><strong>🍎 فيديو حل الامتحان</strong></div>
        ${vid ? `<div class="video-embed"><iframe src="https://www.youtube-nocookie.com/embed/${esc(vid)}" title="فيديو حل الامتحان" loading="lazy" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe></div>` : ""}
        <div><a href="${esc(videoUrl)}" target="_blank" rel="noopener">▶️ افتح فيديو الحل</a></div>
        <div class="q-student">${studentLine}</div>
      </div>`;
    // v45: صور حل الامتحان — في نفس مكان الفيديو وبنفس البوابة (نتيجة نهائية بس)
    const solImgs = validSolutionImages(exam.solutionImages);
    const solImagesHtml = !solImgs.length ? "" : `
      <div class="review-item solution-images">
        <div><strong>🍎 صور حل الامتحان</strong></div>
        ${solImgs.map(src => `<img class="question-img" src="${esc(src)}" alt="صورة من حل الامتحان">`).join("")}
        <div class="q-student">${studentLine}</div>
      </div>`;
    const review = questions.map((q, i) => {
      const ans = attempt.answers?.[q.id];
      // v45: صورة حل السؤال اللي المدرس اختارها (صورة بس — حرف الإجابة الصحيحة ما بيظهرش أبدًا)
      const solImg = validSolutionImage(q.solutionImage);
      const solImgHtml = !solImg ? "" : `
          <div><strong>🍎 صورة حل السؤال</strong></div>
          <img class="question-img" src="${esc(solImg)}" alt="صورة حل السؤال">`;
      if (q.type === "mcq") {
        // v41: صح/غلط من خريطة mcqCorrect المتسجلة في المحاولة أثناء التصحيح —
        // الطالب ما بيشوفش الإجابة الصحيحة أبدًا. لو الخريطة مش موجودة
        // (تصحيح فشل أو محاولة قديمة)، السؤال بيظهر من غير حكم صح/غلط.
        const ok = attempt.mcqCorrect?.[q.id];
        return `
        <div class="review-item">
          <div><strong>س${i + 1}:</strong> ${esc(q.text)}</div>
          <div class="q-student">${studentLine}</div>
          ${q.imageUrl ? `<img class="question-img" src="${esc(q.imageUrl)}" alt="صورة السؤال">` : ""}
          <div>إجابتك: ${ans === undefined ? "(من غير إجابة)" : letters[ans] + ") " + esc(q.options[ans])}</div>
          ${ok === undefined
            ? `<div class="mark-pending">⏳ درجة السؤال ده لسه ما اتحسبتش</div>`
            : `<div class="${ok ? "mark-ok" : "mark-bad"}">${ok ? "✅ صح" : "❌ غلط"} — ${ok ? q.marks : 0} من ${q.marks}</div>`}
          ${solImgHtml}
        </div>`;
      }
      const grade = attempt.essayGrades?.[q.id];
      return `
      <div class="review-item">
        <div><strong>س${i + 1} (مقالي):</strong> ${esc(q.text)}</div>
        <div class="q-student">${studentLine}</div>
        ${q.imageUrl ? `<img class="question-img" src="${esc(q.imageUrl)}" alt="صورة السؤال">` : ""}
        <div>إجابتك: ${esc(ans || "(من غير إجابة نصية)")}</div>
        ${attempt.answerImages?.[q.id] ? `<img class="question-img" src="${esc(attempt.answerImages[q.id])}" alt="صورة حلك">` : ""}
        <div class="${grade === undefined ? "mark-pending" : "mark-ok"}">${grade === undefined ? "⏳ مستني تصحيح المستر" : `الدرجة: ${grade} من ${q.marks}`}</div>
        ${attempt.essayComments?.[q.id] ? `<div class="teacher-comment">تعليق المستر 🍎: ${esc(attempt.essayComments[q.id])}</div>` : ""}
        ${solImgHtml}
      </div>`;
    }).join("");
    reviewHtml = `<div id="detailedReview" class="review-list">${videoHtml}${solImagesHtml}${review}</div>`;
  }

  const scoreVal = attempt.finalScore ?? attempt.mcqScore ?? 0;
  const pct = totalMarks ? (scoreVal / totalMarks) * 100 : 0;
  const pctTxt = (Math.round(pct * 10) / 10).toString().replace(/\.0$/, "");
  const comment = !isFinal ? "" :
    pct >= 100 ? "ممتاز ، توب ، عظيم ، سندال ، جامد ، تنين ، تستاهل نجمة" :
    pct >= 90 ? "ممتاز اللهم بارك" :
    pct >= 80 ? "جيد جدا عندنا احسن من كدة بس شوية تركيز" :
    pct >= 70 ? "جيد ، محتاج مراجعة و تركز شوية" :
    pct >= 60 ? "مقبول ، اجتهد و ذاكر بإهتمام و ركز عن كدة" :
    pct >= 50 ? "سيء 👎 جرب تذاكر ، جرب كدة تفتح كتاب وتذاكر" :
    "سيء جدا ، كار التعليم ده مش كارك";
  // v57: طول ما المقالي مستني تصحيح مفيش أي درجة تظهر — رسالة انتظار بس
  // v61: ونفس القاعدة لو تصحيح الاختياري ناقص ومش قابل للحساب محليًا —
  // مفيش درجة ولا نسبة ولا طباعة لحد ما المستر يعيد حساب الدرجة.
  $("resultBody").innerHTML = pendingEssayCount > 0 ? `
    <div class="score-big">⏳</div>
    <p class="score-comment">نتيجتك مستنية تصحيح المقالي</p>
    <p class="hint">درجتك النهائية هتظهر هنا بعد ما المستر يصحح الأسئلة المقالية (${pendingEssayCount} سؤال مستني التصحيح).</p>` : !isFinal ? `
    <div class="score-big">⏳</div>
    <p class="score-comment">نتيجتك مستنية مراجعة المستر</p>
    <p class="hint">درجتك النهائية هتظهر هنا بعد ما المستر يراجع تصحيح الامتحان ويعتمده.</p>` : `
    <div class="score-big"><bdi dir="ltr">${scoreVal} / ${totalMarks}</bdi></div>
    <div class="score-pct"><bdi dir="ltr">${pctTxt}%</bdi></div>
    ${comment ? `<p class="score-comment">${comment}</p>` : ""}
    <p class="hint">دي درجتك النهائية ✅</p>
    ${reviewHtml}`;
  const toggleBtn = $("toggleDetailedBtn");
  toggleBtn.textContent = "إخفاء الإجابات التفصيلية 🍎"; // v64 live: اللوحة مفتوحة لوحدها — محفوظة في v65
  toggleBtn.classList.toggle("hidden", !showDetailed);
  // v56: الطباعة بعد النتيجة النهائية بس (المستر طلبها صراحة 2026-12-12)
  lastResultPrint = isFinal ? { exam, questions, attempt, totalMarks, scoreVal } : null;
  $("printQuestionsBtn").classList.toggle("hidden", !isFinal);
  $("printAnswersBtn").classList.toggle("hidden", !isFinal);
  showScreen("resultScreen");
}


// ---------------- v56: طباعة الامتحان بعد النتيجة ----------------
// بيانات آخر نتيجة نهائية معروضة — زرارين الطباعة بيشتغلوا منها.
let lastResultPrint = null;

async function printExam(withAnswers) {
  if (!lastResultPrint) return;
  const { exam, questions, attempt, totalMarks, scoreVal } = lastResultPrint;
  const letters = ["أ", "ب", "ج", "د"];
  let keyMap = {};
  if (withAnswers) {
    try { keyMap = await getAnswerKey(attempt.examId); }
    catch {
      alert("مش قادر أجيب الإجابات الصحيحة دلوقتي — اتأكد من النت وحاول تاني.");
      return;
    }
  }
  const studentName = session?.name || attempt.studentName || "";
  const dateTxt = new Date().toLocaleDateString("ar-EG", { year: "numeric", month: "long", day: "numeric" });
  const items = questions.map((q, i) => {
    const ans = attempt.answers?.[q.id];
    const head = `<div class="print-q-head">س${i + 1}${q.type === "essay" ? " (مقالي)" : ""}: ${esc(q.text)} <span class="print-marks">(${q.marks} ${q.marks === 1 ? "درجة" : "درجات"})</span></div>`;
    const img = q.imageUrl ? `<img class="print-q-img" src="${esc(q.imageUrl)}" alt="صورة السؤال">` : "";
    if (q.type === "mcq") {
      const correct = keyMap[q.id] ?? q.correctIndex;
      const opts = (q.options || []).map((o, j) => {
        const isCorrect = withAnswers && j === correct;
        const isMine = withAnswers && j === ans;
        return `<div class="print-opt${isCorrect ? " print-opt-correct" : ""}">${letters[j]}) ${esc(o)}${isCorrect ? " ✅ الإجابة الصحيحة" : ""}${isMine && !isCorrect ? " ← إجابتك ❌" : isMine ? " ← إجابتك" : ""}</div>`;
      }).join("");
      const ok = attempt.mcqCorrect?.[q.id];
      const mark = withAnswers && ok !== undefined
        ? `<div class="print-mark">${ok ? "✅ صح" : "❌ غلط"} — ${ok ? q.marks : 0} من ${q.marks}</div>` : "";
      return `<div class="print-q">${head}${img}${opts}${mark}</div>`;
    }
    // مقالي
    let body = "";
    if (withAnswers) {
      const grade = attempt.essayGrades?.[q.id];
      body = `<div class="print-essay-ans"><strong>إجابتك:</strong> ${esc(ans || "(من غير إجابة نصية)")}</div>`
        + (attempt.answerImages?.[q.id] ? `<img class="print-q-img" src="${esc(attempt.answerImages[q.id])}" alt="صورة حلك">` : "")
        + (grade !== undefined ? `<div class="print-mark">الدرجة: ${grade} من ${q.marks}</div>` : "")
        + (attempt.essayComments?.[q.id] ? `<div class="print-comment">تعليق المستر 🍎: ${esc(attempt.essayComments[q.id])}</div>` : "");
      const solImg = validSolutionImage(q.solutionImage);
      if (solImg) body += `<div><strong>🍎 صورة حل السؤال</strong></div><img class="print-q-img" src="${esc(solImg)}" alt="صورة حل السؤال">`;
    } else {
      body = `<div class="print-essay-lines"><span></span><span></span><span></span><span></span></div>`;
    }
    return `<div class="print-q">${head}${img}${body}</div>`;
  }).join("");
  const solImgs = withAnswers ? validSolutionImages(exam.solutionImages) : [];
  const solHtml = !solImgs.length ? "" :
    `<div class="print-q"><div class="print-q-head">🍎 صور حل الامتحان</div>${solImgs.map(src => `<img class="print-q-img" src="${esc(src)}" alt="صورة من حل الامتحان">`).join("")}</div>`;
  $("printArea").innerHTML = `
    <div class="print-header">
      <img class="print-logo" src="logo-watermark.png" alt="شعار MR التفاحة">
      <div class="print-brand">منصة امتحانات مستر محمد رمضان — مستر فيزيا</div>
      <div class="print-title">${esc(exam.title || "الامتحان")}${withAnswers ? " — بالإجابات الصحيحة" : ""}</div>
      <div class="print-meta">الطالب: ${esc(studentName)}${session?.code ? " — كود: " + esc(session.code) : ""} &nbsp;|&nbsp; التاريخ: <bdi dir="ltr">${dateTxt}</bdi>${withAnswers ? ` &nbsp;|&nbsp; الدرجة: <bdi dir="ltr">${scoreVal} / ${totalMarks}</bdi>` : ""}</div>
    </div>
    ${items}${solHtml}
    <div class="print-footer">الفيزيا محتاجة فنان 🍎</div>`;
  document.body.classList.add("printing");
  const cleanup = () => { document.body.classList.remove("printing"); window.removeEventListener("afterprint", cleanup); };
  window.addEventListener("afterprint", cleanup);
  setTimeout(cleanup, 60000);
  window.print();
}

// ---------------- بدء التشغيل ----------------
init();
