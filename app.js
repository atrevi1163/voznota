/* VozNota · versión de prueba 0.2.3 (uso personal)
   Graba con el micrófono, transcribe con el reconocimiento de voz de Chrome
   y analiza el texto con Claude usando la clave del usuario. */
'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
const fmtTime = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600); return (h ? h + ':' : '') + pad(Math.floor(s / 60) % 60) + ':' + pad(s % 60); };
const fmtDate = (ms) => new Date(ms).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const TPL_NAMES = { junta: 'Junta', clase: 'Clase', entrevista: 'Entrevista', llamada: 'Llamada', ideas: 'Ideas' };

/* ---------- Ajustes ---------- */
const DEFAULTS = { key: '', model: 'claude-haiku-5-5', lang: 'es-MX', audio: true, consent: true, mode: 'live', aai: '' };
function getSettings() { try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem('vn_settings') || '{}') }; } catch { return { ...DEFAULTS }; } }
function saveSettings(s) { localStorage.setItem('vn_settings', JSON.stringify(s)); }

/* ---------- Base de datos local (IndexedDB) ---------- */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('voznota', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('recs', { keyPath: 'id' });
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error || new Error('No se pudo abrir la base de datos'));
      r.onblocked = () => rej(new Error('La base de datos está bloqueada por otra pestaña de VozNota. Ciérrala y reintenta.'));
      setTimeout(() => rej(new Error('La base de datos no respondió.')), 6000);
    });
  },
  tx(mode) { return this.db.transaction('recs', mode).objectStore('recs'); },
  all() { return new Promise((res, rej) => { const r = this.tx('readonly').getAll(); r.onsuccess = () => res(r.result.sort((a, b) => b.created - a.created)); r.onerror = () => rej(r.error); }); },
  get(id) { return new Promise((res, rej) => { const r = this.tx('readonly').get(id); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); },
  put(o) { return new Promise((res, rej) => { const r = this.tx('readwrite').put(o); r.onsuccess = () => res(); r.onerror = () => rej(r.error); }); },
  del(id) { return new Promise((res, rej) => { const r = this.tx('readwrite').delete(id); r.onsuccess = () => res(); r.onerror = () => rej(r.error); }); },
  clear() { return new Promise((res, rej) => { const r = this.tx('readwrite').clear(); r.onsuccess = () => res(); r.onerror = () => rej(r.error); }); },
};

/* ---------- Utilidades de interfaz ---------- */
let toastTimer;
function toast(msg, ms = 3500) { const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), ms); }
function busy(on, msg) { $('#busy').classList.toggle('hidden', !on); if (msg) $('#busy-msg').textContent = msg; }
function show(id, push = true) {
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === id));
  window.scrollTo(0, 0);
  if (push && id !== 'v-home') history.pushState({ v: id }, '');
}
window.addEventListener('popstate', () => {
  if ($('#v-rec').classList.contains('active')) { history.pushState({ v: 'v-rec' }, ''); toast('Detén la grabación primero'); return; }
  show('v-home', false); renderList();
});
function ask(dlg) { return new Promise((res) => { const d = $(dlg); d.returnValue = ''; d.showModal(); d.addEventListener('close', () => res(d.returnValue), { once: true }); }); }

/* ---------- Claude ---------- */
async function claudeRequest(payload) {
  const s = getSettings();
  if (!s.key) throw new Error('Falta tu clave de Anthropic. Agrégala en Ajustes.');
  let r;
  try {
    r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': s.key,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({ model: s.model, ...payload }),
    });
  } catch (e) { throw new Error('Sin conexión con Anthropic. Revisa tu internet.'); }
  let data = {};
  try { data = await r.json(); } catch {}
  if (!r.ok) {
    const m = data?.error?.message || '';
    if (r.status === 401) throw new Error('La clave de API no es válida. Revísala en Ajustes.');
    if (r.status === 404) throw new Error('El modelo no está disponible para tu cuenta. Prueba con otro en Ajustes.');
    if (r.status === 429) throw new Error('Demasiadas solicitudes seguidas. Espera un minuto y vuelve a intentar.');
    if (/credit|balance|billing/i.test(m)) throw new Error('Tu cuenta de Anthropic no tiene crédito. Recárgala en console.anthropic.com.');
    if (/too long|context|prompt is too long/i.test(m)) throw new Error('El texto es demasiado largo para analizarlo de una vez. Prueba con una parte.');
    throw new Error('Error de Anthropic (' + r.status + '): ' + m);
  }
  return data;
}
async function callClaude(system, user, maxTokens = 4000) {
  const data = await claudeRequest({ max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] });
  return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}
