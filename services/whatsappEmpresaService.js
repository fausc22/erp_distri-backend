/**
 * Sesión WhatsApp de la empresa (Baileys) con vinculación por código de 8 dígitos.
 * Solo el gerente genera el código; vendedores solo envían si la sesión está lista.
 */
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const pino = require('pino');

const AUTH_DIR = process.env.WHATSAPP_EMPRESA_AUTH_DIR
  || path.join(__dirname, '..', 'storage', 'whatsapp-empresa-auth');

let sock = null;
let ready = false;
let lastStatus = 'disconnected';
let lastError = null;
let pairingCode = null;
let pairingPhone = null;
let pairingExpiresAt = null;
let baileysMod = null;
let connectPromise = null;
let generation = 0;

/** Últimos mensajes enviados, para reenviar si el teléfono pide un retry. */
const mensajesEnviados = new Map();

function recordarMensaje(msg) {
  const id = msg?.key?.id;
  if (!id || !msg.message) return;
  mensajesEnviados.set(id, msg.message);
  while (mensajesEnviados.size > 30) {
    const primero = mensajesEnviados.keys().next().value;
    mensajesEnviados.delete(primero);
  }
}

function esperarConfirmacion(socket, msgId, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.ev.off('messages.update', onUpdate);
      const err = new Error('WhatsApp no confirmó el mensaje. No llegó a guardarse en el chat.');
      err.code = 'WA_NO_ACK';
      reject(err);
    }, timeoutMs);

    const onUpdate = (updates) => {
      for (const item of updates || []) {
        if (item?.key?.id !== msgId) continue;
        const status = item.update?.status;
        console.log(`[WA] estado ${msgId}: ${status}`);
        if (status === 0) {
          clearTimeout(timer);
          socket.ev.off('messages.update', onUpdate);
          const err = new Error('WhatsApp rechazó el mensaje');
          err.code = 'WA_REJECTED';
          reject(err);
          return;
        }
        if (typeof status === 'number' && status >= 2) {
          clearTimeout(timer);
          socket.ev.off('messages.update', onUpdate);
          resolve(status);
          return;
        }
      }
    };

    socket.ev.on('messages.update', onUpdate);
  });
}

async function loadBaileys() {
  if (baileysMod) return baileysMod;
  try {
    baileysMod = require('@whiskeysockets/baileys');
    return baileysMod;
  } catch (err) {
    const e = new Error(
      'WhatsApp no disponible: instalá @whiskeysockets/baileys en el servidor'
    );
    e.code = 'BAILEYS_MISSING';
    throw e;
  }
}

function getStatus() {
  return {
    connected: ready,
    status: ready ? 'connected' : lastStatus,
    pairingCode: pairingCode && !ready ? pairingCode : null,
    pairingPhone: pairingPhone && !ready ? pairingPhone : null,
    pairingExpiresAt: pairingExpiresAt && !ready ? pairingExpiresAt : null,
    error: lastError
  };
}

/**
 * La revisión embebida en Baileys 6.7 queda vieja y WhatsApp responde
 * <failure reason="401"> (Connection Failure) al pedir el código.
 * Se toma la revisión viva de WhatsApp Web y, si no se puede, la de la librería.
 */
async function resolveWaVersion(baileys) {
  try {
    const { data } = await axios.get('https://web.whatsapp.com/sw.js', {
      responseType: 'text',
      timeout: 8000,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    const match = String(data).match(/"client_revision"\s*:\s*(\d+)/);
    if (match) return [2, 3000, Number(match[1])];
  } catch (_) { /* fallback abajo */ }

  try {
    const { version } = await baileys.fetchLatestBaileysVersion();
    if (Array.isArray(version) && version.length === 3) return version;
  } catch (_) { /* usa el default de la librería */ }

  return null;
}

function formatPairingCode(code) {
  const raw = String(code || '').replace(/\W/g, '');
  return raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : String(code || '');
}

function waitForPairingResult(timeoutMs) {
  if (pairingCode) return Promise.resolve(pairingCode);
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (pairingCode) {
        clearInterval(timer);
        resolve(pairingCode);
        return;
      }
      if (lastStatus === 'error' || lastStatus === 'logged_out') {
        clearInterval(timer);
        reject(new Error(lastError || 'No se pudo generar el código'));
        return;
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('WhatsApp no entregó el código a tiempo. Probá de nuevo.'));
      }
    }, 200);
  });
}

async function cerrarSocket() {
  generation += 1;
  const current = sock;
  sock = null;
  ready = false;
  connectPromise = null;
  if (!current) return;
  try { current.ev.removeAllListeners('connection.update'); } catch (_) { /* ignore */ }
  try { current.end(undefined); } catch (_) { /* ignore */ }
}

