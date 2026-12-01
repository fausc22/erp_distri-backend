/**
 * Envío de factura PDF por Resend (desde ventas@vertimar.online).
 */
const https = require('https');

function getConfig() {
  const apiKey = process.env.RESEND_API_KEY || '';
  const from = process.env.RESEND_FROM || 'ventas@vertimar.online';
  return { apiKey, from };
}

function postResend(apiKey, payload) {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: 'api.resend.com',
        path: '/emails',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        }
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(data || '{}'); } catch (_) { parsed = { raw: data }; }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            const err = new Error(parsed?.message || `Resend HTTP ${res.statusCode}`);
            err.status = res.statusCode;
            err.details = parsed;
            reject(err);
          }
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * @param {object} opts
 * @param {string} opts.to
 * @param {string} opts.subject
 * @param {string} opts.html
 * @param {string} [opts.text]
 * @param {Buffer} opts.pdfBuffer
 * @param {string} opts.fileName
 */
async function enviarFacturaMail({ to, subject, html, text, pdfBuffer, fileName }) {
  const { apiKey, from } = getConfig();
  if (!apiKey) {
    const err = new Error('RESEND_API_KEY no configurada en el servidor');
    err.code = 'RESEND_MISSING';
    throw err;
  }
  if (!to || !String(to).includes('@')) {
    const err = new Error('Email destino inválido');
    err.code = 'EMAIL_INVALID';
    throw err;
  }

  const attachment = {
    filename: fileName || 'factura.pdf',
    content: Buffer.isBuffer(pdfBuffer)
      ? pdfBuffer.toString('base64')
      : Buffer.from(pdfBuffer).toString('base64')
  };

  const result = await postResend(apiKey, {
    from: `Vertimar <${from}>`,
    to: [String(to).trim()],
    subject,
    html,
    text: text || undefined,
    attachments: [attachment]
  });

  return { ok: true, id: result?.id || null };
}

module.exports = {
  enviarFacturaMail,
  getConfig
};