/* Pide la respuesta como herramienta: la API entrega un objeto ya armado, sin errores de formato. */
async function callClaudeJSON(system, user, name, schema, maxTokens = 8000) {
  const data = await claudeRequest({
    max_tokens: maxTokens, system,
    tools: [{ name, description: 'Guarda el resultado estructurado.', input_schema: schema }],
    tool_choice: { type: 'tool', name },
    messages: [{ role: 'user', content: user }],
  });
  const block = (data.content || []).find((b) => b.type === 'tool_use');
  if (data.stop_reason === 'max_tokens') throw new Error('El resultado fue demasiado largo y se cortó. Prueba con un texto más corto o con el modelo Sonnet.');
  if (!block || !block.input) {
    const txt = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    return parseJSON(txt);
  }
  return block.input;
}
function parseJSON(text) {
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('La IA no devolvió el formato esperado. Intenta de nuevo.');
  try { return JSON.parse(text.slice(a, b + 1)); }
  catch { throw new Error('La respuesta de la IA llegó con un formato dañado. Toca ⋯ → Volver a analizar.'); }
}
const STR = { type: 'string' }, LIST = { type: 'array', items: { type: 'string' } };
const ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    titulo: STR, idioma: STR, resumen: STR, ideas_clave: LIST, acuerdos: LIST,
    pendientes: { type: 'array', items: { type: 'object', properties: { tarea: STR, responsable: STR, fecha: STR }, required: ['tarea'] } },
    preguntas_abiertas: LIST,
    participantes: { type: 'array', items: { type: 'object', properties: { nombre: STR, nota: STR }, required: ['nombre'] } },
    mapa: { type: 'object', properties: { tema: STR, ramas: { type: 'array', items: { type: 'object', properties: { nombre: STR, ideas: LIST }, required: ['nombre', 'ideas'] } } }, required: ['tema', 'ramas'] },
  },
  required: ['titulo', 'resumen', 'ideas_clave', 'acuerdos', 'pendientes', 'preguntas_abiertas', 'participantes', 'mapa'],
};
const TRANSLATION_SCHEMA = {
  type: 'object',
  properties: { titulo: STR, resumen: STR, etiqueta_pendientes: STR, pendientes: LIST },
  required: ['titulo', 'resumen', 'etiqueta_pendientes', 'pendientes'],
};

const TPL_HINT = {
  junta: 'Es una junta de trabajo: prioriza acuerdos, pendientes con responsable y fecha, y decisiones.',
  clase: 'Es una clase o curso: prioriza conceptos clave, definiciones y preguntas de repaso (ponlas en preguntas_abiertas).',
  entrevista: 'Es una entrevista: prioriza las declaraciones importantes y citas textuales relevantes (ponlas en ideas_clave entre comillas angulares « »).',
  llamada: 'Es una llamada: prioriza qué se pidió, qué se prometió y los siguientes pasos.',
  ideas: 'Son ideas dictadas por una sola persona: ordénalas por tema, quita repeticiones y propone siguientes pasos.',
};
const ANALYSIS_SYSTEM = `Eres el asistente de análisis de VozNota. Recibes la transcripción automática de una conversación (puede tener errores de reconocimiento de voz, sin puntuación y sin marcar quién habla).
Entrega el resultado con la herramienta guardar_analisis, con esta estructura:
{"titulo": "título corto de 3 a 7 palabras",
 "idioma": "idioma principal detectado",
 "resumen": "resumen de 3 a 6 oraciones",
 "ideas_clave": ["..."],
 "acuerdos": ["..."],
 "pendientes": [{"tarea": "...", "responsable": "nombre o vacío", "fecha": "fecha o plazo mencionado, o vacío"}],
 "preguntas_abiertas": ["..."],
 "participantes": [{"nombre": "nombre o 'Persona 1'", "nota": "qué papel tuvo, deducido del contexto"}],
 "mapa": {"tema": "tema central", "ramas": [{"nombre": "subtema", "ideas": ["idea corta"]}]}}
Reglas: escribe en español. Sé conciso: máximo 12 ideas clave, 15 pendientes y 10 preguntas, aunque el texto sea largo. No inventes datos que no estén en la transcripción; si algo no se menciona, deja la lista vacía. Si la transcripción marca hablantes (Persona A, Persona B…), úsalos en participantes y, si el contexto lo permite, deduce su nombre real (indica que es una suposición). Si no marca hablantes, dedúcelos solo del contexto. El mapa debe tener de 3 a 6 ramas con 1 a 4 ideas cada una. Corrige mentalmente los errores obvios del reconocimiento de voz.`;

async function analyze(rec) {
  const text = transcriptText(rec);
  const words = text.replace(/\[[0-9:]+\]/g, ' ').trim().split(/\s+/).filter(Boolean).length;
  if (words < 4) throw new Error(words === 0
    ? 'No se captó texto. En Ajustes desactiva “Guardar también el audio” y vuelve a intentar.'
    : 'Solo se captaron ' + words + ' palabra(s). Revisa la pestaña Texto; si falta casi todo, en Ajustes desactiva “Guardar también el audio”.');
  const user = `Plantilla: ${TPL_NAMES[rec.tpl] || 'Junta'}. ${TPL_HINT[rec.tpl] || ''}\nDuración: ${fmtTime(rec.duration || 0)}.\nMarcadores puestos por el usuario: ${(rec.marks || []).map((m) => fmtTime(m)).join(', ') || 'ninguno'}.\n\nTRANSCRIPCIÓN:\n${text}`;
  rec.analysis = await callClaudeJSON(ANALYSIS_SYSTEM, user, 'guardar_analisis', ANALYSIS_SCHEMA, 8000);
  if (!rec.titleEdited && rec.analysis.titulo) rec.title = rec.analysis.titulo;
  rec.analyzedAt = Date.now();
  await DB.put(rec);
  return rec;
}
function transcriptText(rec) {
  if (rec.importedText) return rec.importedText;
  return (rec.segments || []).map((s) => `[${fmtTime(s.t)}] ${s.speaker ? 'Persona ' + s.speaker + ': ' : ''}${s.text}`).join('\n');
}

