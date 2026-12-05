// Service Worker — إشعارات الموبايل (Web Push) لموقع امتحانات التفاحة
// بيستقبل الإشعار من مرسل الإشعارات ويعرضه على الجهاز، والضغط عليه بيفتح الموقع.

self.addEventListener("push", (event) => {
  let data = { title: "امتحانات التفاحة 🍎", body: "", url: "./" };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch { /* الـ payload مش JSON — نستخدم القيم الافتراضية */ }
  event.waitUntil(
    self.registration.showNotification(data.title || "امتحانات التفاحة 🍎", {
      body: data.body || "",
      icon: "logo.jpg",
      badge: "logo.jpg",
      data: { url: data.url || "./" }
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "./";
  event.waitUntil((async () => {
    const clientsList = await clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of clientsList) {
      if ("focus" in c) { await c.focus(); return; }
    }
    await clients.openWindow(url);
  })());
});
