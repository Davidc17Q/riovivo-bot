"use strict";
// Service worker de la bandeja: muestra las notificaciones y abre el chat al tocarlas.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (evento) => {
  let datos = {};
  try {
    datos = evento.data ? evento.data.json() : {};
  } catch (_) {
    datos = { cuerpo: evento.data ? evento.data.text() : "" };
  }
  evento.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((ventanas) => {
      // Si la bandeja está abierta y a la vista, ya suena el aviso del panel: no se duplica.
      const visible = ventanas.some((v) => v.visibilityState === "visible" && v.focused);
      if (visible) return undefined;
      return self.registration.showNotification(datos.titulo || "Nuevo mensaje", {
        body: datos.cuerpo || "",
        tag: datos.etiqueta || "bandeja",
        renotify: true,
        icon: "/panel/icono.png",
        badge: "/panel/icono.png",
        data: { url: datos.url || "/panel" },
      });
    }),
  );
});

self.addEventListener("notificationclick", (evento) => {
  evento.notification.close();
  const url = new URL(evento.notification.data?.url || "/panel", self.location.origin).href;
  evento.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((ventanas) => {
      const abierta = ventanas.find((v) => new URL(v.url).pathname === "/panel");
      if (abierta) {
        abierta.postMessage({ tipo: "abrir", url });
        return abierta.focus();
      }
      return self.clients.openWindow(url);
    }),
  );
});