/* ---------- Lista de inicio ---------- */
async function renderList() {
  const s = getSettings();
  $('#key-warning').classList.toggle('hidden', !!s.key);
  const q = $('#q').value.trim().toLowerCase();
  let recs = [];
  try { recs = (await DB.all()).filter((r) => r && r.id); }
  catch (e) { toast('No se pudieron leer las grabaciones: ' + e.message, 6000); }
  if (q) recs = recs.filter((r) => (String(r.title || '') + ' ' + transcriptText(r) + ' ' + JSON.stringify(r.analysis || {})).toLowerCase().includes(q));
  const list = $('#list');
  list.innerHTML = recs.map((r) => { try {
    const tag = (TPL_NAMES[r.tpl] || 'J').slice(0, 2).toUpperCase();
    const st = r.analysis ? '<span class="st">Listo</span>' : '<span class="st pend">Sin analizar</span>';
    return `<button class="item" data-id="${esc(r.id)}"><span class="badge">${esc(tag)}</span><span class="info"><span class="t">${esc(r.title)}</span><span class="m">${esc(fmtDate(r.created))} · ${esc(fmtTime(r.duration || 0))} · ${esc(TPL_NAMES[r.tpl] || '')}</span></span>${st}</button>`;
  } catch (e) { return ''; } }).join('');
  $('#empty').classList.toggle('hidden', recs.length > 0 || !!q);
  list.querySelectorAll('.item').forEach((b) => b.addEventListener('click', () => openDetail(b.dataset.id)));
}

/* ---------- Grabación ---------- */
const R = { active: false, paused: false, start: 0, pausedAt: 0, pausedTotal: 0, segments: [], interim: '', marks: [], recog: null, media: null, chunks: [], stream: null, timer: null, wake: null, tpl: 'junta', recogError: '' };
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const elapsed = () => ((R.paused ? R.pausedAt : Date.now()) - R.start - R.pausedTotal) / 1000;

async function startRecording() {
  const s = getSettings();
  const hq = s.mode === 'hq';
  if (hq && !s.aai) { toast('Para el modo alta calidad agrega tu clave de AssemblyAI en Ajustes.', 6000); return; }
  if (!hq && !SR) { toast('Este navegador no tiene reconocimiento de voz. Abre la app en Google Chrome.', 6000); return; }
  if (s.consent) { const v = await ask('#dlg-consent'); if (v !== 'ok') return; }
  Object.assign(R, { active: true, paused: false, start: Date.now(), pausedAt: 0, pausedTotal: 0, segments: [], interim: '', marks: [], chunks: [], recogError: '', tpl: $('#tpl').value, hq, media: null, stream: null });
  $('#rec-tpl').textContent = TPL_NAMES[R.tpl];
  $('#live').innerHTML = hq ? '<p>Grabando en <strong>alta calidad</strong>. La transcripción, con cada persona separada, se hace al terminar.</p><div class="meter"><div id="meter-bar"></div></div><p class="interim">Deja el teléfono cerca de quienes hablan.</p>' : '<span class="interim">Empieza a hablar…</span>';
  $('#marks').innerHTML = '';
  $('#rec-sub').textContent = (hq ? 'Alta calidad · ' : 'Escuchando · ') + ($('#set-lang').selectedOptions[0]?.textContent || '');
  setPausedUI(false);
  show('v-rec');

  if (hq) {
    try {
      R.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true } });
      R.media = new MediaRecorder(R.stream);
      R.media.ondataavailable = (e) => { if (e.data && e.data.size) R.chunks.push(e.data); };
      R.media.start(5000);
      startMeter(R.stream);
    } catch (e) { R.active = false; history.back(); toast('No se pudo usar el micrófono. Revisa el permiso en Chrome.', 6000); return; }
  } else if (IS_ANDROID) {
    // En Android el reconocedor de voz necesita el micrófono para él solo: pedimos el permiso y lo soltamos.
    try { const st = await navigator.mediaDevices.getUserMedia({ audio: true }); st.getTracks().forEach((t) => t.stop()); }
    catch (e) { R.active = false; history.back(); toast('Chrome no tiene permiso del micrófono. Toca el candado junto a la dirección → Permisos → Micrófono → Permitir.', 9000); return; }
    await new Promise((r) => setTimeout(r, 250));
  } else if (s.audio && navigator.mediaDevices?.getUserMedia && window.MediaRecorder) {
    try {
      R.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      R.media = new MediaRecorder(R.stream);
      R.media.ondataavailable = (e) => { if (e.data && e.data.size) R.chunks.push(e.data); };
      R.media.start(5000);
    } catch (e) { R.media = null; toast('No se pudo guardar el audio; solo se guardará el texto.'); }
  }
  hint('');
  R.heard = false;
  if (!hq) {
    startRecognition(s.lang);
    setTimeout(() => { if (R.active && !R.paused && !R.heard) hint(R.recogError ? recogMsg(R.recogError) : 'No está llegando voz al reconocedor. Habla cerca del teléfono. Si sigue igual, ve a Ajustes → Probar micrófono.'); }, 12000);
  }
  try { R.wake = await navigator.wakeLock?.request('screen'); } catch {}
  R.timer = setInterval(() => { $('#rec-time').textContent = fmtTime(elapsed()); }, 500);
}

const IS_ANDROID = /Android/i.test(navigator.userAgent);
function hint(t) { const h = $('#rec-hint'); if (!h) return; h.textContent = t; h.classList.toggle('hidden', !t); }
function recogMsg(err) {
  return ({
    'not-allowed': 'Chrome no tiene permiso del micrófono. Toca el candado junto a la dirección → Permisos → Micrófono → Permitir.',
    'service-not-allowed': 'El reconocimiento de voz está desactivado. Revisa que la app Google esté instalada y actualizada, y que Chrome tenga permiso del micrófono.',
    'audio-capture': 'Otra app está usando el micrófono (llamada, grabadora, asistente). Ciérrala y vuelve a intentar.',
    'network': 'El reconocimiento de voz necesita internet. Revisa tu conexión.',
    'language-not-supported': 'El idioma elegido no está disponible en el reconocimiento de voz de este teléfono.',
  })[err] || ('El reconocimiento de voz falló (' + err + ').');
}
/* En Android el reconocedor se detiene en cada pausa. Guardamos la frase completa (confirmada + pendiente)
   al terminar cada tramo, para no perder palabras, y lo reiniciamos de inmediato. */
