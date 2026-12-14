const $ = (s) => document.querySelector(s);

/* ---------- Utilidades ---------- */
function aSegundos(v) {
  v = (v || "").trim().toLowerCase().replace(",", ".");
  if (!v) return null;
  const m = v.match(/^(?:(\d+)h)?\s*(?:(\d+)m(?:in)?)?\s*(?:(\d+(?:\.\d+)?)s)?$/);
  if (m && (m[1] || m[2] || m[3])) return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0);
  const partes = v.split(":");
  if (partes.some((p) => p === "" || isNaN(+p))) throw new Error(`No entiendo el tiempo «${v}». Escribe por ejemplo 12:30 o 1:05:00.`);
  return partes.reduce((t, p) => t * 60 + +p, 0);
}
function aReloj(s) {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  const dos = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${dos(m)}:${dos(x)}` : `${dos(m)}:${dos(x)}`;
}
function leerTramo(prefijo) {
  const desde = aSegundos($(`#${prefijo}-desde`).value);
  const hasta = aSegundos($(`#${prefijo}-hasta`).value);
  if (desde != null && hasta != null && hasta <= desde) throw new Error("El final del tramo tiene que ser posterior al inicio.");
  return { desde, hasta };
}
function nombreBase(archivo) {
  return archivo.name.replace(/\.[^.]+$/, "");
}
function sufijoTramo({ desde, hasta }) {
  if (desde == null && hasta == null) return "";
  return ` (${aReloj(desde || 0)}-${hasta != null ? aReloj(hasta) : "final"})`.replaceAll(":", ".");
}
function descargar(blob, nombre) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = nombre;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
function mb(n) { return (n / 1048576).toFixed(0) + " MB"; }

/* ---------- Pestañas ---------- */
document.querySelectorAll("[data-pestana]").forEach((b) =>
  b.addEventListener("click", () => {
    document.querySelectorAll("[data-pestana]").forEach((x) => x.setAttribute("aria-selected", x === b));
    document.querySelectorAll(".panel").forEach((p) => (p.hidden = p.id !== b.dataset.pestana));
  })
);

/* ---------- Zonas de archivo (clic o arrastrar) ---------- */
function prepararZona(id) {
  const zona = $(`#${id}`), input = zona.querySelector("input"), etiqueta = zona.querySelector(".nombre");
  const poner = (f) => { zona.archivo = f; etiqueta.textContent = f ? `${f.name} · ${mb(f.size)}` : ""; zona.classList.toggle("lleno", !!f); };
  input.addEventListener("change", () => poner(input.files[0]));
  zona.addEventListener("dragover", (e) => { e.preventDefault(); zona.classList.add("encima"); });
  zona.addEventListener("dragleave", () => zona.classList.remove("encima"));
  zona.addEventListener("drop", (e) => { e.preventDefault(); zona.classList.remove("encima"); poner(e.dataTransfer.files[0]); });
  return () => zona.archivo;
}
const archivoTrans = prepararZona("zona-trans");
const archivoConv = prepararZona("zona-conv");

/* ---------- ffmpeg (para convertir y para audios raros) ---------- */
let ffWorker = null;
async function ejecutarFFmpeg(archivo, args, salida, estado, alAvanzar) {
  const ext = (archivo.name.match(/\.[^.]+$/) || [".bin"])[0].toLowerCase();
  const entrada = "entrada" + ext;
  estado("Leyendo el archivo…");
  const datos = await archivo.arrayBuffer();
  if (!ffWorker) ffWorker = new Worker(new URL("./ffmpeg-worker.js", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    ffWorker.onmessage = ({ data: m }) => {
      if (m.tipo === "estado") estado(m.texto);
      else if (m.tipo === "avance") alAvanzar && alAvanzar(Math.max(0, Math.min(1, m.valor)));
      else if (m.tipo === "fin") resolve(new Uint8Array(m.datos));
      else if (m.tipo === "error") { ffWorker.terminate(); ffWorker = null; reject(new Error(m.texto)); }
    };
    ffWorker.onerror = (e) => { ffWorker.terminate(); ffWorker = null; reject(new Error(e.message || "Error en el conversor.")); };
    ffWorker.postMessage({ datos, entrada, args: args(entrada), salida }, [datos]);
  });
}
function argsTramo({ desde, hasta }) {
  const a = [];
  if (desde != null) a.push("-ss", String(desde));
  if (hasta != null) a.push("-to", String(hasta));
  return a;
}

