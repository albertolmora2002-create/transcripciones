// Conversor (ffmpeg compilado para el navegador), en un hilo aparte.
const CORE = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.js";
let core = null;

async function cargar() {
  if (core) return core;
  const crear = (await import(CORE)).default;
  const wasmURL = CORE.replace(/\.js$/, ".wasm");
  core = await crear({
    mainScriptUrlOrBlob: `${CORE}#${btoa(JSON.stringify({ wasmURL, workerURL: "" }))}`,
  });
  core.setLogger(() => {});
  core.setProgress(({ progress }) => self.postMessage({ tipo: "avance", valor: progress }));
  return core;
}

self.onmessage = async ({ data }) => {
  const { datos, entrada, args, salida } = data;
  try {
    self.postMessage({ tipo: "estado", texto: "Cargando el conversor (unos 30 MB, solo la primera vez)…" });
    const f = await cargar();
    self.postMessage({ tipo: "estado", texto: "Procesando…" });
    f.FS.writeFile(entrada, new Uint8Array(datos));
    f.setTimeout(-1);
    f.exec(...args);
    const ret = f.ret;
    f.reset();
    try { f.FS.unlink(entrada); } catch {}
    if (ret !== 0) throw new Error("El conversor no ha podido procesar este archivo.");
    const out = f.FS.readFile(salida);
    try { f.FS.unlink(salida); } catch {}
    self.postMessage({ tipo: "fin", datos: out.buffer }, [out.buffer]);
  } catch (e) {
    self.postMessage({ tipo: "error", texto: String(e && e.message ? e.message : e) });
  }
};