function commitSession() {
  const t = ((R.sessFinal || '') + ' ' + (R.interim || '')).replace(/\s+/g, ' ').trim();
  if (t) R.segments.push({ t: R.sessStart ?? elapsed(), text: t });
  R.sessFinal = ''; R.interim = ''; R.sessStart = null;
}
function startRecognition(lang) {
  const rg = new SR();
  rg.lang = lang; rg.continuous = !IS_ANDROID; rg.interimResults = true; rg.maxAlternatives = 1;
  R.sessFinal = ''; R.interim = ''; R.sessStart = null;
  rg.onresult = (ev) => {
    let fin = '', interim = '';
    for (let i = 0; i < ev.results.length; i++) {
      const res = ev.results[i];
      if (res.isFinal) fin += ' ' + res[0].transcript; else interim += ' ' + res[0].transcript;
    }
    if (R.sessStart == null) R.sessStart = elapsed();
    if (!R.heard) { R.heard = true; hint(''); }
    R.sessFinal = fin.trim(); R.interim = interim.trim();
    if (!IS_ANDROID && R.sessFinal.length > 600 && !R.interim) { commitSession(); try { rg.abort(); } catch {} }
    renderLive();
  };
  rg.onerror = (ev) => {
    R.recogError = ev.error;
    if (ev.error !== 'no-speech' && ev.error !== 'aborted') hint(recogMsg(ev.error));
  };
  rg.onend = () => {
    commitSession(); renderLive();
    if (R.active && !R.paused && !['not-allowed', 'service-not-allowed'].includes(R.recogError)) {
      R.recogError = '';
      setTimeout(() => { if (R.active && !R.paused) { try { rg.start(); } catch {} } }, 30);
    }
  };
  R.recog = rg;
  try { rg.start(); } catch {}
}
function renderLive() {
  const last = R.segments.slice(-30).map((s) => esc(s.text)).join(' ') + (R.sessFinal ? ' ' + esc(R.sessFinal) : '');
  $('#live').innerHTML = (last.trim() || '') + (R.interim ? ' <span class="interim">' + esc(R.interim) + '</span>' : '') || '<span class="interim">Empieza a hablar…</span>';
  $('#live').scrollTop = 1e9;
}
function startMeter(stream) {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const an = ctx.createAnalyser(); an.fftSize = 512;
    ctx.createMediaStreamSource(stream).connect(an);
    const buf = new Uint8Array(an.fftSize);
    R.audioCtx = ctx;
    const tick = () => {
      if (!R.active) { ctx.close().catch(() => {}); return; }
      an.getByteTimeDomainData(buf);
      let peak = 0; for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
      const bar = document.getElementById('meter-bar'); if (bar) bar.style.width = Math.min(100, Math.round(peak / 128 * 180)) + '%';
      requestAnimationFrame(tick);
    };
    tick();
  } catch {}
}
function setPausedUI(p) { $('#rec-dot').classList.toggle('paused', p); $('#rec-status').textContent = p ? 'En pausa' : 'Grabando'; $('#rec-pause').textContent = p ? 'Seguir' : 'Pausa'; }
function togglePause() {
  if (!R.active) return;
  if (!R.paused) {
    R.paused = true; R.pausedAt = Date.now();
    try { R.recog?.stop(); } catch {}
    commitSession(); try { R.media?.pause(); } catch {}
  } else {
    R.pausedTotal += Date.now() - R.pausedAt; R.paused = false;
    try { R.media?.resume(); } catch {} try { R.recog?.start(); } catch {}
  }
  setPausedUI(R.paused);
}
function addMark() { if (!R.active) return; const t = elapsed(); R.marks.push(t); $('#marks').insertAdjacentHTML('beforeend', `<span>★ ${fmtTime(t)}</span>`); toast('Marcador agregado', 1500); }

async function stopRecording(save = true) {
  if (!R.active) return;
  const duration = elapsed();
  R.active = false; clearInterval(R.timer);
  const rgStop = R.recog; R.recog = null;
  if (rgStop) { rgStop.onend = null; rgStop.onresult = null; try { rgStop.abort(); } catch {} }
  commitSession();
  let audioBlob = null;
  if (R.media && R.media.state !== 'inactive') {
    await new Promise((res) => { R.media.onstop = res; try { R.media.stop(); } catch { res(); } });
    if (R.chunks.length) audioBlob = new Blob(R.chunks, { type: R.media.mimeType || 'audio/webm' });
  }
  R.stream?.getTracks().forEach((t) => t.stop());
  try { await R.wake?.release(); } catch {}
  if (!save) { history.back(); return; }
  const rec = { id: 'r' + Date.now(), created: R.start, title: TPL_NAMES[R.tpl] + ' ' + fmtDate(R.start), tpl: R.tpl, duration, lang: getSettings().lang, segments: R.segments, marks: R.marks, audio: audioBlob, analysis: null, translations: {}, chat: [], done: {} };
  await DB.put(rec);
  show('v-home', false); history.replaceState(null, '');
  if (R.hq) {
    if (!audioBlob) { toast('No se grabó audio. Revisa el permiso del micrófono.', 7000); renderList(); return; }
    await runHQ(rec); return;
  }
  if (!rec.segments.length) { toast('No se captó texto. Revisa el micrófono o desactiva “Guardar también el audio”.', 7000); renderList(); return; }
  await runAnalysis(rec);
}

