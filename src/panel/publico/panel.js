"use strict";
// Bandeja de recepción: lista de chats, chat abierto y control humano (handover).

(function () {
  const ZONA = "America/Bogota";
  const LISTA_MS = 5000;
  const CHAT_MS = 3000;
  const $ = (id) => document.getElementById(id);

  const estado = {
    conversaciones: [],
    filtro: "todos",
    busqueda: "",
    abierta: null, // { id, conversacion, ultimoId }
    firmaLista: "",
    nombre: localStorage.getItem("rv_panel_nombre") || "",
    totalNoLeidos: null,
    timers: [],
    enviando: false,
  };

  // ---------- Utilidades ----------
  async function api(ruta, opciones = {}) {
    const res = await fetch(`/panel/api${ruta}`, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      ...opciones,
    });
    if (res.status === 401 && ruta !== "/login") {
      mostrarLogin();
      throw new Error("sesion");
    }
    const datos = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = new Error(datos.mensaje || datos.error || "Error");
      error.status = res.status;
      throw error;
    }
    return datos;
  }

  const fmtHora = new Intl.DateTimeFormat("es-CO", { timeZone: ZONA, hour: "numeric", minute: "2-digit" });
  const fmtDiaCorto = new Intl.DateTimeFormat("es-CO", { timeZone: ZONA, day: "numeric", month: "short" });
  const fmtDiaLargo = new Intl.DateTimeFormat("es-CO", { timeZone: ZONA, weekday: "long", day: "numeric", month: "long" });
  const fmtClave = new Intl.DateTimeFormat("en-CA", { timeZone: ZONA, year: "numeric", month: "2-digit", day: "2-digit" });

  const claveDia = (d) => fmtClave.format(d);
  function horaLista(iso) {
    const d = new Date(iso);
    const hoy = new Date();
    if (claveDia(d) === claveDia(hoy)) return fmtHora.format(d);
    const ayer = new Date(hoy.getTime() - 86400000);
    if (claveDia(d) === claveDia(ayer)) return "Ayer";
    return fmtDiaCorto.format(d);
  }
  function etiquetaDia(d) {
    const hoy = new Date();
    if (claveDia(d) === claveDia(hoy)) return "Hoy";
    if (claveDia(d) === claveDia(new Date(hoy.getTime() - 86400000))) return "Ayer";
    const t = fmtDiaLargo.format(d);
    return t.charAt(0).toUpperCase() + t.slice(1);
  }
  function telefonoLegible(t) {
    const s = String(t || "");
    if (s.startsWith("57") && s.length === 12) return `+57 ${s.slice(2, 5)} ${s.slice(5, 8)} ${s.slice(8)}`;
    return `+${s}`;
  }
  const esCelular = () => window.matchMedia("(max-width: 860px)").matches;
  const nombreDe = (c) => c.nombre || telefonoLegible(c.telefono);
  const iniciales = (n) => (n || "?").trim().split(/\s+/).slice(0, 2).map((p) => p[0]).join("").toUpperCase();

  /** Texto seguro con el formato básico de WhatsApp (*negrita*). */
  function formatear(texto) {
    const div = document.createElement("div");
    div.textContent = texto;
    return div.innerHTML.replace(/\*([^*\n]+)\*/g, "<strong>$1</strong>");
  }

  function quienEscribio(m) {
    if (m.rol === "user") return "";
    if (m.rol === "agente") return m.autor ? `${m.autor} · Recepción` : "Recepción";
    if (m.rol === "sistema") return "Aviso automático";
    return "Vivi";
  }
  function previa(c) {
    if (!c.ultimo) return "";
    const pre = c.ultimo.rol === "user" ? "" : c.ultimo.rol === "agente" ? "Tú: " : c.ultimo.rol === "sistema" ? "Aviso: " : "Vivi: ";
    return pre + c.ultimo.texto.replace(/\s+/g, " ");
  }

  // ---------- Sonido suave cuando llega algo nuevo ----------
  // Tres notas ascendentes, fuertes y claras (tipo timbre de recepción).
  let audio;
  function avisoSonoro() {
    if (estado.pushActivo) return; // el celular ya suena con la notificación del sistema
    try {
      audio = audio || new AudioContext();
      if (audio.state === "suspended") audio.resume();
      const inicio = audio.currentTime;
      [784, 988, 1319].forEach((frecuencia, i) => {
        const t = inicio + i * 0.16;
        const o = audio.createOscillator();
        const g = audio.createGain();
        o.type = "triangle";
        o.frequency.value = frecuencia;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.5, t + 0.015);
        g.gain.exponentialRampToValueAtTime(0.0001, t + (i === 2 ? 0.6 : 0.22));
        o.connect(g).connect(audio.destination);
        o.start(t);
        o.stop(t + 0.65);
      });
      if (navigator.vibrate) navigator.vibrate([250, 100, 250]);
    } catch (_) {
      /* sin sonido */
    }
  }
  // El navegador solo deja sonar después de que la persona toca la página una vez.
  document.addEventListener("pointerdown", () => {
    try {
      audio = audio || new AudioContext();
      if (audio.state === "suspended") audio.resume();
    } catch (_) {}
  }, { once: true });

  // ---------- Acceso ----------
  function detenerTimers() {
    estado.timers.forEach(clearInterval);
    estado.timers = [];
  }
  function mostrarLogin() {
    detenerTimers();
    $("app").hidden = true;
    $("login").hidden = false;
    $("clave").focus();
  }
  async function entrar() {
    $("login").hidden = true;
    $("app").hidden = false;
    // El logo exige sesión: se pide después de entrar.
    const logo = $("logo");
    logo.onload = () => (logo.hidden = false);
    logo.src = "/panel/logo.png";
    pintarUsuario();
    if (!estado.nombre) pedirNombre();
    await cargarLista();
    revisarAvisos();
    // Llegó desde una notificación: abre ese chat.
    const pedido = Number(new URLSearchParams(location.search).get("c"));
    if (pedido) {
      history.replaceState(history.state, "", "/panel");
      abrir(pedido);
    }
    estado.timers.push(setInterval(cargarLista, LISTA_MS));
    estado.timers.push(setInterval(refrescarChat, CHAT_MS));
  }

  $("form-login").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("login-error").textContent = "";
    try {
      await api("/login", { method: "POST", body: JSON.stringify({ clave: $("clave").value }) });
      $("clave").value = "";
      await entrar();
    } catch (err) {
      $("login-error").textContent = err.status === 401 ? "Clave incorrecta." : err.message;
    }
  });
  $("btn-salir").addEventListener("click", async () => {
    await api("/logout", { method: "POST", body: "{}" }).catch(() => {});
    estado.abierta = null;
    mostrarLogin();
  });

  // ---------- Nombre de quien atiende ----------
  function pintarUsuario() {
    $("nombre-usuario").textContent = estado.nombre || "Sin nombre";
    $("avatar").textContent = iniciales(estado.nombre || "?");
  }
  function pedirNombre() {
    $("input-nombre").value = estado.nombre;
    $("dialogo-nombre").showModal();
  }
  $("btn-nombre").addEventListener("click", pedirNombre);
  $("form-nombre").addEventListener("submit", () => {
    estado.nombre = $("input-nombre").value.trim().slice(0, 40);
    localStorage.setItem("rv_panel_nombre", estado.nombre);
    pintarUsuario();
    revisarAvisos();
  });

  // ---------- Lista ----------
  async function cargarLista() {
    try {
      const { conversaciones } = await api("/conversaciones");
      const firma = JSON.stringify(conversaciones);
      if (firma === estado.firmaLista) return;
      estado.firmaLista = firma;
      estado.conversaciones = conversaciones;
      const total = conversaciones.reduce((s, c) => s + (estado.abierta && c.id === estado.abierta.id ? 0 : c.noLeidos), 0);
      if (estado.totalNoLeidos !== null && total > estado.totalNoLeidos) avisoSonoro();
      estado.totalNoLeidos = total;
      document.title = total > 0 ? `(${total}) Bandeja de recepción` : "Bandeja de recepción";
      pintarLista();
    } catch (_) {
      /* se reintenta en el siguiente ciclo */
    }
  }

  function pasaFiltro(c) {
    if (estado.filtro === "atencion" && !c.atencion) return false;
    if (estado.filtro === "recepcion" && !c.control) return false;
    if (!estado.busqueda) return true;
    const q = estado.busqueda.toLowerCase();
    return (c.nombre || "").toLowerCase().includes(q) || c.telefono.includes(q.replace(/\D/g, "") || "~");
  }

  function pintarLista() {
    const ul = $("conversaciones");
    const visibles = estado.conversaciones.filter(pasaFiltro);
    $("n-atencion").textContent = estado.conversaciones.filter((c) => c.atencion).length || "";
    $("n-recepcion").textContent = estado.conversaciones.filter((c) => c.control).length || "";
    $("lista-vacia").hidden = visibles.length > 0;

    const fragmento = document.createDocumentFragment();
    for (const c of visibles) {
      const abierta = estado.abierta && estado.abierta.id === c.id;
      const noLeidos = abierta ? 0 : c.noLeidos;
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      b.className = "item" + (abierta ? " activo" : "") + (noLeidos ? " no-leido" : "");
      b.dataset.id = c.id;

      const nombre = document.createElement("span");
      nombre.className = "item-nombre";
      nombre.textContent = nombreDe(c);
      const hora = document.createElement("span");
      hora.className = "item-hora";
      hora.textContent = c.ultimo ? horaLista(c.ultimo.en) : "";
      const ultimo = document.createElement("span");
      ultimo.className = "item-ultimo";
      ultimo.textContent = previa(c);
      const marcas = document.createElement("span");
      marcas.className = "item-marcas";
      if (noLeidos) {
        const n = document.createElement("span");
        n.className = "contador";
        n.textContent = noLeidos > 99 ? "99+" : noLeidos;
        n.setAttribute("aria-label", `${noLeidos} sin leer`);
        marcas.append(n);
      }
      b.append(nombre, hora, ultimo, marcas);

      if (c.control || c.atencion) {
        const etiquetas = document.createElement("span");
        etiquetas.className = "item-etiquetas";
        if (c.atencion) etiquetas.innerHTML += '<span class="etiqueta etiqueta-atencion">Pide ayuda</span>';
        if (c.control) {
          const e = document.createElement("span");
          e.className = "etiqueta etiqueta-recepcion";
          e.textContent = `Atiende ${c.control.por || "recepción"}`;
          etiquetas.append(e);
        }
        b.append(etiquetas);
      }
      b.addEventListener("click", () => abrir(c.id));
      li.append(b);
      fragmento.append(li);
    }
    ul.replaceChildren(fragmento);
  }

  $("buscar").addEventListener("input", (e) => {
    estado.busqueda = e.target.value.trim();
    pintarLista();
  });
  document.querySelectorAll(".filtro").forEach((b) =>
    b.addEventListener("click", () => {
      document.querySelectorAll(".filtro").forEach((x) => x.classList.toggle("activo", x === b));
      estado.filtro = b.dataset.filtro;
      pintarLista();
    }),
  );

  // ---------- Chat ----------
  async function abrir(id) {
    estado.abierta = { id, conversacion: null, ultimoId: 0 };
    $("mensajes").replaceChildren();
    $("error-envio").hidden = true;
    $("chat-vacio").hidden = true;
    $("chat-activo").hidden = false;
    document.querySelector(".cuerpo").classList.add("viendo-chat");
    if (esCelular() && !history.state?.chat) history.pushState({ chat: id }, "");
    pintarLista();
    await refrescarChat(true);
    if (!esCelular()) $("texto").focus();
  }
  function cerrarChat() {
    estado.abierta = null;
    document.querySelector(".cuerpo").classList.remove("viendo-chat");
    $("chat-activo").hidden = true;
    $("chat-vacio").hidden = false;
    pintarLista();
  }
  // En el celular, el botón "atrás" del teléfono vuelve a la lista en vez de salir del panel.
  $("btn-volver").addEventListener("click", () => (history.state?.chat ? history.back() : cerrarChat()));
  window.addEventListener("popstate", () => {
    if (estado.abierta) cerrarChat();
  });
  // Al volver a la pestaña (p. ej. desbloquear el celular) se actualiza enseguida.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !$("app").hidden) {
      cargarLista();
      refrescarChat();
    }
  });

  async function refrescarChat(inicial) {
    const a = estado.abierta;
    if (!a || estado.enviando) return;
    try {
      const datos = await api(`/conversaciones/${a.id}/mensajes${a.ultimoId ? `?despues=${a.ultimoId}` : ""}`);
      if (estado.abierta !== a) return;
      a.conversacion = datos.conversacion;
      pintarCabecera();
      if (datos.mensajes.length) agregarMensajes(datos.mensajes, inicial === true);
    } catch (_) {
      /* reintento en el próximo ciclo */
    }
  }

  function pintarCabecera() {
    const c = estado.abierta.conversacion;
    $("chat-nombre").textContent = nombreDe(c);
    $("chat-telefono").textContent = c.nombre ? telefonoLegible(c.telefono) : "WhatsApp";
    const boton = $("btn-control");
    const etiqueta = $("estado");
    if (c.control) {
      const hasta = fmtHora.format(new Date(c.control.hasta));
      etiqueta.className = "estado humano";
      etiqueta.textContent = `Atiende ${c.control.por || "recepción"} · Vivi vuelve sola a las ${hasta} si nadie escribe`;
      boton.textContent = "Devolver a Vivi";
      boton.className = "btn btn-devolver";
    } else {
      etiqueta.className = "estado";
      etiqueta.textContent = "Vivi está respondiendo";
      boton.textContent = "Tomar chat";
      boton.className = "btn";
    }
    $("aviso-atencion").hidden = !c.atencion;
    $("aviso-ventana").hidden = c.ventanaAbierta;
    $("texto").disabled = !c.ventanaAbierta;
    $("btn-enviar").disabled = !c.ventanaAbierta;
    $("pista").textContent = !c.ventanaAbierta
      ? ""
      : c.control
        ? "Vivi está en silencio en este chat. Enter envía · Shift + Enter hace salto de línea."
        : "Al enviar tomas el chat y Vivi deja de responder aquí. Enter envía · Shift + Enter hace salto de línea.";
    $("texto").placeholder = c.control ? "Escribe tu respuesta…" : "Escribe para tomar el chat…";
  }

  function agregarMensajes(mensajes, inicial) {
    const cont = $("mensajes");
    const alFinal = inicial || cont.scrollHeight - cont.scrollTop - cont.clientHeight < 80;
    const a = estado.abierta;
    for (const m of mensajes) {
      if (m.id <= a.ultimoId) continue;
      const d = new Date(m.en);
      const dia = claveDia(d);
      if (a.ultimoDia !== dia) {
        const sep = document.createElement("div");
        sep.className = "dia";
        sep.textContent = etiquetaDia(d);
        cont.append(sep);
        a.ultimoDia = dia;
      }
      cont.append(nodoMensaje(m));
      a.ultimoId = m.id;
    }
    if (alFinal) cont.scrollTop = cont.scrollHeight;
  }

  function nodoMensaje(m) {
    const tipo = m.rol === "user" ? "cliente" : m.rol === "agente" ? "recepcion" : m.rol === "sistema" ? "sistema" : "vivi";
    const div = document.createElement("div");
    div.className = `msg msg-${tipo}`;
    const burbuja = document.createElement("div");
    burbuja.className = "msg-burbuja";
    burbuja.innerHTML = formatear(m.texto);
    const meta = document.createElement("div");
    meta.className = "msg-meta";
    const quien = quienEscribio(m);
    if (quien) {
      const autor = document.createElement("span");
      autor.className = "msg-autor";
      autor.textContent = quien;
      meta.append(autor, document.createTextNode(" · "));
    }
    meta.append(document.createTextNode(fmtHora.format(new Date(m.en))));
    div.append(burbuja, meta);
    return div;
  }

  // ---------- Tomar / devolver ----------
  $("btn-control").addEventListener("click", async () => {
    const a = estado.abierta;
    if (!a || !a.conversacion) return;
    const boton = $("btn-control");
    boton.disabled = true;
    try {
      const accion = a.conversacion.control ? "reanudar" : "pausar";
      const r = await api(`/conversaciones/${a.id}/${accion}`, { method: "POST", body: JSON.stringify({ autor: estado.nombre }) });
      a.conversacion.control = r.control;
      if (accion === "pausar") a.conversacion.atencion = false;
      pintarCabecera();
      cargarLista();
    } catch (err) {
      mostrarError(err.message);
    } finally {
      boton.disabled = false;
    }
  });

  // ---------- Responder ----------
  const texto = $("texto");
  function ajustarAlto() {
    texto.style.height = "auto";
    texto.style.height = Math.min(texto.scrollHeight, 180) + "px";
  }
  texto.addEventListener("input", ajustarAlto);
  texto.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !esCelular()) {
      e.preventDefault();
      $("form-responder").requestSubmit();
    }
  });
  function mostrarError(msg) {
    const p = $("error-envio");
    p.textContent = msg;
    p.hidden = false;
  }

  $("form-responder").addEventListener("submit", async (e) => {
    e.preventDefault();
    const a = estado.abierta;
    const contenido = texto.value.trim();
    if (!a || !contenido || estado.enviando) return;
    if (!estado.nombre) {
      pedirNombre();
      return;
    }
    estado.enviando = true;
    $("btn-enviar").disabled = true;
    $("error-envio").hidden = true;
    try {
      const r = await api(`/conversaciones/${a.id}/responder`, {
        method: "POST",
        body: JSON.stringify({ texto: contenido, autor: estado.nombre }),
      });
      texto.value = "";
      ajustarAlto();
      a.conversacion.control = r.control;
      a.conversacion.atencion = false;
      pintarCabecera();
      agregarMensajes([r.mensaje], true);
      cargarLista();
    } catch (err) {
      if (err.message !== "sesion") mostrarError(err.message);
    } finally {
      estado.enviando = false;
      if (a.conversacion) $("btn-enviar").disabled = !a.conversacion.ventanaAbierta;
      if (!esCelular()) texto.focus();
    }
  });

  // ---------- Avisos al celular (notificaciones push) ----------
  const soportaPush = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const esIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const instalada = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

  function base64AUint8(b64) {
    const relleno = "=".repeat((4 - (b64.length % 4)) % 4);
    const crudo = atob((b64 + relleno).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(crudo, (c) => c.charCodeAt(0));
  }
  async function registroSW() {
    return navigator.serviceWorker.register("/panel-sw.js", { scope: "/panel" });
  }
  async function suscripcionActual() {
    if (!soportaPush) return null;
    const reg = await navigator.serviceWorker.getRegistration("/panel");
    return reg ? reg.pushManager.getSubscription() : null;
  }
  const modoGuardado = () => localStorage.getItem("rv_panel_avisos_modo") || "todos";

  async function revisarAvisos() {
    const boton = $("btn-avisos");
    const punto = $("avisos-punto");
    if (!soportaPush && !esIOS) {
      boton.hidden = true;
      return;
    }
    const sub = await suscripcionActual().catch(() => null);
    const activos = Boolean(sub) && Notification.permission === "granted";
    estado.pushActivo = activos;
    boton.classList.toggle("activos", activos);
    punto.hidden = false;
    boton.title = activos ? "Avisos activados en este dispositivo" : "Activar avisos";
    // Renueva la suscripción en el servidor (cambia el nombre o se perdió).
    if (activos) enviarSuscripcion(sub, modoGuardado()).catch(() => {});
  }
  async function enviarSuscripcion(sub, modo) {
    await api("/push/suscribir", { method: "POST", body: JSON.stringify({ suscripcion: sub.toJSON(), autor: estado.nombre, modo }) });
  }

  async function pintarDialogoAvisos() {
    const sub = await suscripcionActual().catch(() => null);
    const activos = Boolean(sub) && soportaPush && Notification.permission === "granted";
    const bloqueado = soportaPush && Notification.permission === "denied";
    const necesitaInstalar = esIOS && !instalada;
    $("avisos-ios").hidden = !necesitaInstalar;
    $("avisos-bloqueado").hidden = !bloqueado || necesitaInstalar;
    $("avisos-estado").textContent = activos
      ? "Los avisos están activados en este dispositivo. Te llega una notificación aunque la bandeja esté cerrada."
      : "Recibe una notificación cuando un cliente escriba, aunque no tengas la bandeja abierta.";
    $("btn-activar-avisos").hidden = activos;
    $("btn-activar-avisos").disabled = necesitaInstalar || bloqueado || !soportaPush;
    $("btn-desactivar-avisos").hidden = !activos;
    $("btn-probar-avisos").hidden = !activos;
    $("avisos-error").textContent = "";
    document.querySelectorAll('#avisos-modo input[name="modo"]').forEach((r) => (r.checked = r.value === modoGuardado()));
  }

  $("btn-avisos").addEventListener("click", async () => {
    await pintarDialogoAvisos();
    $("dialogo-avisos").showModal();
  });

  // Cambiar "todos / solo lo importante" con los avisos ya activos lo guarda enseguida.
  document.querySelectorAll('#avisos-modo input[name="modo"]').forEach((r) =>
    r.addEventListener("change", async () => {
      localStorage.setItem("rv_panel_avisos_modo", r.value);
      const sub = await suscripcionActual().catch(() => null);
      if (sub) enviarSuscripcion(sub, r.value).catch((e) => ($("avisos-error").textContent = e.message));
    }),
  );

  $("btn-activar-avisos").addEventListener("click", async () => {
    const error = $("avisos-error");
    error.textContent = "";
    try {
      const permiso = await Notification.requestPermission();
      if (permiso !== "granted") {
        await pintarDialogoAvisos();
        error.textContent = "No se activaron: hay que tocar «Permitir» cuando el celular lo pregunte.";
        return;
      }
      const reg = await registroSW();
      await navigator.serviceWorker.ready;
      const { clave } = await api("/push/clave");
      const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64AUint8(clave) }));
      const modo = document.querySelector('#avisos-modo input[name="modo"]:checked')?.value || "todos";
      localStorage.setItem("rv_panel_avisos_modo", modo);
      await enviarSuscripcion(sub, modo);
      await pintarDialogoAvisos();
      revisarAvisos();
    } catch (e) {
      error.textContent = `No se pudieron activar los avisos: ${e.message || e}`;
    }
  });

  $("btn-probar-avisos").addEventListener("click", async () => {
    const sub = await suscripcionActual().catch(() => null);
    if (!sub) return;
    $("avisos-error").textContent = "";
    await api("/push/probar", { method: "POST", body: JSON.stringify({ endpoint: sub.endpoint }) })
      .then(() => ($("avisos-estado").textContent = "Aviso de prueba enviado. Debería aparecer arriba en unos segundos."))
      .catch((e) => ($("avisos-error").textContent = e.message));
  });

  $("btn-desactivar-avisos").addEventListener("click", async () => {
    const sub = await suscripcionActual().catch(() => null);
    if (sub) {
      await api("/push/desuscribir", { method: "POST", body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    }
    await pintarDialogoAvisos();
    revisarAvisos();
  });

  // Al tocar una notificación con la bandeja ya abierta, el service worker pide abrir ese chat.
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (e) => {
      if (e.data?.tipo !== "abrir") return;
      const id = Number(new URL(e.data.url, location.origin).searchParams.get("c"));
      if (id && !$("app").hidden) abrir(id);
    });
  }

  // ---------- Inicio ----------
  api("/sesion").then(entrar).catch(() => mostrarLogin());
})();
