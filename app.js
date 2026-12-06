// ============================================================
// امتحانات التفاحة — منطق الموقع
// Firebase Firestore (modular SDK v10 عبر CDN)
// ============================================================
import { FIREBASE_CONFIG, isFirebaseConfigured, VAPID_PUBLIC_KEY } from "./firebase-config.js";
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getFirestore, collection, doc, getDoc, getDocs, addDoc, setDoc,
  updateDoc, deleteDoc, query, where, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import {
  getAuth, signInWithEmailAndPassword, signInAnonymously, signOut, onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";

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
function showScreen(id) {
  ["loginScreen", "teacherScreen", "studentScreen", "examScreen", "resultScreen"]
    .forEach(s => (s === id ? show($(s)) : hide($(s))));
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

async function renderPresence() {
  const listEl = $("presenceList");
  if (!listEl || session?.role !== "teacher") return;
  try {
    const [snap, classes] = await Promise.all([getDocs(collection(db, "presence")), getClasses()]);
    const className = (id) => classes.find(c => c.id === id)?.name || "";
    const docs = snap.docs.map(d => {
      const data = d.data();
      const ts = data.updatedAt;
      return { ...data, updatedAtMs: ts?.toMillis ? ts.toMillis() : (ts ? new Date(ts).getTime() : null) };
    });
    const s = summarizePresence(docs, Date.now());
    $("presenceOnlineCount").textContent = s.onlineCount;
    $("presenceExamCount").textContent = s.examCount;
    listEl.innerHTML = s.inExam.map(d =>
      `<div class="list-item"><span>🎓 ${esc(d.name || "طالب")}${d.classId && className(d.classId) ? " — " + esc(className(d.classId)) : ""}</span><span class="hint">📝 ${esc(d.examTitle || "امتحان")}</span></div>`
    ).join("") || `<p class="hint">مفيش حد بيمتحن دلوقتي.</p>`;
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
      session.uid = auth.currentUser.uid; saveSession();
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
  $("presenceRefreshBtn").addEventListener("click", renderPresence);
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

  // الامتحانات
  $("createExamBtn").addEventListener("click", createExam);
  $("qType").addEventListener("change", () => {
    $("mcqOptions").style.display = $("qType").value === "mcq" ? "" : "none";
  });
  $("qImageFile").addEventListener("change", previewQuestionImage);
  $("addQuestionBtn").addEventListener("click", addQuestion);
  $("bulkImagesFile").addEventListener("change", handleBulkImagesSelection);
  $("saveBulkImagesBtn").addEventListener("click", saveBulkImageQuestions);
  $("publishExamBtn").addEventListener("click", publishExam);
  $("unpublishExamBtn").addEventListener("click", () => unpublishExam());
  $("editExamClass").addEventListener("change", () => renderAllowedStudents($("editExamClass").value));
  $("closeEditorBtn").addEventListener("click", () => { currentExamId = null; resetBulkImages(); hide($("examEditor")); });

  // النتائج والإعدادات
  $("resultsExam").addEventListener("change", renderResults);
  $("saveSettingsBtn").addEventListener("click", saveSettings);
  $("syncLoginIndexBtn").addEventListener("click", syncLoginIndex);
  $("syncAttemptIndexBtn").addEventListener("click", syncAttemptIndex);

  // الامتحان عند الطالب
  $("submitExamBtn").addEventListener("click", () => submitExam(false));
  $("timerToggleBtn").addEventListener("click", toggleTimerVisibility);
  $("calcToggle").addEventListener("click", () => $("calcPanel").classList.toggle("hidden"));
  // تكبير صورة السؤال بالضغط عليها — بيشتغل في الامتحان والمراجعة وتصحيح المقالي وعرض الإجابات
  document.addEventListener("click", (e) => {
    const overlay = $("imgZoomOverlay");
    if (overlay && !overlay.classList.contains("hidden")) { closeImageZoom(); return; }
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
  $("cancelEditQBtn").addEventListener("click", cancelEditQuestion);
  $("backToExamsBtn").addEventListener("click", enterStudent);
  $("toggleDetailedBtn").addEventListener("click", () => {
    const box = $("detailedReview");
    if (!box) return;
    const opening = box.classList.contains("hidden");
    box.classList.toggle("hidden", !opening);
    $("toggleDetailedBtn").textContent = opening ? "إخفاء الإجابات التفصيلية 🍎" : "عرض الإجابات التفصيلية 🍎";
  });
}

function switchTab(tabId) {
  document.querySelectorAll("#teacherTabs .tab").forEach(t =>
    t.classList.toggle("active", t.dataset.tab === tabId));
  ["classesTab", "examsTab", "gradingTab", "resultsTab", "notificationsTab", "settingsTab"]
    .forEach(id => (id === tabId ? show($(id)) : hide($(id))));
  if (tabId === "gradingTab") renderGradingQueue();
  if (tabId === "resultsTab") renderResults();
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

async function studentLogin() {
  clearError();
  const code = $("studentCode").value.trim();
  const nameIn = $("studentName").value.trim();
  const err = $("studentLoginError");
  hide(err);
  if (!nameIn || !code) { err.textContent = "اكتب اسمك وكود الطالب."; show(err); return; }
  try {
    // تسجيل Anonymous تلقائي ورا الكواليس (الشكل قدام الطالب زي ما هو: اسم + كود)
    if (!auth.currentUser || !auth.currentUser.isAnonymous) {
      if (auth.currentUser) await signOut(auth);
      await signInAnonymously(auth);
    }
    const snap = await getDoc(doc(db, "loginIndex", code));
    if (!snap.exists()) { err.textContent = "الكود ده مش موجود. تأكد من الكود وحاول تاني."; show(err); return; }
    const d = snap.data();
    const norm = (t) => (t || "").trim().replace(/\s+/g, " ").replace(/ـ/g, "").toLowerCase();
    if (norm(d.name) !== norm(nameIn)) {
      err.textContent = "الاسم أو الكود مش صح. اكتب اسمك زي ما هو مسجل عند المستر بالظبط.";
      show(err); return;
    }
    // حفظ الـuid الحالي في الفهرس عشان الإشعارات توصله (أفضل محاولة — مش شرط للدخول)
    try { await updateDoc(doc(db, "loginIndex", code), { uid: auth.currentUser.uid }); } catch { /* تجاهل */ }
    session = { role: "student", studentId: d.studentId, name: d.name, code, classId: d.classId, uid: auth.currentUser.uid };
    saveSession();
    updateTopbar();
    $("studentCode").value = ""; $("studentName").value = "";
    await enterStudent();
  } catch (e) {
    err.textContent = authErrorText(e); show(err);
  }
}

async function logout() {
  stopPresenceWidget();
  stopPresence();
  stopExamRun();
  await clearPresence(); // قبل مسح الجلسة وقبل signOut — القواعد بتطلب نفس الـuid وهو داخل
  session = null;
  saveSession();
  updateTopbar();
  try { await signOut(auth); } catch { /* تجاهل */ }
  showScreen("loginScreen");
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
      if (!confirm("حذف الصف ده؟ الطلبة والامتحانات المرتبطة بيه هتفضل موجودة لكن من غير صف.")) return;
      await deleteDoc(doc(db, "classes", btn.dataset.delClass));
      await renderClasses();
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
  const code = $("newStudentCode").value.trim();
  const classId = $("newStudentClass").value;
  const parentPhone = $("newStudentParentPhone").value.trim();
  if (!name || !code || !classId) {
    err.textContent = "املأ اسم الطالب والكود والصف."; show(err); return;
  }

  if (editingStudentId) {
    // تعديل طالب موجود: الكود لو اتغير ننقل فهرس الدخول
    if (code !== editingStudentOldCode) {
      const dupIdx = await getDoc(doc(db, "loginIndex", code));
      const dup = await getDocs(query(collection(db, "students"), where("code", "==", code)));
      if (dupIdx.exists() || !dup.empty) { err.textContent = "الكود ده مستخدم لطالب تاني. اختار كود مختلف."; show(err); return; }
    }
    await updateDoc(doc(db, "students", editingStudentId), { name, code, classId, parentPhone });
    if (code !== editingStudentOldCode && editingStudentOldCode) {
      await deleteDoc(doc(db, "loginIndex", editingStudentOldCode));
    }
    await setDoc(doc(db, "loginIndex", code), { studentId: editingStudentId, name, classId, createdAt: serverTimestamp() });
    cancelEditStudent();
    await renderStudents();
    return;
  }

  // التأكد إن الكود مش مكرر
  const dupIdx = await getDoc(doc(db, "loginIndex", code));
  const dup = await getDocs(query(collection(db, "students"), where("code", "==", code)));
  if (dupIdx.exists() || !dup.empty) { err.textContent = "الكود ده مستخدم لطالب تاني. اختار كود مختلف."; show(err); return; }

  const ref = await addDoc(collection(db, "students"), { name, code, classId, parentPhone, createdAt: serverTimestamp() });
  // فهرس الدخول: بيانات خفيفة من غير رقم ولي الأمر (دي اللي الطالب بيتحقق منها)
  await setDoc(doc(db, "loginIndex", code), { studentId: ref.id, name, classId, createdAt: serverTimestamp() });
  $("newStudentName").value = ""; $("newStudentCode").value = ""; $("newStudentParentPhone").value = "";
  await renderStudents();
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

// توليد كود فريد (6 حروف/أرقام واضحة) والتأكد إنه مش مستخدم — نفس فحص addStudent
async function genUniqueCode(usedInBatch, prefix = "XY") {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  for (let attempt = 0; attempt < 30; attempt++) {
    let code = prefix;
    for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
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
    // أسماء موجودة أصلًا في نفس الصف (عشان منتخطاش نسخة تانية)
    const existingSnap = await getDocs(query(collection(db, "students"), where("classId", "==", classId)));
    const norm = (n) => n.trim().replace(/\s+/g, " ").replace(/ـ/g, "");
    const existingNames = new Set(existingSnap.docs.map(d => norm(d.data().name || "")));

    const className = ($("bulkImportClass").selectedOptions[0]?.textContent || "");
    const codePrefix = "XY";
    const registered = [];
    const skipped = [];
    const seenInList = new Set();
    const usedCodes = new Set();

    for (const line of lines) {
      // فصل الاسم عن رقم ولي الأمر: فاصلة أو فاصلة عربية أو شرطة أو تاب
      const parts = line.split(/[,،;؛\t]|\s+-\s+/);
      const name = (parts[0] || "").trim().replace(/\s+/g, " ");
      const parentPhone = (parts.slice(1).join(" ") || "").replace(/[^\d+]/g, "").trim();
      if (!name) { skipped.push(`${line} — سطر من غير اسم`); continue; }
      const key = norm(name);
      if (existingNames.has(key)) { skipped.push(`${name} — موجود أصلًا في الصف`); continue; }
      if (seenInList.has(key)) { skipped.push(`${name} — مكرر في القائمة`); continue; }
      seenInList.add(key);

      const code = await genUniqueCode(usedCodes, codePrefix);
      if (!code) { skipped.push(`${name} — مقدرتش أولّد كود فريد، حاول تاني`); continue; }
      usedCodes.add(code);

      const ref = await addDoc(collection(db, "students"), { name, code, classId, parentPhone, createdAt: serverTimestamp() });
      await setDoc(doc(db, "loginIndex", code), { studentId: ref.id, name, classId, createdAt: serverTimestamp() });
      registered.push({ name, code });
      existingNames.add(key);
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

async function renderStudents() {
  const filter = $("studentsFilterClass").value;
  const classes = await getClasses();
  const className = (id) => classes.find(c => c.id === id)?.name || "—";
  const snap = await getDocs(collection(db, "students"));
  let students = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  if (filter) students = students.filter(s => s.classId === filter);
  students.sort((a, b) => a.name.localeCompare(b.name, "ar"));

  $("studentsList").innerHTML = students.map(s => `
    <div class="list-item">
      <div class="item-main">
        <span class="item-title">${esc(s.name)}</span>
        <div class="item-sub">الكود: ${esc(s.code)} — الصف: ${esc(className(s.classId))}${s.parentPhone ? " — ولي الأمر: " + esc(s.parentPhone) : ""}</div>
      </div>
      <div class="item-actions">
        <button class="btn btn-small" data-edit-student="${s.id}" type="button">تعديل</button>
        <button class="btn btn-danger btn-small" data-del-student="${s.id}" data-del-code="${esc(s.code)}" type="button">حذف</button>
      </div>
    </div>`).join("");
  $("studentsList").querySelectorAll("[data-edit-student]").forEach(btn =>
    btn.addEventListener("click", () => {
      const st = students.find(x => x.id === btn.dataset.editStudent);
      if (st) startEditStudent(st);
    }));
  $("studentsList").querySelectorAll("[data-del-student]").forEach(btn =>
    btn.addEventListener("click", async () => {
      if (!confirm("حذف الطالب ده؟")) return;
      await deleteDoc(doc(db, "students", btn.dataset.delStudent));
      if (btn.dataset.delCode) await deleteDoc(doc(db, "loginIndex", btn.dataset.delCode));
      await renderStudents();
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
    const snap = await getDocs(collection(db, "attempts"));
    const latest = new Map(); // studentId_examId -> بيانات الفهرس (الأحدث تسليمًا)
    for (const d of snap.docs) {
      const a = d.data();
      if (a.status === "reset" || !a.studentId || !a.examId) continue;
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
    let n = 0;
    for (const [key, v] of latest) {
      const { _ts, ...data } = v;
      await setDoc(doc(db, "attemptIndex", key), data);
      n++;
    }
    msg.textContent = `اتزامن ${n} محاولة في فهرس المحاولات ✅`;
    show(msg);
  } catch (e) {
    msg.textContent = "حصلت مشكلة: " + e.message;
    show(msg);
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
  const ref = await addDoc(collection(db, "exams"), {
    title, classId, durationMin,
    startAt: startVal ? new Date(startVal) : null,
    status: "draft",
    solutionVideoUrl: "",
    createdAt: serverTimestamp()
  });
  $("examTitle").value = ""; $("examStartAt").value = "";
  await renderExams();
  openExamEditor(ref.id);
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
      if (!confirm("حذف الامتحان ده وأسئلته؟")) return;
      const qs = await getDocs(query(collection(db, "questions"), where("examId", "==", b.dataset.delExam)));
      await Promise.all(qs.docs.map(d => deleteDoc(d.ref)));
      await deleteDoc(doc(db, "exams", b.dataset.delExam));
      if (currentExamId === b.dataset.delExam) { currentExamId = null; hide($("examEditor")); }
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
  allowedStudentSelection = new Set(Array.isArray(exam.allowedStudentIds) ? exam.allowedStudentIds : []);
  await renderAllowedStudents(exam.classId);
  cancelEditQuestion();
  resetBulkImages();
  show($("examEditor"));
  await renderQuestions();
  $("examEditor").scrollIntoView({ behavior: "smooth" });
}

async function saveExamEdit() {
  const err = $("editExamError"); hide(err);
  if (!currentExamId) return;
  const title = $("editExamTitle").value.trim();
  const classId = $("editExamClass").value;
  const durationMin = parseInt($("editExamDuration").value, 10);
  const startVal = $("editExamStartAt").value;
  if (!title || !classId || !durationMin || durationMin < 1) {
    err.textContent = "املأ العنوان والصف والمدة."; show(err); return;
  }
  const solutionVideoUrl = $("editExamSolutionVideoUrl").value.trim();
  if (solutionVideoUrl && !/^https?:\/\//i.test(solutionVideoUrl)) {
    err.textContent = "رابط فيديو الحل لازم يبدأ بـ https:// — أو سيبه فاضي."; show(err); return;
  }
  // النشر لطلبة معينين: بنفلتر الاختيارات على طلبة الصف المختار فعلًا (فاضية = كل الصف)
  const classStudentsSnap = await getDocs(query(collection(db, "students"), where("classId", "==", classId)));
  const classStudentIds = new Set(classStudentsSnap.docs.map(d => d.id));
  const allowedStudentIds = [...allowedStudentSelection].filter(id => classStudentIds.has(id));
  await updateDoc(doc(db, "exams", currentExamId), {
    title, classId, durationMin, startAt: startVal ? new Date(startVal) : null,
    solutionVideoUrl, allowedStudentIds
  });
  await renderExams();
  await openExamEditor(currentExamId);
}

// ---------- غلق الامتحان + النشر لطلبة معينين ----------
let allowedStudentSelection = new Set(); // اختيارات المدرس الحالية في المحرر (studentIds)
let allowedListStudentIds = [];          // طلبة الصف المعروضين في القائمة حاليًا

async function unpublishExam(examId) {
  const id = examId || currentExamId;
  if (!id) return;
  if (!confirm("الطلبة مش هيشوفوا الامتحان بعد كده. المحاولات اللي اتسلمت هتفضل موجودة بنتايجها. متأكد؟")) return;
  await updateDoc(doc(db, "exams", id), { status: "draft" });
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

async function renderQuestions() {
  if (!currentExamId) return;
  const examSnap = await getDoc(doc(db, "exams", currentExamId));
  const isDraft = examSnap.exists() && examSnap.data().status === "draft";
  const questions = await getQuestions(currentExamId);
  const letters = ["أ", "ب", "ج", "د"];
  $("questionsList").innerHTML = questions.map((q, i) => `
    <div class="list-item">
      <div class="item-main">
        <span class="item-title">س${i + 1} (${q.type === "mcq" ? "اختياري" : "مقالي"} — ${q.marks} درجة)</span>
        <div>${esc(q.text)}</div>
        ${q.imageUrl ? `<img class="question-img" src="${esc(q.imageUrl)}" alt="صورة السؤال">` : ""}
        ${q.type === "mcq" ? `<div class="item-sub">${q.options.map((o, j) =>
          `${letters[j]}) ${esc(o)}${j === q.correctIndex ? " ✅" : ""}`).join(" &nbsp; ")}</div>` : ""}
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
function questionImageDataUrl(img) {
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
    if (out.length <= QUESTION_IMAGE_MAX) break;
  }
  return out;
}

// معاينة صورة السؤال المرفوعة
let pendingImageData = "";
function previewQuestionImage() {
  const file = $("qImageFile").files[0];
  pendingImageData = "";
  hide($("qImagePreview"));
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      pendingImageData = questionImageDataUrl(img);
      $("qImagePreview").src = pendingImageData;
      show($("qImagePreview"));
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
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
  if (q.type === "mcq") {
    [0, 1, 2, 3].forEach(i => { $("qOpt" + i).value = q.options?.[i] || ""; });
    document.querySelector(`input[name="qCorrect"][value="${q.correctIndex ?? 0}"]`).checked = true;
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
  [0, 1, 2, 3].forEach(i => { $("qOpt" + i).value = ""; });
}

async function addQuestion() {
  const err = $("addQuestionError"); hide(err);
  if (!currentExamId) return;
  const type = $("qType").value;
  const text = $("qText").value.trim();
  const marks = parseFloat($("qMarks").value);
  const imageUrl = pendingImageData || $("qImageUrl").value.trim();
  if ((!text && !imageUrl) || !marks || marks <= 0) { err.textContent = "اكتب نص السؤال أو أضف صورة، وحدد الدرجة."; show(err); return; }
  if (imageUrl && imageUrl.length > 950000) {
    err.textContent = "الصورة كبيرة أوي. استخدم رابط صورة أو صورة أصغر."; show(err); return;
  }
  const data = { examId: currentExamId, type, text, imageUrl, marks, createdAt: serverTimestamp() };
  if (type === "mcq") {
    const options = [0, 1, 2, 3].map(i => $("qOpt" + i).value.trim());
    if (options.some(o => !o)) { err.textContent = "الاختياري لازم 4 اختيارات كاملة."; show(err); return; }
    data.options = options;
    data.correctIndex = parseInt(document.querySelector('input[name="qCorrect"]:checked').value, 10);
  }
  if (editingQuestionId) {
    delete data.createdAt;
    await updateDoc(doc(db, "questions", editingQuestionId), data);
    cancelEditQuestion();
  } else {
    const existing = await getQuestions(currentExamId);
    data.order = existing.length;
    await addDoc(collection(db, "questions"), data);
    $("qText").value = ""; $("qImageUrl").value = ""; $("qImageFile").value = "";
    pendingImageData = ""; hide($("qImagePreview"));
    [0, 1, 2, 3].forEach(i => { $("qOpt" + i).value = ""; });
  }
  await renderQuestions();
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
  overlay.scrollTop = 0;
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
    let order = existing.length;
    for (const it of bulkImageItems) {
      prog.textContent = `بيتحفظ... ${saved + 1}/${bulkImageItems.length}`;
      const data = { examId, type: it.type, text: "", imageUrl: it.dataUrl, marks: it.marks, createdAt: serverTimestamp(), order: order++ };
      if (it.type === "mcq") {
        // الاختيارات مكتوبة في الصورة نفسها، فالطالب بيختار الحرف
        data.options = ["أ", "ب", "ج", "د"];
        data.correctIndex = it.correctIndex;
      }
      await addDoc(collection(db, "questions"), data);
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
  const questions = await getQuestions(currentExamId);
  if (questions.length === 0) { err.textContent = "لازم تضيف سؤال واحد على الأقل قبل النشر."; show(err); return; }
  const examSnap = await getDoc(doc(db, "exams", currentExamId));
  const exam = examSnap.data();
  await updateDoc(doc(db, "exams", currentExamId), { status: "published", publishedAt: serverTimestamp() });

  // طابور إشعارات الموبايل: امتحان جديد اتنشر (بيقراه مرسل الإشعارات)
  const restrictedTo = Array.isArray(exam.allowedStudentIds) && exam.allowedStudentIds.length ? exam.allowedStudentIds : null;
  try {
    const queueDoc = {
      type: "exam_published", examId: currentExamId, classId: exam.classId,
      examTitle: exam.title, sent: false, createdAt: serverTimestamp()
    };
    if (restrictedTo) queueDoc.allowedStudentIds = restrictedTo;
    await addDoc(collection(db, "notifyQueue"), queueDoc);
  } catch { /* تجاهل */ }

  // إشعارات لطلبة الصف وأولياء أمورهم (اللي الامتحان متاح لهم بس لو فيه تقييد)
  const studentsSnap = await getDocs(query(collection(db, "students"), where("classId", "==", exam.classId)));
  for (const d of studentsSnap.docs) {
    if (restrictedTo && !restrictedTo.includes(d.id)) continue;
    const s = { id: d.id, ...d.data() };
    let uid = null;
    try {
      const li = await getDoc(doc(db, "loginIndex", s.code));
      if (li.exists()) uid = li.data().uid || null;
    } catch { /* تجاهل */ }
    await notifyStudentAndParent(s, "exam_published",
      `امتحان جديد: «${exam.title}» — المدة ${exam.durationMin} دقيقة${exam.startAt ? " — يبدأ " + fmtDate(exam.startAt) : ""}.`, uid);
  }
  await renderExams();
  await openExamEditor(currentExamId);
}

// ---------- تصحيح المقالي ----------
let gradingPending = null;              // قائمة التصحيح الحالية في الذاكرة (اعتماد الدرجة بيحدّثها محليًا من غير إعادة تحميل)
let gradingQuestionsByExam = new Map(); // كاش أسئلة كل امتحان (تتجاب مرة واحدة مش لكل محاولة)
let gradingStudentNames = new Map();    // studentId -> الاسم (للعرض المحلي)
let gradingExamTitles = new Map();      // examId -> العنوان (للعرض المحلي)

function attemptTimeMs(a) {
  const t = a.submittedAt;
  if (!t) return 0;
  if (typeof t.toMillis === "function") return t.toMillis();
  if (typeof t.seconds === "number") return t.seconds * 1000;
  const d = new Date(t);
  return isNaN(d) ? 0 : d.getTime();
}

async function getPendingEssays() {
  const snap = await getDocs(collection(db, "attempts"));
  const attempts = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  gradingQuestionsByExam = new Map();
  const byKey = new Map(); // studentId|examId|questionId -> {attempt, question} (الأحدث بس — بيخفي المحاولات المكررة القديمة)
  for (const a of attempts) {
    if (a.status === "reset") continue;
    if (!gradingQuestionsByExam.has(a.examId)) {
      gradingQuestionsByExam.set(a.examId, await getQuestions(a.examId));
    }
    const essays = gradingQuestionsByExam.get(a.examId).filter(q => q.type === "essay");
    for (const q of essays) {
      if (a.essayGrades?.[q.id] !== undefined) continue;
      const key = `${a.studentId}|${a.examId}|${q.id}`;
      const prev = byKey.get(key);
      if (!prev || attemptTimeMs(a) >= attemptTimeMs(prev.attempt)) byKey.set(key, { attempt: a, question: q });
    }
  }
  return [...byKey.values()];
}

function paintGradingBadge(count) {
  const badge = $("gradingBadge");
  badge.textContent = count;
  badge.classList.toggle("hidden", count === 0);
}

async function updateGradingBadge() {
  const pending = await getPendingEssays();
  paintGradingBadge(pending.length);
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
          <span class="item-title">${esc(gradingStudentNames.get(p.attempt.studentId) || "—")}</span>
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
  const finalScore = (attempt.mcqScore || 0) + essayScore;
  const totalMarks = questions.reduce((sum, q) => sum + q.marks, 0);

  await updateDoc(doc(db, "attempts", attempt.id), {
    essayGrades, essayComments, finalScore,
    status: allGraded ? "graded" : "submitted"
  });

  // تحديث/مسح تنبيه التصحيح (watchFeed)
  try {
    const pendingLeft = essays.filter(q => essayGrades[q.id] === undefined).length;
    if (pendingLeft === 0) await deleteDoc(doc(db, "watchFeed", attempt.id));
    else await setDoc(doc(db, "watchFeed", attempt.id), { pendingEssays: pendingLeft }, { merge: true });
  } catch { /* تجاهل */ }

  if (allGraded) {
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
          type: "grade", studentId: attempt.studentId,
          examTitle: examSnap.data().title, finalScore, totalMarks,
          sent: false, createdAt: serverTimestamp()
        });
      } catch { /* تجاهل */ }
    }
  }
}

async function resetAttempt(attemptId) {
  if (!confirm("هتفتح المحاولة من جديد للطالب، وهتتمسح درجته الحالية وهيتلغي تصحيح المقالي المستني. متأكد؟")) return;
  // نقرأ المحاولة الأول عشان نعرف الطالب والامتحان
  let att = null;
  try { const s = await getDoc(doc(db, "attempts", attemptId)); if (s.exists()) att = s.data(); } catch { /* تجاهل */ }
  const resetData = {
    status: "reset", answers: {}, answerImages: {}, essayGrades: {}, essayComments: {},
    mcqScore: null, finalScore: null, resetAt: serverTimestamp()
  };
  if (att?.studentId && att?.examId) {
    // إعادة المحاولة بتلغي كل محاولات الطالب في الامتحان ده (مش المحاولة اللي اتداس عليها بس)
    // عشان تصحيح المقالي المستني يتلغي خالص حتى لو في محاولة قديمة تانية
    try {
      const allSnap = await getDocs(query(collection(db, "attempts"),
        where("studentId", "==", att.studentId), where("examId", "==", att.examId)));
      const toReset = allSnap.docs.filter(d => d.data().status !== "reset");
      for (const d of toReset) {
        await updateDoc(doc(db, "attempts", d.id), resetData);
        try { await deleteDoc(doc(db, "watchFeed", d.id)); } catch { /* تجاهل */ }
      }
      // مفيش أي محاولة باقية — نمسح فهرس المحاولات عشان الطالب يقدر يدخل من جديد
      try { await deleteDoc(doc(db, "attemptIndex", attemptIndexId(att.studentId, att.examId))); } catch { /* تجاهل */ }
    } catch { /* تجاهل */ }
  } else {
    // لو معرفناش الطالب/الامتحان، نعمل reset للمحاولة دي بس (السلوك القديم)
    await updateDoc(doc(db, "attempts", attemptId), resetData);
    try { await deleteDoc(doc(db, "watchFeed", attemptId)); } catch { /* تجاهل */ }
  }
  await renderResults();
}

// ---------- النتائج ----------
async function renderResults() {
  const examId = $("resultsExam").value;
  const list = $("resultsList");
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

  list.innerHTML = attempts.map(a => `
    <div class="list-item">
      <div class="item-main">
        <span class="item-title">${esc(studentName(a.studentId))}</span>
        <span class="status-chip ${a.status === "graded" ? "status-done" : "status-pending"}">${a.status === "graded" ? "درجة نهائية" : "مستني تصحيح المقالي"}</span>
        <div class="item-sub">الاختياري: ${a.mcqScore ?? 0} — المجموع: ${a.finalScore ?? a.mcqScore ?? 0} من ${totalMarks} — سلّم: ${fmtDate(a.submittedAt)} — من ${fmtTime(a.startedAt)} إلى ${fmtTime(a.submittedAt)} — مدة الامتحان: ${fmtDuration(a.durationSec)} — التليفون: ${esc(a.deviceName || "—")}</div>
      </div>
      <div class="item-actions">
        <button class="btn btn-ghost btn-small" data-answers="${a.id}" type="button">عرض الإجابات 🍎</button>
        <button class="btn btn-primary btn-small" data-regrade="${a.id}" type="button">تعديل التصحيح</button>
        <button class="btn btn-small" data-reset="${a.id}" type="button">إعادة المحاولة 🍎</button>
      </div>
      <div id="answers-${a.id}"></div>
      <div id="regrade-${a.id}"></div>
    </div>`).join("");
  list.querySelectorAll("[data-reset]").forEach(b =>
    b.addEventListener("click", () => resetAttempt(b.dataset.reset)));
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

// عرض إجابات طالب واحد سؤال سؤال (قراءة بس — من غير أي تعديل أو حفظ)
function toggleAttemptAnswers(attempt, questions, studentName, studentCode, totalMarks) {
  const box = $("answers-" + attempt.id);
  if (!box) return;
  if (box.innerHTML) { box.innerHTML = ""; return; } // دوسة تانية بتقفل العرض
  const letters = ["أ", "ب", "ج", "د"];
  const code = studentCode(attempt.studentId);
  const header = `<div class="q-student">👤 ${esc(studentName(attempt.studentId))}${code ? " — كود: " + esc(code) : ""} — المجموع: ${attempt.finalScore ?? attempt.mcqScore ?? 0} من ${totalMarks}</div>`;
  const items = questions.map((q, i) => {
    const ans = attempt.answers?.[q.id];
    if (q.type === "mcq") {
      const ok = ans === q.correctIndex;
      return `
      <div class="review-item">
        <div><strong>س${i + 1}:</strong> ${esc(q.text)} (${q.marks} درجة)</div>
        ${q.imageUrl ? `<img class="question-img" src="${esc(q.imageUrl)}" alt="صورة السؤال">` : ""}
        <div>إجابة الطالب: ${ans === undefined ? "(من غير إجابة)" : letters[ans] + ") " + esc(q.options[ans])}</div>
        <div>الإجابة الصحيحة: ${letters[q.correctIndex]}) ${esc(q.options[q.correctIndex])}</div>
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
    await updateDoc(doc(db, "attempts", attempt.id), {
      essayGrades, essayComments, finalScore: (attempt.mcqScore || 0) + essayScore, status: "graded"
    });
    try { await deleteDoc(doc(db, "watchFeed", attempt.id)); } catch { /* تجاهل */ }
    await renderResults();
  });
}

// ---------- إشعارات المدرس ----------
async function renderTeacherNotifications() {
  const snap = await getDocs(collection(db, "notifications"));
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

async function renderStudentExams() {
  const [exams, attemptsSnap] = await Promise.all([
    getExams(),
    getDocs(query(collection(db, "attempts"), where("uid", "==", session.uid)))
  ]);
  const attempts = attemptsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const now = new Date();
  const mine = exams.filter(e => e.classId === session.classId && examVisibleToStudent(e, session.studentId));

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

  $("studentExamsList").innerHTML = mine.map(e => {
    const attempt = attempts.find(a => a.examId === e.id && a.status !== "reset");
    const idx = indexByExam.get(e.id);
    const idxErr = indexErrorExams.has(e.id);
    const startAt = e.startAt ? (e.startAt.toDate ? e.startAt.toDate() : new Date(e.startAt)) : null;
    const notYet = startAt && startAt > now;
    let action = "";
    if (attempt) action = `<button class="btn btn-primary btn-small" data-result="${attempt.id}" type="button">عرض النتيجة</button>`;
    else if (idx) action = `<span class="status-chip status-done">سلّمت الامتحان</span>`;
    else if (idxErr) action = `<span class="status-chip status-pending">حدّث الصفحة</span>`;
    else if (notYet) action = `<span class="status-chip status-pending">يبدأ ${fmtDate(startAt)}</span>`;
    else action = `<button class="btn btn-green btn-small" data-start="${e.id}" type="button">ابدأ الامتحان</button>`;
    return `
    <div class="list-item">
      <div class="item-main">
        <span class="item-title">${esc(e.title)}</span>
        <div class="item-sub">المدة: ${e.durationMin} دقيقة${attempt ? " — " + (attempt.status === "graded" ? "الدرجة: " + attempt.finalScore : "سلّمت، مستني تصحيح المقالي") : (idx ? " — سلّمت الامتحان ده قبل كده" : "")}</div>
      </div>
      <div class="item-actions">${action}</div>
    </div>`;
  }).join("") || `<p class="hint">مفيش امتحانات منشورة لصفك دلوقتي.</p>`;

  $("studentExamsList").querySelectorAll("[data-start]").forEach(b =>
    b.addEventListener("click", () => startExam(b.dataset.start)));
  $("studentExamsList").querySelectorAll("[data-result]").forEach(b =>
    b.addEventListener("click", () => showResult(b.dataset.result)));
}

async function renderStudentNotifications() {
  const snap = await getDocs(query(collection(db, "notifications"),
    where("uid", "==", session.uid), where("target", "==", "student")));
  const items = snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0))
    .slice(0, 30);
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
async function startExam(examId) {
  clearError();
  // دخول مرة واحدة: التأكد إنه ما سلّمش قبل كده
  const existing = await getDocs(query(collection(db, "attempts"),
    where("uid", "==", session.uid), where("examId", "==", examId)));
  if (existing.docs.some(d => d.data().status !== "reset")) { showError("انت سلّمت الامتحان ده قبل كده، والدخول مرة واحدة بس."); return; }
  // نفس الحاجز مربوط بالطالب نفسه (studentId) — بيشتغل حتى لو فتح من جهاز/متصفح تاني
  // لو قراءة الفهرس فشلت (fail-closed): نمنع الدخول بدل ما نفتحه وحالة الحاجز مش معروفة
  let idxAtStart = null;
  try { idxAtStart = await getAttemptIndex(session.studentId, examId); }
  catch { showError("في مشكلة في الاتصال، حدّث الصفحة وحاول تاني."); return; }
  if (idxAtStart) { showError("انت سلّمت الامتحان ده قبل كده، والدخول مرة واحدة بس."); return; }

  const examSnap = await getDoc(doc(db, "exams", examId));
  if (!examSnap.exists()) { showError("الامتحان مش موجود."); return; }
  const exam = examSnap.data();
  if (!examVisibleToStudent(exam, session.studentId)) { showError("الامتحان ده مش متاح ليك."); return; }
  const questions = await getQuestions(examId);
  if (questions.length === 0) { showError("الامتحان ده لسه مفيهوش أسئلة."); return; }

  examRun = {
    examId, exam, questions,
    answers: {},
    answerImages: {},
    violations: 0,
    pickingImage: false,
    pickingSince: 0,
    hideTimer: null,
    startedAtMs: Date.now(),
    deadline: Date.now() + exam.durationMin * 60 * 1000,
    timerId: null,
    submitted: false
  };

  $("examRunTitle").textContent = exam.title;
  $("examRunMeta").textContent = `${questions.length} سؤال — المجموع ${questions.reduce((s, q) => s + q.marks, 0)} درجة — المدة ${exam.durationMin} دقيقة`;
  hide($("violationsWarn"));
  renderExamQuestions();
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
}

function blockCopy(e) { e.preventDefault(); }

function onVisibilityChange() {
  if (!examRun || examRun.submitted) return;
  if (document.visibilityState === "hidden") {
    // استثناء وحيد: فتح الكاميرا/المعرض من خيار تصوير إجابة المقالي —
    // فترة سماح 3 دقائق من لحظة الضغط على زرار التصوير (أحداث hidden المتكررة
    // أثناء التصوير/التأكيد/المعالجة ما بتسلّمش الامتحان، وبعدها بيرجع المنع الطبيعي)
    if (examRun.pickingImage && Date.now() - examRun.pickingSince < 180000) return;
    // فترة سماح 15 ثانية قبل التسليم التلقائي: فقدان التركيز اللحظي (إشعار/مكالمة)
    // ما يقفلش الامتحان، لكن الخروج الحقيقي (لسه بره بعد 15 ثانية) بيسلّم تلقائيًا.
    // أحداث hidden المتكررة ما بتعملش مؤقتات متراكبة — المهلة الأصلية بتفضل زي ما هي.
    if (examRun.hideTimer) return;
    const warn = $("violationsWarn");
    warn.textContent = "خرجت من شاشة الامتحان — لو ما رجعتش خلال 15 ثانية هيتم التسليم تلقائيًا منعًا للغش.";
    show(warn);
    examRun.hideTimer = setTimeout(() => {
      if (!examRun || examRun.submitted) return;
      examRun.hideTimer = null;
      submitExam(true);
    }, 15000);
  } else if (document.visibilityState === "visible") {
    // رجع للشاشة خلال المهلة — نلغي التسليم التلقائي والامتحان يكمل عادي
    if (examRun.hideTimer) {
      clearTimeout(examRun.hideTimer);
      examRun.hideTimer = null;
      hide($("violationsWarn"));
    }
  }
}

function tickTimer() {
  if (!examRun) return;
  const remain = Math.max(0, examRun.deadline - Date.now());
  const totalSec = Math.ceil(remain / 1000);
  const mm = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const ss = String(totalSec % 60).padStart(2, "0");
  const timerEl = $("examTimer");
  timerEl.textContent = `${mm}:${ss}`;
  timerEl.classList.toggle("low", totalSec <= 60);
  if (remain <= 0) submitExam(true);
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
           </div>
           <img class="question-img hidden" data-essay-preview="${q.id}" alt="صورة الحل">`}
    </div>`).join("");

  $("examQuestions").querySelectorAll('input[type="radio"]').forEach(r =>
    r.addEventListener("change", () => {
      examRun.answers[r.name.replace("ans-", "")] = parseInt(r.value, 10);
      r.closest(".exam-q").querySelectorAll(".choice").forEach(c =>
        c.classList.toggle("selected", c.dataset.choice === r.value));
    }));
  $("examQuestions").querySelectorAll("[data-essay]").forEach(t =>
    t.addEventListener("input", () => { examRun.answers[t.dataset.essay] = t.value; }));
  $("examQuestions").querySelectorAll("[data-essay-img]").forEach(inp => {
    // استثناء الكاميرا/المعرض بفترة سماح زمنية: الضغطة بتفتح نافذة 3 دقائق،
    // وبعد اختيار الصورة أو إلغاء الاختيار بنجدد الوقت ونقفل العلم بعد 3 ثوانٍ
    // (عشان أحداث hidden اللي بتيجي متأخرة أثناء معالجة الصورة ما تسلّمش الامتحان)
    const schedulePickingClear = () => {
      examRun.pickingSince = Date.now();
      const since = examRun.pickingSince;
      setTimeout(() => { if (examRun && examRun.pickingSince === since) examRun.pickingImage = false; }, 3000);
    };
    inp.addEventListener("click", () => { examRun.pickingImage = true; examRun.pickingSince = Date.now(); });
    inp.addEventListener("change", () => {
      handleEssayImage(inp);
      schedulePickingClear();
    });
    inp.addEventListener("cancel", schedulePickingClear);
  });
  window.addEventListener("focus", () => {
    document.body.classList.remove("exam-blur");
  });
  window.addEventListener("blur", () => {
    if (examRun && !examRun.submitted) document.body.classList.add("exam-blur");
  });
}

function handleEssayImage(inp) {
  const file = inp.files[0];
  if (!file) return;
  const qid = inp.dataset.essayImg;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const maxW = 1000;
      const scale = Math.min(1, maxW / img.width);
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.7);
      examRun.answerImages[qid] = dataUrl;
      const prev = document.querySelector(`[data-essay-preview="${qid}"]`);
      if (prev) { prev.src = dataUrl; show(prev); }
    };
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

async function submitExam(auto) {
  if (!examRun || examRun.submitted) return;
  if (!auto && !confirm("متأكد إنك عايز تسلّم الامتحان؟ مش هتقدر تدخله تاني.")) return;
  examRun.submitted = true;
  if (examRun.hideTimer) { clearTimeout(examRun.hideTimer); examRun.hideTimer = null; }
  const { examId, exam, questions, answers } = examRun;

  // تصحيح تلقائي للاختياري
  let mcqScore = 0;
  for (const q of questions) {
    if (q.type === "mcq" && answers[q.id] === q.correctIndex) mcqScore += q.marks;
  }
  const totalMarks = questions.reduce((s, q) => s + q.marks, 0);

  let attemptId = null; // بيتملى بعد ما مستند المحاولة يتعمل فعلًا في Firestore
  try {
    const answerImages = examRun.answerImages || {};
    if (JSON.stringify(answerImages).length > 850000) {
      examRun.submitted = false;
      showError("صور الحل كبيرة أوي. صوّر من مسافة أقرب أو قلل عدد الصور وحاول تاني.");
      return;
    }
    // منع التسليم المكرر: لو الطالب سلّم الامتحان ده قبل كده (محاولة مش reset) ما نعملش محاولة جديدة
    const dupSnap = await getDocs(query(collection(db, "attempts"),
      where("uid", "==", session.uid), where("examId", "==", examId)));
    const dupDoc = dupSnap.docs.find(d => d.data().status !== "reset");
    if (dupDoc) {
      stopExamRun();
      showError("انت سلّمت الامتحان ده قبل كده.");
      await showResult(dupDoc.id);
      return;
    }
    // نفس الحاجز مربوط بالطالب نفسه (studentId) — بيمنع التسليم التاني من جهاز/متصفح مختلف
    // لو قراءة الفهرس فشلت (fail-closed): نوقف التسليم من غير ما نعمل المحاولة،
    // ونسيب الامتحان شغال (من غير stopExamRun) عشان الطالب يدوس تسليم تاني.
    let idxData = null;
    try { idxData = await getAttemptIndex(session.studentId, examId); }
    catch {
      examRun.submitted = false;
      showError("في مشكلة في الاتصال، حدّث الصفحة وحاول تاني.");
      return;
    }
    if (idxData) {
      stopExamRun();
      showError("انت سلّمت الامتحان ده قبل كده.");
      if (idxData.attemptId) { try { await showResult(idxData.attemptId); } catch { /* النتيجة اتسلمت من جهاز تاني */ } }
      return;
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
    const finalScore = mcqScore + essayScore;
    // مدة الامتحان: وقت البدء والمدة بالثواني (لو وقت البدء مش متاح تتساب فاضية)
    const startedAtMs = examRun.startedAtMs || null;
    const durationSec = startedAtMs ? Math.max(0, Math.round((Date.now() - startedAtMs) / 1000)) : null;
    const { deviceUA, deviceName } = await getDeviceInfo();
    const ref = await addDoc(collection(db, "attempts"), {
      examId, studentId: session.studentId, studentName: session.name,
      uid: auth.currentUser?.uid || session.uid || null,
      answers, answerImages, mcqScore,
      essayGrades,
      finalScore,
      status: allEssaysGraded ? "graded" : "submitted",
      startedAt: startedAtMs ? new Date(startedAtMs) : null,
      durationSec,
      deviceUA, deviceName,
      submittedAt: serverTimestamp()
    });
    attemptId = ref.id;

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
      await notifyStudentAndParent({ id: session.studentId, name: session.name }, "exam_ended",
        `«${session.name}» سلّم امتحان «${exam.title}».${pendingEssays > 0 ? " الدرجة النهائية هتظهر بعد تصحيح الأسئلة المقالية." : ` الدرجة: ${finalScore} من ${totalMarks}.`}`,
        auth.currentUser?.uid || session.uid || null);
    } catch { /* التسليم نجح — الإشعار مش شرط */ }

    // طابور إشعارات الموبايل: الدرجة ظهرت (تصحيح تلقائي كامل عند التسليم)
    if (allEssaysGraded) {
      try {
        await addDoc(collection(db, "notifyQueue"), {
          type: "grade", studentId: session.studentId,
          examTitle: exam.title, finalScore, totalMarks,
          sent: false, createdAt: serverTimestamp()
        });
      } catch { /* تجاهل */ }
    }

    stopExamRun();
    await showResult(ref.id);
  } catch (e) {
    if (!attemptId) {
      // المحاولة لسه ما اتعملتش في Firestore — افتح التسليم تاني عشان الطالب يحاول
      if (examRun) examRun.submitted = false;
      showError("حصلت مشكلة أثناء التسليم: " + e.message);
    } else {
      // المحاولة اتسجلت فعلًا — ممنوع نفتح التسليم تاني (ده كان بيسبب محاولات مكررة)
      try { stopExamRun(); await showResult(attemptId); }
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

async function showResult(attemptId) {
  const snap = await getDoc(doc(db, "attempts", attemptId));
  if (!snap.exists()) return;
  const attempt = snap.data();
  const [examSnap, questions] = await Promise.all([
    getDoc(doc(db, "exams", attempt.examId)),
    getQuestions(attempt.examId)
  ]);
  const exam = examSnap.exists() ? examSnap.data() : { title: "الامتحان" };
  const totalMarks = questions.reduce((s, q) => s + q.marks, 0);
  const letters = ["أ", "ب", "ج", "د"];

  $("resultTitle").textContent = "نتيجتك في «" + exam.title + "»";
  const isFinal = attempt.status === "graded";

  // الإجابات التفصيلية بتظهر تلقائيًا أول ما النتيجة تبقى نهائية (المحاولة اتصححت كلها) — من غير تفعيل من المدرس
  const showDetailed = isFinal;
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
    const review = questions.map((q, i) => {
      const ans = attempt.answers?.[q.id];
      if (q.type === "mcq") {
        const ok = ans === q.correctIndex;
        return `
        <div class="review-item">
          <div><strong>س${i + 1}:</strong> ${esc(q.text)}</div>
          <div class="q-student">${studentLine}</div>
          ${q.imageUrl ? `<img class="question-img" src="${esc(q.imageUrl)}" alt="صورة السؤال">` : ""}
          <div>إجابتك: ${ans === undefined ? "(من غير إجابة)" : letters[ans] + ") " + esc(q.options[ans])}</div>
          <div class="${ok ? "mark-ok" : "mark-bad"}">${ok ? "✅ صح" : "❌ غلط"} — ${ok ? q.marks : 0} من ${q.marks}</div>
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
      </div>`;
    }).join("");
    reviewHtml = `<div id="detailedReview" class="review-list hidden">${videoHtml}${review}</div>`;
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
  $("resultBody").innerHTML = `
    <div class="score-big">${scoreVal} / ${totalMarks}</div>
    <div class="score-pct">${pctTxt}%</div>
    ${comment ? `<p class="score-comment">${comment}</p>` : ""}
    <p class="hint">${isFinal ? "دي درجتك النهائية ✅" : "دي درجة الاختياري لحد دلوقتي — الدرجة النهائية هتظهر بعد تصحيح المقالي."}</p>
    ${reviewHtml}`;
  const toggleBtn = $("toggleDetailedBtn");
  toggleBtn.textContent = "عرض الإجابات التفصيلية 🍎";
  toggleBtn.classList.toggle("hidden", !showDetailed);
  showScreen("resultScreen");
}

// ---------------- بدء التشغيل ----------------
init();
