// Reconocimiento de voz en el navegador (Whisper), en un hilo aparte para no bloquear la página.
import { pipeline, env } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js";

env.allowLocalModels = false;

let transcriptor = null;
let modeloCargado = null;

async function tieneWebGPU() {
  try {
    if (!navigator.gpu) return false;
    const adaptador = await navigator.gpu.requestAdapter();
    return !!adaptador;
  } catch {
    return false;
  }
}

async function cargar(calidad) {
  const webgpu = await tieneWebGPU();
  // Calidad alta solo es viable con tarjeta gráfica (WebGPU). Sin ella, usamos el modelo pequeño.
  const usarTurbo = calidad === "alta" && webgpu;
  const modelo = usarTurbo ? "onnx-community/whisper-large-v3-turbo" : "onnx-community/whisper-small";
  const clave = modelo + (webgpu ? "|gpu" : "|cpu");
  if (transcriptor && modeloCargado === clave) return { modelo, webgpu };

  const progreso = {};
  const opciones = {
    device: webgpu ? "webgpu" : "wasm",
    dtype: webgpu
      ? { encoder_model: "fp16", decoder_model_merged: "q4" }
      : { encoder_model: "q8", decoder_model_merged: "q8" },
    progress_callback: (p) => {
      if (p.status === "progress" && p.total) {
        progreso[p.file] = [p.loaded, p.total];
        let cargado = 0, total = 0;
        for (const [l, t] of Object.values(progreso)) { cargado += l; total += t; }
        self.postMessage({ tipo: "descarga", cargado, total });
      }
    },
  };
  transcriptor = await pipeline("automatic-speech-recognition", modelo, opciones);
  modeloCargado = clave;
  return { modelo, webgpu };
}

// Elige dónde cortar cada trozo: el momento más silencioso entre los segundos 22 y 30,
// para no partir palabras por la mitad.
function corte(audio, inicio, trozo, SR) {
  const limite = inicio + trozo;
  if (limite >= audio.length) return audio.length;
  const ventana = Math.floor(SR * 0.2);
  let mejor = limite, menor = Infinity;
  for (let p = inicio + 22 * SR; p + ventana <= limite; p += ventana / 2) {
    let suma = 0;
    for (let i = p; i < p + ventana; i += 4) suma += audio[i] * audio[i];
    if (suma < menor) { menor = suma; mejor = p + ventana / 2; }
  }
  return Math.floor(mejor);
}

self.onmessage = async (e) => {
  const { audio, desfase, calidad } = e.data;
  try {
    self.postMessage({ tipo: "estado", texto: "Preparando el reconocimiento de voz…" });
    const info = await cargar(calidad);
    self.postMessage({ tipo: "modelo", ...info });
    self.postMessage({ tipo: "estado", texto: "Transcribiendo…" });

    // Trozos de 30 s, para poder mostrar el avance.
    const SR = 16000, TROZO = 30 * SR;
    const total = audio.length;
    const frases = [];
    let inicio = 0;
    while (inicio < total) {
      const fin = corte(audio, inicio, TROZO, SR);
      const trozo = audio.subarray(inicio, fin);
      if (trozo.length < SR / 2) break;
      const r = await transcriptor(trozo, {
        language: "spanish",
        task: "transcribe",
        return_timestamps: true,
      });
      const base = desfase + inicio / SR;
      const chunks = r.chunks && r.chunks.length ? r.chunks : [{ timestamp: [0, trozo.length / SR], text: r.text }];
      const nuevas = [];
      for (const c of chunks) {
        const texto = (c.text || "").trim();
        if (!texto) continue;
        const ini = base + (c.timestamp[0] ?? 0);
        const fin = base + (c.timestamp[1] ?? trozo.length / SR);
        nuevas.push({ ini, fin, texto });
      }
      frases.push(...nuevas);
      self.postMessage({ tipo: "parcial", frases: nuevas, avance: Math.min(1, fin / total) });
      inicio = fin;
    }
    self.postMessage({ tipo: "fin", frases });
  } catch (err) {
    self.postMessage({ tipo: "error", texto: String(err && err.message ? err.message : err) });
  }
};