/* ---------- Transcripción de alta calidad (AssemblyAI) ---------- */
async function aai(path, opts = {}) {
  const key = getSettings().aai;
  if (!key) throw new Error('Falta tu clave de AssemblyAI. Agrégala en Ajustes.');
  let r;
  try { r = await fetch('https://api.assemblyai.com' + path, { ...opts, headers: { authorization: key, ...(opts.headers || {}) } }); }
  catch { throw new Error('Sin conexión con AssemblyAI. Revisa tu internet.'); }
  let d = {}; try { d = await r.json(); } catch {}
  if (r.status === 401) throw new Error('La clave de AssemblyAI no es válida. Revísala en Ajustes.');
  if (!r.ok) throw new Error('Error de AssemblyAI (' + r.status + '): ' + (d.error || ''));
  return d;
}
async function transcribeHQ(rec) {
  busy(true, 'Subiendo el audio…');
  const up = await aai('/v2/upload', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: rec.audio });
  busy(true, 'Transcribiendo y separando voces…');
  const lang = (rec.lang || getSettings().lang || 'es').slice(0, 2);
  let t = await aai('/v2/transcript', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ audio_url: up.upload_url, speaker_labels: true, language_code: lang }) });
  const t0 = Date.now();
  while (t.status !== 'completed' && t.status !== 'error') {
    if (Date.now() - t0 > 30 * 60 * 1000) throw new Error('La transcripción tardó demasiado. Intenta de nuevo más tarde.');
    await new Promise((res) => setTimeout(res, 3000));
    t = await aai('/v2/transcript/' + t.id);
    busy(true, 'Transcribiendo y separando voces… ' + fmtTime((Date.now() - t0) / 1000));
  }
  if (t.status === 'error') throw new Error('AssemblyAI no pudo transcribir: ' + (t.error || 'error desconocido'));
  const utt = t.utterances || [];
  const segs = utt.length ? utt.map((u) => ({ t: u.start / 1000, text: u.text, speaker: u.speaker })) : (t.text ? [{ t: 0, text: t.text }] : []);
  if (rec.segments?.length && !rec.engine) rec.liveSegments = rec.segments;
  rec.segments = segs; rec.engine = 'assemblyai'; rec.analysis = null; rec.translations = {};
  await DB.put(rec);
  if (!segs.length) throw new Error('No se detectó voz en el audio.');
}
async function runHQ(rec) {
  try { await transcribeHQ(rec); }
  catch (e) { busy(false); toast(e.message, 8000); openDetail(rec.id); return; }
  await runAnalysis(rec);
}

async function runAnalysis(rec) {
  busy(true, 'Analizando con IA…');
  try { await analyze(rec); toast('Análisis listo'); }
  catch (e) { toast(e.message, 7000); }
  finally { busy(false); }
  openDetail(rec.id);
}