/* ---------- Audio a 16 kHz mono para el reconocimiento ---------- */
async function audio16k(archivo, tramo, estado) {
  const SR = 16000;
  let datos;
  try {
    estado("Leyendo el audio…");
    const ctx = new AudioContext({ sampleRate: SR });
    const buf = await ctx.decodeAudioData(await archivo.arrayBuffer());
    ctx.close();
    const n = buf.numberOfChannels;
    datos = new Float32Array(buf.length);
    for (let c = 0; c < n; c++) {
      const ch = buf.getChannelData(c);
      for (let i = 0; i < ch.length; i++) datos[i] += ch[i] / n;
    }
    const ini = Math.floor((tramo.desde || 0) * SR);
    const fin = tramo.hasta != null ? Math.min(datos.length, Math.floor(tramo.hasta * SR)) : datos.length;
    if (ini >= datos.length) throw new Error("El inicio del tramo es posterior al final del archivo.");
    return datos.slice(ini, fin);
  } catch (e) {
    if (String(e.message).includes("tramo")) throw e;
    // El navegador no sabe leer este formato: lo pasamos por el conversor.
    const wav = await ejecutarFFmpeg(archivo,
      (ent) => [...argsTramo(tramo), "-i", ent, "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "audio.raw"],
      "audio.raw", estado);
    return new Float32Array(wav.buffer, wav.byteOffset, Math.floor(wav.byteLength / 4));
  }
}

/* ---------- Transcribir ---------- */
let worker = null;
let frasesActuales = [];
let infoActual = {};

function textoTranscripcion() {
  const { titulo, tramo, modelo } = infoActual;
  const lineas = [
    `TRANSCRIPCIÓN: ${titulo}`,
    `Tramo: ${aReloj(tramo.desde || 0)} - ${tramo.hasta != null ? aReloj(tramo.hasta) : "final"}`,
    "Transcripción automática: revisa nombres propios y cifras antes de publicar.",
    "",
  ];
  let finAnterior = null;
  for (const f of frasesActuales) {
    if (finAnterior != null && f.ini - finAnterior >= 1.5) lineas.push("");
    lineas.push(`[${aReloj(f.ini)}] ${f.texto}`);
    finAnterior = f.fin;
  }
  return lineas.join("\n");
}

$("#btn-trans").addEventListener("click", async () => {
  const archivo = archivoTrans();
  const estado = (t) => ($("#estado-trans").textContent = t);
  const barra = $("#barra-trans");
  $("#error-trans").textContent = "";
  if (!archivo) { $("#error-trans").textContent = "Primero elige un archivo de audio o vídeo."; return; }
  let tramo;
  try { tramo = leerTramo("trans"); } catch (e) { $("#error-trans").textContent = e.message; return; }

  $("#btn-trans").disabled = true;
  $("#resultado-trans").hidden = false;
  $("#texto-trans").value = "";
  frasesActuales = [];
  infoActual = { titulo: nombreBase(archivo), tramo, sufijo: sufijoTramo(tramo) };
  barra.value = 0;
  const empezo = performance.now();

  try {
    const audio = await audio16k(archivo, tramo, estado);
    if (!worker) worker = new Worker(new URL("./whisper-worker.js", import.meta.url), { type: "module" });
    await new Promise((resolve, reject) => {
      worker.onmessage = ({ data: m }) => {
        if (m.tipo === "estado") estado(m.texto);
        else if (m.tipo === "descarga") {
          estado(`Descargando el reconocimiento de voz (solo la primera vez): ${mb(m.cargado)} de ${mb(m.total)}`);
          barra.value = m.cargado / m.total;
        } else if (m.tipo === "modelo") {
          infoActual.modelo = m.modelo;
          $("#aviso-gpu").hidden = m.webgpu || $("#calidad").value !== "alta";
          barra.value = 0;
        } else if (m.tipo === "parcial") {
          frasesActuales.push(...m.frases);
          $("#texto-trans").value = textoTranscripcion();
          $("#texto-trans").scrollTop = 1e9;
          barra.value = m.avance;
          estado(`Transcribiendo… ${Math.round(m.avance * 100)} %`);
        } else if (m.tipo === "fin") resolve();
        else if (m.tipo === "error") reject(new Error(m.texto));
      };
      worker.onerror = (e) => reject(new Error(e.message || "Error en el reconocimiento de voz."));
      worker.postMessage({ audio, desfase: tramo.desde || 0, calidad: $("#calidad").value }, [audio.buffer]);
    });
    const seg = Math.round((performance.now() - empezo) / 1000);
    estado(frasesActuales.length ? `Listo en ${aReloj(seg)}.` : "No se ha detectado voz en ese tramo.");
    barra.value = 1;
  } catch (e) {
    estado("");
    $("#error-trans").textContent = "No se ha podido transcribir: " + e.message;
    if (worker) { worker.terminate(); worker = null; }
  } finally {
    $("#btn-trans").disabled = false;
  }
});

$("#copiar-trans").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("#texto-trans").value);
  $("#copiar-trans").textContent = "¡Copiado!";
  setTimeout(() => ($("#copiar-trans").textContent = "Copiar texto"), 1500);
});
$("#bajar-trans").addEventListener("click", () => {
  const blob = new Blob(["﻿" + $("#texto-trans").value.replace(/\n/g, "\r\n")], { type: "text/plain;charset=utf-8" });
  descargar(blob, `${infoActual.titulo}${infoActual.sufijo}.txt`);
});