async function ensureSocket({ requestPairing = false, phoneE164 } = {}) {
  if (sock && ready) return sock;
  if (connectPromise) return connectPromise;

  const run = openSocket({ requestPairing, phoneE164 }).finally(() => {
    if (connectPromise === run) connectPromise = null;
  });
  connectPromise = run;
  return run;
}

async function openSocket({ requestPairing = false, phoneE164 } = {}) {
  const baileys = await loadBaileys();
  const {
    default: makeWASocket,
    useMultiFileAuthState,
    Browsers,
    DisconnectReason
  } = baileys;

  const myGeneration = ++generation;
  await fs.promises.mkdir(AUTH_DIR, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const version = await resolveWaVersion(baileys);

  if (sock) {
    try { sock.ev.removeAllListeners('connection.update'); } catch (_) { /* ignore */ }
    try { sock.end(undefined); } catch (_) { /* ignore */ }
    sock = null;
  }

  lastStatus = 'connecting';
  lastError = null;

  const socket = makeWASocket({
    auth: state,
    ...(version ? { version } : {}),
    // Identidad que WhatsApp acepta en companion_hello. Una etiqueta propia recibe 401.
    browser: Browsers.ubuntu('Chrome'),
    printQRInTerminal: false,
    // Mientras dictan el código no hay que rotar el ref: eso invalida el código.
    qrTimeout: 180000,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    logger: pino({ level: 'silent' }),
    // Hay que procesar los recibos del chat. Si se ignoran, el teléfono pide
    // reenviar el mensaje y esa petición se descarta: el PDF nunca aparece.
    shouldIgnoreJid: (jid) => {
      if (!jid) return false;
      return jid.endsWith('@broadcast') || jid.endsWith('@newsletter');
    },
    shouldSyncHistoryMessage: () => false,
    getMessage: async (key) => mensajesEnviados.get(key?.id)
  });
  sock = socket;

  socket.ev.on('creds.update', saveCreds);

  let pairingRequested = false;

  socket.ev.on('connection.update', async (update) => {
    if (myGeneration !== generation) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr && requestPairing && phoneE164 && !state.creds?.registered && !pairingRequested) {
      pairingRequested = true;
      try {
        const code = await socket.requestPairingCode(String(phoneE164).replace(/\D/g, ''));
        if (myGeneration !== generation) return;
        pairingCode = formatPairingCode(code);
        pairingPhone = String(phoneE164).replace(/\D/g, '');
        pairingExpiresAt = new Date(Date.now() + 160000).toISOString();
        lastStatus = 'awaiting_pairing';
        lastError = null;
        console.log(`📱 Código de vinculación listo (${pairingCode})`);
      } catch (err) {
        if (myGeneration !== generation) return;
        lastError = err.message || 'No se pudo generar el código';
        lastStatus = 'error';
        pairingCode = null;
        console.warn('WhatsApp empresa: falló el código de vinculación:', lastError);
      }
    }

    if (connection === 'open') {
      ready = true;
      lastStatus = 'connected';
      pairingCode = null;
      pairingExpiresAt = null;
      lastError = null;
      console.log('✅ WhatsApp empresa conectado');
    }

    if (connection === 'close') {
      ready = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const message = lastDisconnect?.error?.message || 'conexión cerrada';
      const registered = Boolean(state.creds?.registered);
      console.warn(`WhatsApp empresa cerrado (${statusCode || 'sin código'}): ${message}`);

      if (myGeneration !== generation) return;

      sock = null;

      // 401 con sesión ya registrada: el teléfono desvinculó el dispositivo.
      if (statusCode === DisconnectReason.loggedOut && registered) {
        lastStatus = 'logged_out';
        lastError = message;
        pairingCode = null;
        return;
      }

      // 401 antes de registrar: WhatsApp rechazó este intento. El código mostrado ya no sirve.
      if (statusCode === DisconnectReason.loggedOut && !registered) {
        lastStatus = 'error';
        lastError = 'WhatsApp rechazó el vínculo. Generá el código otra vez.';
        pairingCode = null;
        return;
      }

      // 515 (restart required) es el cierre normal apenas el teléfono acepta el código.
      // Hay que reconectar con las mismas credenciales, sin pedir otro código.
      lastStatus = pairingCode ? 'awaiting_pairing' : 'disconnected';
      lastError = null;
      setTimeout(() => {
        if (myGeneration !== generation) return;
        ensureSocket().catch((err) => {
          console.warn('WhatsApp empresa: no se pudo reconectar:', err.message);
        });
      }, statusCode === DisconnectReason.restartRequired ? 500 : 3000);
    }
  });

  return socket;
}

/**
 * Gerente: genera código de vinculación de 8 dígitos.
 * @param {string} phoneLocalOrE164 - celular empresa (10 dígitos o 549…)
 */