/* ---------- Detalle ---------- */
let cur = null, curTab = 'resumen', audioURL = null;
async function openDetail(id) {
  cur = await DB.get(id); if (!cur) return;
  curTab = 'resumen';
  $('#det-title').textContent = cur.title;
  $('#det-meta').textContent = `${fmtDate(cur.created)} · ${fmtTime(cur.duration || 0)} · ${TPL_NAMES[cur.tpl] || ''}`;
  const a = $('#det-audio');
  if (audioURL) URL.revokeObjectURL(audioURL);
  if (cur.audio) { audioURL = URL.createObjectURL(cur.audio); a.src = audioURL; a.classList.remove('hidden'); } else { a.removeAttribute('src'); a.classList.add('hidden'); }
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === curTab));
  if (!$('#v-det').classList.contains('active')) show('v-det');
  renderTab();
}
const list = (arr) => (arr && arr.length ? '<ul>' + arr.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul>' : '<p class="fine">Nada que destacar.</p>');
const COLORS = [['#3446C8', '#EEF0FC'], ['#C2661C', '#FCF0E5'], ['#1F7A52', '#E6F4EC'], ['#7D2A87', '#F6EAF7'], ['#B3261E', '#FDF0F0'], ['#5B616E', '#F0F0EC']];
const LANGS = [['en', 'English'], ['pt', 'Português'], ['de', 'Deutsch'], ['fr', 'Français'], ['it', 'Italiano'], ['zh', '中文'], ['ko', '한국어'], ['ru', 'Русский'], ['ja', '日本語']];
let trLang = 'en';

function needAnalysis() {
  return `<div class="card"><h2>Sin análisis</h2><p>Esta grabación aún no se analiza.</p><button class="btn-pri" id="do-analyze">Analizar ahora</button></div>`;
}
function renderTab() {
  const body = $('#det-body'), A = cur.analysis;
  if (curTab === 'texto') {
    const segs = cur.importedText ? `<div class="seg">${esc(cur.importedText)}</div>` : (cur.segments || []).map((s) => `<div class="seg">${s.speaker ? `<span class="spk spk-${esc(s.speaker)}">Persona ${esc(s.speaker)}</span>` : ''}<span class="ts">${fmtTime(s.t)}</span>${esc(s.text)}</div>`).join('') || '<p class="fine">Sin texto.</p>';
    body.innerHTML = `<div class="card"><h2>Transcripción</h2>${segs}</div>`;
  } else if (!A) {
    body.innerHTML = needAnalysis();
    $('#do-analyze').onclick = () => runAnalysis(cur);
  } else if (curTab === 'resumen') {
    const tasks = (A.pendientes || []).map((t, i) => `<label class="task ${cur.done?.[i] ? 'done' : ''}"><input type="checkbox" data-i="${i}" ${cur.done?.[i] ? 'checked' : ''}><span><span class="tt">${esc(t.tarea)}</span><small>${esc([t.responsable, t.fecha].filter(Boolean).join(' · ') || 'Sin responsable')}</small></span></label>`).join('') || '<p class="fine">No se detectaron pendientes.</p>';
    const ppl = (A.participantes || []).map((p) => `<li><strong>${esc(p.nombre)}</strong>${p.nota ? ' — ' + esc(p.nota) : ''}</li>`).join('');
    body.innerHTML = `<div class="card"><h2>Resumen</h2><p>${esc(A.resumen)}</p></div>
      <div class="card"><h2>Pendientes</h2>${tasks}</div>
      <div class="card"><h2>Ideas clave</h2>${list(A.ideas_clave)}</div>
      ${A.acuerdos?.length ? `<div class="card"><h2>Acuerdos</h2>${list(A.acuerdos)}</div>` : ''}
      ${A.preguntas_abiertas?.length ? `<div class="card"><h2>Preguntas abiertas</h2>${list(A.preguntas_abiertas)}</div>` : ''}
      ${ppl ? `<div class="card"><h2>Participantes (deducidos)</h2><ul>${ppl}</ul></div>` : ''}`;
    body.querySelectorAll('.task input').forEach((c) => c.addEventListener('change', async () => { cur.done = cur.done || {}; cur.done[c.dataset.i] = c.checked; c.closest('.task').classList.toggle('done', c.checked); await DB.put(cur); }));
  } else if (curTab === 'mapa') {
    const m = A.mapa || { tema: cur.title, ramas: [] };
    const br = (m.ramas || []).map((r, i) => { const [c, t] = COLORS[i % COLORS.length]; return `<div class="branch"><div class="bname" style="--c:${c};--t:${t}">${esc(r.nombre)}</div><div class="kids">${(r.ideas || []).map((k) => `<span>${esc(k)}</span>`).join('')}</div></div>`; }).join('');
    body.innerHTML = `<div class="root">${esc(m.tema || cur.title)}</div><div class="tree">${br}</div>`;
  } else if (curTab === 'traducir') {
    const tr = cur.translations?.[trLang];
    body.innerHTML = `<div class="langs">${LANGS.map(([c, n]) => `<button data-l="${c}" class="${c === trLang ? 'on' : ''}">${n}</button>`).join('')}</div>
      ${tr ? `<div class="card"><h2>${esc(tr.titulo || '')}</h2><p lang="${trLang}">${esc(tr.resumen)}</p>${tr.pendientes?.length ? '<h2>' + esc(tr.etiqueta_pendientes || 'To-do') + '</h2>' + list(tr.pendientes) : ''}</div>` : `<div class="card"><p>Traduce el resumen y los pendientes a este idioma.</p><button class="btn-pri" id="do-tr">Traducir</button></div>`}`;
    body.querySelectorAll('.langs button').forEach((b) => b.addEventListener('click', () => { trLang = b.dataset.l; renderTab(); }));
    const d = $('#do-tr'); if (d) d.onclick = () => translate(trLang);
  } else if (curTab === 'chat') {
    const msgs = (cur.chat || []).map((m) => `<div class="bubble ${m.r === 'u' ? 'me' : 'ai'}">${esc(m.t)}</div>`).join('');
    body.innerHTML = `<div class="chat">${msgs || '<p class="fine">Pregunta lo que quieras sobre esta grabación. Ejemplo: ¿Qué se acordó sobre el precio?</p>'}</div>
      <form class="ask" id="ask-form"><input id="ask-q" placeholder="Escribe tu pregunta…" autocomplete="off"><button class="btn-pri" style="flex:0 0 auto">Enviar</button></form>`;
    $('#ask-form').onsubmit = (e) => { e.preventDefault(); const q = $('#ask-q').value.trim(); if (q) askRecording(q); };
  }
}
async function translate(lang) {
  const name = LANGS.find((l) => l[0] === lang)[1];
  busy(true, 'Traduciendo a ' + name + '…');
  try {
    const A = cur.analysis;
    const out = await callClaudeJSON(`Traduce al idioma indicado el título, el resumen y cada pendiente (formato: tarea — responsable — fecha). En etiqueta_pendientes pon la palabra 'Pendientes' traducida. Conserva los nombres propios. Entrega el resultado con la herramienta guardar_traduccion.`,
      `Idioma destino: ${name}\nTítulo: ${cur.title}\nResumen: ${A.resumen}\nPendientes: ${(A.pendientes || []).map((t) => [t.tarea, t.responsable, t.fecha].filter(Boolean).join(' — ')).join(' | ')}`, 'guardar_traduccion', TRANSLATION_SCHEMA, 3000);
    cur.translations = cur.translations || {}; cur.translations[lang] = out; await DB.put(cur);
  } catch (e) { toast(e.message, 6000); }
  finally { busy(false); renderTab(); }
}
async function askRecording(q) {
  cur.chat = cur.chat || []; cur.chat.push({ r: 'u', t: q }); renderTab();
  busy(true, 'Buscando la respuesta…');
  try {
    const hist = cur.chat.slice(-8).map((m) => (m.r === 'u' ? 'Usuario: ' : 'Asistente: ') + m.t).join('\n');
    const a = await callClaude('Respondes preguntas sobre una grabación usando solo su transcripción. Responde en español, breve y directo. Si la respuesta no está en la transcripción, dilo.', `TRANSCRIPCIÓN:\n${transcriptText(cur)}\n\nCONVERSACIÓN:\n${hist}`, 1200);
    cur.chat.push({ r: 'a', t: a.trim() }); await DB.put(cur);
  } catch (e) { cur.chat.pop(); toast(e.message, 6000); }
  finally { busy(false); renderTab(); }
}

/* ---------- Exportar ---------- */
function toMarkdown(rec) {
  const A = rec.analysis || {};
  const L = (arr) => (arr || []).map((x) => '- ' + x).join('\n') || '- (ninguno)';
  return `# ${rec.title}\n\n${fmtDate(rec.created)} · ${fmtTime(rec.duration || 0)} · ${TPL_NAMES[rec.tpl] || ''}\n\n## Resumen\n${A.resumen || '(sin análisis)'}\n\n## Pendientes\n${(A.pendientes || []).map((t) => '- [ ] ' + [t.tarea, t.responsable, t.fecha].filter(Boolean).join(' — ')).join('\n') || '- (ninguno)'}\n\n## Ideas clave\n${L(A.ideas_clave)}\n\n## Acuerdos\n${L(A.acuerdos)}\n\n## Preguntas abiertas\n${L(A.preguntas_abiertas)}\n\n## Transcripción\n${transcriptText(rec)}\n\n— Generado con VozNota (prueba)`;
}
function download(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000); }
const safeName = (s) => String(s).replace(/[^\p{L}\p{N} _.-]/gu, '').trim().slice(0, 60) || 'grabacion';

