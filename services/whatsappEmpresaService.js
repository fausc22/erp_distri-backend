/**
 * Sesión WhatsApp de la empresa (Baileys) con vinculación por código de 8 dígitos.
 * Solo el gerente genera el código; vendedores solo envían si la sesión está lista.
 */
const path = require('path');
const fs = require('fs');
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
let starting = false;
let baileysMod = null;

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

async function ensureSocket({ phoneE164 } = {}) {
  const baileys = await loadBaileys();
  const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    DisconnectReason
  } = baileys;

  if (sock && ready) return sock;
  if (starting && sock) return sock;

  starting = true;
  await fs.promises.mkdir(AUTH_DIR, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  if (sock) {
    try { sock.end(undefined); } catch (_) { /* ignore */ }
    sock = null;
  }

  lastStatus = 'connecting';
  lastError = null;

  sock = makeWASocket({
    auth: state,
    version,
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    logger: pino({ level: 'silent' }),
    shouldIgnoreJid: () => true
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      // Preferimos pairing code; el QR queda como señal de "esperando vínculo"
      lastStatus = 'awaiting_pairing';
    }

    if (connection === 'open') {
      ready = true;
      lastStatus = 'connected';
      pairingCode = null;
      pairingExpiresAt = null;
      lastError = null;
      starting = false;
      console.log('✅ WhatsApp empresa conectado');
    }

    if (connection === 'close') {
      ready = false;
      starting = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      lastStatus = loggedOut ? 'logged_out' : 'disconnected';
      lastError = lastDisconnect?.error?.message || null;

      if (!loggedOut) {
        // Reintento suave
        setTimeout(() => {
          ensureSocket({ phoneE164: pairingPhone }).catch(() => {});
        }, 4000);
      }
    }
  });

  // Si piden pairing y aún no hay credenciales registradas
  if (phoneE164 && !state.creds?.registered) {
    try {
      // Baileys necesita un momento para levantar el socket antes del pairing
      await new Promise((r) => setTimeout(r, 2500));
      const code = await sock.requestPairingCode(String(phoneE164).replace(/\D/g, ''));
      const raw = String(code || '').replace(/\W/g, '');
      pairingCode = raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : String(code);
      pairingPhone = String(phoneE164).replace(/\D/g, '');
      pairingExpiresAt = new Date(Date.now() + 60_000).toISOString();
      lastStatus = 'awaiting_pairing';
    } catch (err) {
      lastError = err.message || 'No se pudo generar el código';
      lastStatus = 'error';
      starting = false;
      throw err;
    }
  }

  starting = false;
  return sock;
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

  // Si ya está conectado, no hace falta
  if (ready && sock) {
    return { ...getStatus(), message: 'WhatsApp ya está vinculado' };
  }

  // Limpiar auth si quedó a medias y forzar pairing fresco
  try {
    if (fs.existsSync(AUTH_DIR)) {
      // Solo borrar si no hay sesión abierta válida
      if (!ready) {
        await fs.promises.rm(AUTH_DIR, { recursive: true, force: true });
      }
    }
  } catch (_) { /* ignore */ }

  await ensureSocket({ phoneE164: n.e164 });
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

/**
 * Envía un PDF (documento) al JID destino.
 */
async function enviarDocumento({ jid, buffer, fileName, caption }) {
  const s = await ensureReady();
  await s.sendMessage(jid, {
    document: buffer,
    mimetype: 'application/pdf',
    fileName: fileName || 'factura.pdf',
    caption: caption || undefined
  });
  return { ok: true };
}

async function desconectar() {
  try {
    if (sock) {
      await sock.logout().catch(() => {});
      try { sock.end(undefined); } catch (_) { /* ignore */ }
    }
  } finally {
    sock = null;
    ready = false;
    lastStatus = 'logged_out';
    pairingCode = null;
    pairingPhone = null;
    pairingExpiresAt = null;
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