async function generarCodigoVinculacion(phoneLocalOrE164) {
  const { aWhatsappE164 } = require('../utils/telefonoWhatsapp');
  const n = aWhatsappE164(phoneLocalOrE164);
  if (!n.ok) {
    const err = new Error(n.error);
    err.code = 'PHONE_INVALID';
    throw err;
  }

  if (ready && sock) {
    return { ...getStatus(), message: 'WhatsApp ya está vinculado' };
  }

  pairingCode = null;
  pairingExpiresAt = null;
  lastError = null;
  await cerrarSocket();

  try {
    if (fs.existsSync(AUTH_DIR)) {
      await fs.promises.rm(AUTH_DIR, { recursive: true, force: true });
    }
  } catch (_) { /* ignore */ }

  await ensureSocket({ requestPairing: true, phoneE164: n.e164 });
  await waitForPairingResult(25000);
  return getStatus();
}

async function ensureReady() {
  if (ready && sock) return sock;
  await ensureSocket();
  if (!ready || !sock) {
    const err = new Error('WhatsApp de la empresa desconectado');
    err.code = 'WA_DISCONNECTED';
    throw err;
  }
  return sock;
}

/** `8309…` o `8309…@lid` → `8309…@lid` (sin sufijo de dispositivo). */
function aLidJid(raw) {
  if (raw == null) return null;
  const texto = String(raw).trim();
  if (!texto) return null;
  const conServer = texto.includes('@') ? texto : `${texto}@lid`;
  const user = conServer.split('@')[0].split(':')[0].split('_')[0];
  if (!user || !/^\d+$/.test(user)) return null;
  return `${user}@lid`;
}

/**
 * Envía un PDF (documento) al JID destino.
 *
 * WhatsApp rechaza con bad-request el pedido de claves Signal si el destinatario
 * va como teléfono (`549…@s.whatsapp.net`). El protocolo actual pide el LID
 * (`…@lid`), que onWhatsApp ya devuelve.
 */
async function enviarDocumento({ jid, buffer, fileName, caption }) {
  const s = await ensureReady();

  const phone = jid.split('@')[0].split(':')[0];
  const results = await s.onWhatsApp(phone);
  if (!results || results.length === 0 || !results[0]?.exists) {
    const err = new Error(`El número ${phone} no tiene WhatsApp`);
    err.code = 'WA_NOT_FOUND';
    throw err;
  }

  const telefonoJid = results[0].jid;
  const lidJid = aLidJid(results[0].lid);
  if (!lidJid) {
    const err = new Error(`WhatsApp no devolvió el identificador interno de ${phone}`);
    err.code = 'WA_NOT_FOUND';
    throw err;
  }
  console.log(`[WA] ${telefonoJid} → ${lidJid}`);

  // Puppeteer devuelve Uint8Array; Baileys requiere Buffer.
  const pdf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const nombre = fileName || 'factura.pdf';
  const texto = String(caption || '').trim();

  const baileys = await loadBaileys();
  const msgId = baileys.generateMessageIDV2(s.user?.id);
  const confirmacion = esperarConfirmacion(s, msgId);

  let enviado;
  try {
    enviado = await s.sendMessage(lidJid, {
      document: pdf,
      mimetype: 'application/pdf',
      fileName: nombre,
      ...(texto ? { caption: texto } : {})
    }, { messageId: msgId });
  } catch (err) {
    confirmacion.catch(() => {});
    throw err;
  }

  recordarMensaje(enviado);
  const status = await confirmacion;
  console.log(`[WA] mensaje ${msgId} confirmado (estado ${status})`);
  return { ok: true };
}

async function desconectar() {
  try {
    if (sock) {
      await sock.logout().catch(() => {});
    }
  } finally {
    await cerrarSocket();
    lastStatus = 'logged_out';
    pairingCode = null;
    pairingPhone = null;
    pairingExpiresAt = null;
    lastError = null;
  }
  try {
    await fs.promises.rm(AUTH_DIR, { recursive: true, force: true });
  } catch (_) { /* ignore */ }
  return getStatus();
}

/** Arranque opcional al levantar el server (sin forzar pairing). */
async function iniciarSiHaySesion() {
  try {
    if (!fs.existsSync(AUTH_DIR)) return;
    const files = await fs.promises.readdir(AUTH_DIR);
    if (!files.length) return;
    await ensureSocket();
  } catch (err) {
    console.warn('WhatsApp empresa: no se pudo restaurar sesión:', err.message);
  }
}

module.exports = {
  getStatus,
  generarCodigoVinculacion,
  enviarDocumento,
  desconectar,
  iniciarSiHaySesion,
  AUTH_DIR
};