/* ---------- Eventos ---------- */
function bind() {
  $('#btn-record').onclick = startRecording;
  $('#btn-settings').onclick = $('#go-settings').onclick = () => { loadSettingsForm(); show('v-set'); };
  $('#set-back').onclick = $('#det-back').onclick = () => history.back();
  $('#rec-stop').onclick = () => stopRecording(true);
  $('#rec-cancel').onclick = () => { if (confirm('¿Descartar esta grabación?')) stopRecording(false); };
  $('#rec-pause').onclick = togglePause;
  $('#rec-mark').onclick = addMark;
  $('#q').oninput = renderList;
  document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => { curTab = b.dataset.tab; document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b)); renderTab(); }));
  $('#btn-export').onclick = () => download(new Blob([toMarkdown(cur)], { type: 'text/markdown' }), safeName(cur.title) + '.md');
  $('#btn-share').onclick = async () => {
    const text = toMarkdown(cur).split('## Transcripción')[0].trim();
    if (navigator.share) { try { await navigator.share({ title: cur.title, text }); } catch {} }
    else { await navigator.clipboard?.writeText(text); toast('Copiado al portapapeles'); }
  };
  $('#det-menu').onclick = async () => {
    const v = await ask('#dlg-menu');
    if (v === 'rename') { const t = prompt('Nuevo título', cur.title); if (t) { cur.title = t.trim(); cur.titleEdited = true; await DB.put(cur); $('#det-title').textContent = cur.title; } }
    if (v === 'reanalyze') runAnalysis(cur);
    if (v === 'hq') { if (!cur.audio) toast('Esta grabación no tiene audio guardado.'); else if (!getSettings().aai) toast('Agrega tu clave de AssemblyAI en Ajustes.'); else runHQ(cur); }
    if (v === 'audio') { if (cur.audio) download(cur.audio, safeName(cur.title) + (cur.audio.type.includes('mp4') ? '.m4a' : '.webm')); else toast('Esta grabación no tiene audio guardado.'); }
    if (v === 'delete' && confirm('¿Borrar esta grabación? No se puede deshacer.')) { await DB.del(cur.id); history.back(); }
  };
  $('#btn-import').onclick = () => openImport();
}
async function openImport(prefill = {}) {
  {
    $('#imp-text').value = prefill.text || ''; $('#imp-title').value = prefill.title || '';
    const v = await ask('#dlg-import');
    const text = $('#imp-text').value.trim();
    if (v !== 'ok' || !text) return;
    const words = text.split(/\s+/).length;
    const rec = { id: 'r' + Date.now(), created: Date.now(), title: $('#imp-title').value.trim() || 'Texto importado', titleEdited: !!$('#imp-title').value.trim(), tpl: $('#tpl').value, duration: Math.round(words / 2.3), importedText: text, segments: [], marks: [], audio: null, analysis: null, translations: {}, chat: [], done: {} };
    await DB.put(rec); await runAnalysis(rec);
  }
}
function bindSettings() {
  $('#set-save').onclick = () => { saveSettings(readSettingsForm()); setMsg('Guardado.', true); renderList(); };
  $('#set-test').onclick = async () => {
    saveSettings(readSettingsForm()); setMsg('Probando…');
    try { const a = await callClaude('Responde exactamente: OK', 'Prueba', 10); setMsg('Conexión correcta con ' + getSettings().model + ' (' + a.trim() + ').', true); }
    catch (e) { setMsg(e.message, false); }
  };
  $('#set-mictest').onclick = micTest;
  $('#set-wipe').onclick = async () => { if (confirm('¿Borrar TODAS las grabaciones de este teléfono?')) { await DB.clear(); toast('Grabaciones borradas'); } };
}
/* Prueba de micrófono: 1) el micrófono capta sonido, 2) el reconocimiento de voz convierte a texto. */
async function micTest() {
  const m = $('#mic-msg'); const say = (t, ok) => { m.textContent = t; m.className = 'msg ' + (ok === true ? 'ok' : ok === false ? 'err' : ''); };
  let peak = 0;
  try {
    say('Paso 1 de 2: habla durante 4 segundos…');
    const st = await navigator.mediaDevices.getUserMedia({ audio: true });
    const ctx = new (window.AudioContext || window.webkitAudioContext)(); await ctx.resume();
    const an = ctx.createAnalyser(); an.fftSize = 512; ctx.createMediaStreamSource(st).connect(an);
    const buf = new Uint8Array(512); const end = Date.now() + 4000;
    await new Promise((res) => { const tick = () => { an.getByteTimeDomainData(buf); for (const v of buf) peak = Math.max(peak, Math.abs(v - 128)); if (Date.now() < end) setTimeout(tick, 50); else res(); }; tick(); });
    st.getTracks().forEach((t) => t.stop()); ctx.close().catch(() => {});
  } catch (e) { say('El micrófono no se pudo abrir (' + e.name + '). Toca el candado junto a la dirección → Permisos → Micrófono → Permitir. Si usas el ícono instalado: Ajustes del teléfono → Apps → Chrome → Permisos → Micrófono.', false); return; }
  if (peak < 4) { say('El micrófono abre pero no capta sonido. Revisa que no esté bloqueado: Ajustes del teléfono → Seguridad y privacidad → Acceso al micrófono (activado). Quita fundas o audífonos Bluetooth.', false); return; }
  if (!SR) { say('El micrófono funciona (nivel ' + peak + '), pero este navegador no tiene reconocimiento de voz. Abre la app en Google Chrome.', false); return; }
  say('Micrófono bien (nivel ' + peak + '). Paso 2 de 2: di una frase, por ejemplo “hola, esto es una prueba”…');
  const rg = new SR(); rg.lang = $('#set-lang').value; rg.interimResults = true; rg.continuous = false;
  let heard = '', err = '';
  rg.onresult = (ev) => { heard = Array.from(ev.results).map((r) => r[0].transcript).join(' '); say('Escuché: “' + heard + '”…'); };
  rg.onerror = (ev) => { err = ev.error; };
  await new Promise((res) => { rg.onend = res; try { rg.start(); } catch (e) { err = 'start'; res(); } setTimeout(() => { try { rg.stop(); } catch {} }, 8000); });
  if (heard.trim()) say('Todo funciona. Escuché: “' + heard.trim() + '”. Ya puedes grabar.', true);
  else say(err && err !== 'no-speech' ? recogMsg(err) : 'El micrófono funciona, pero el reconocimiento de voz no devolvió texto. Abre la app Google → tu foto → Configuración → Voz, y revisa que esté descargado “Español (México)”. Actualiza Chrome y la app Google.', false);
}
function setMsg(t, ok) { const m = $('#set-msg'); m.textContent = t; m.className = 'msg ' + (ok === true ? 'ok' : ok === false ? 'err' : ''); }
function loadSettingsForm() { const s = getSettings(); $('#set-mode').value = s.mode; $('#set-aai').value = s.aai; $('#set-key').value = s.key; $('#set-model').value = s.model; $('#set-lang').value = s.lang; $('#set-audio').checked = s.audio; $('#set-consent').checked = s.consent; setMsg(''); }
function readSettingsForm() { return { mode: $('#set-mode').value, aai: $('#set-aai').value.trim(), key: $('#set-key').value.trim(), model: $('#set-model').value, lang: $('#set-lang').value, audio: $('#set-audio').checked, consent: $('#set-consent').checked }; }