/* ---------- Convertir ---------- */
$("#btn-conv").addEventListener("click", async () => {
  const archivo = archivoConv();
  const estado = (t) => ($("#estado-conv").textContent = t);
  const barra = $("#barra-conv");
  $("#error-conv").textContent = "";
  if (!archivo) { $("#error-conv").textContent = "Primero elige un archivo."; return; }
  let tramo;
  try { tramo = leerTramo("conv"); } catch (e) { $("#error-conv").textContent = e.message; return; }
  const formato = document.querySelector("input[name=formato]:checked").value;
  const ext = (archivo.name.match(/\.([^.]+)$/) || [, ""])[1].toLowerCase();
  const salida = "salida." + formato;
  let args;
  if (formato === "mp3") {
    args = (ent) => [...argsTramo(tramo), "-i", ent, "-vn", "-c:a", "libmp3lame", "-q:a", "2", salida];
  } else if (["mp4", "m4v", "mov"].includes(ext)) {
    // Ya es MP4: recortamos sin recodificar (rápido).
    args = (ent) => [...argsTramo(tramo), "-i", ent, "-c", "copy", "-movflags", "+faststart", salida];
  } else {
    args = (ent) => [...argsTramo(tramo), "-i", ent, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "23",
      "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", salida];
  }

  $("#btn-conv").disabled = true;
  barra.hidden = false;
  barra.value = 0;
  try {
    const datos = await ejecutarFFmpeg(archivo, args, salida, estado, (p) => {
      barra.value = p;
      estado(`Convirtiendo… ${Math.round(p * 100)} %`);
    });
    const nombre = `${nombreBase(archivo)}${sufijoTramo(tramo)}.${formato}`;
    descargar(new Blob([datos], { type: formato === "mp3" ? "audio/mpeg" : "video/mp4" }), nombre);
    estado(`Listo: «${nombre}» está en tu carpeta de Descargas.`);
    barra.value = 1;
  } catch (e) {
    estado("");
    $("#error-conv").textContent = "No se ha podido convertir: " + e.message;
  } finally {
    $("#btn-conv").disabled = false;
  }
});

/* ---------- Acortar cita ---------- */
function peticionCita() {
  const quien = $("#cita-quien").value.trim() || "la persona entrevistada";
  const cita = $("#cita-texto").value.trim();
  const largo = $("#cita-largo").value.trim();
  return `Eres editor de un periódico. Acorta esta cita de ${quien} a ${largo ? largo + " palabras como máximo" : "lo más breve posible"}.
Reglas: usa solo sus palabras textuales y en el mismo orden, sin cambiar ni añadir ninguna. Puedes suprimir fragmentos, muletillas y repeticiones, y cada supresión en medio de la cita se marca con (...). No alteres el sentido ni saques nada de contexto.
Dame 3 opciones de distinta longitud, cada una entre comillas « », y nada más.

Cita: «${cita}»`;
}
$("#btn-cita").addEventListener("click", async () => {
  $("#error-cita").textContent = "";
  if (!$("#cita-texto").value.trim()) { $("#error-cita").textContent = "Pega primero la frase."; return; }
  const p = peticionCita();
  try { await navigator.clipboard.writeText(p); } catch {}
  window.open("https://claude.ai/new?q=" + encodeURIComponent(p), "_blank", "noopener");
  $("#estado-cita").textContent = "Se ha abierto Claude con la petición escrita: revísala y pulsa Enviar. (También está copiada, por si hay que pegarla con Ctrl+V.)";
});