/* ---------- Recibir texto compartido desde otras apps (Grabadora de Google, WhatsApp, etc.) ---------- */
async function checkShared() {
  const q = new URLSearchParams(location.search);
  let data = null;
  if (q.has('shared')) {
    try { const c = await caches.open('vn-share'); const r = await c.match('./__shared'); if (r) { data = await r.json(); await c.delete('./__shared'); } } catch {}
  } else if (q.has('text') || q.has('title')) {
    data = { title: q.get('title') || '', text: [q.get('text'), q.get('url')].filter(Boolean).join('\n') };
  }
  if (q.toString()) history.replaceState(null, '', location.pathname);
  if (data && (data.text || '').trim()) { toast('Texto recibido. Revísalo y toca Analizar.'); openImport({ title: data.title || 'Transcripción compartida', text: data.text }); }
  else if (q.has('shared')) toast('No llegó texto. Comparte la transcripción como texto (no como audio).', 6000);
}

/* ---------- Inicio ---------- */
(async function init() {
  const step = (name, fn) => { try { return fn(); } catch (e) { console.error(name, e); window.vnRescue?.(name + ': ' + e.message); } };
  let dbOk = true;
  try { await DB.open(); } catch (e) { dbOk = false; window.vnRescue?.(e.message); }
  step('Ajustes', loadSettingsForm);
  step('Botones', bind);
  step('Ajustes (botones)', bindSettings);
  const rep = $('#set-repair'); if (rep) rep.onclick = () => { if (confirm('¿Reparar VozNota? Se borran las grabaciones de este teléfono; la clave y los ajustes se conservan.')) window.vnRepair?.(); };
  if (dbOk) { try { await renderList(); } catch (e) { window.vnRescue?.('Lista de grabaciones: ' + e.message); } }
  window.vnReady = true;
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
  if (dbOk) checkShared().catch(() => {});
  try { navigator.storage?.persist?.(); } catch {}
})();
