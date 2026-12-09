/**
 * Envío de factura (PDF) por WhatsApp o email + registro.
 */
const dbPool = require('../db');
const pdfGenerator = require('../utils/pdfGenerator');
const {
  aWhatsappJid,
  emailValido,
  puedeEnviarComprobante,
  normalizarTelefonoLocal
} = require('../utils/telefonoWhatsapp');
const whatsappEmpresa = require('./whatsappEmpresaService');
const mailFactura = require('./mailFacturaService');
const { auditarOperacion } = require('../middlewares/auditoriaMiddleware');

async function cargarVentaCompleta(ventaId) {
  const [rows] = await dbPool.query('SELECT * FROM ventas WHERE id = ?', [ventaId]);
  if (!rows.length) return null;
  const venta = rows[0];
  const [productos] = await dbPool.query(
    'SELECT *, descuento_porcentaje FROM ventas_cont WHERE venta_id = ?',
    [ventaId]
  );
  return { venta, productos };
}

async function cargarClienteVivo(clienteId) {
  if (!clienteId) return null;
  const [rows] = await dbPool.query(
    'SELECT id, nombre, telefono, email FROM clientes WHERE id = ?',
    [clienteId]
  );
  return rows[0] || null;
}

function formatearMonto(n) {
  const v = Number(n) || 0;
  return v.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function registrarEnvio({
  ventaId,
  clienteId,
  canal,
  destino,
  empleado,
  estado,
  detalle
}) {
  try {
    await dbPool.query(
      `INSERT INTO envios_comprobante
        (venta_id, cliente_id, canal, destino, empleado_id, empleado_nombre, estado, detalle)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        ventaId,
        clienteId || null,
        canal,
        String(destino || '').slice(0, 255),
        empleado?.id || null,
        empleado?.usuario || empleado?.nombre || null,
        estado,
        detalle ? String(detalle).slice(0, 500) : null
      ]
    );
  } catch (err) {
    // Tabla puede no existir aún si no corrieron migraciones
    console.warn('No se pudo registrar envío:', err.message);
  }
}

/**
 * Datos previos al envío (para armar la hoja UI).
 */
async function previewEnvio(ventaId) {
  const data = await cargarVentaCompleta(ventaId);
  if (!data) {
    return { ok: false, status: 404, message: 'Venta no encontrada' };
  }
  const { venta } = data;
  const regla = puedeEnviarComprobante(venta);
  const cliente = await cargarClienteVivo(venta.cliente_id);

  const telNorm = cliente?.telefono
    ? normalizarTelefonoLocal(cliente.telefono)
    : { ok: false };
  const jid = telNorm.ok ? aWhatsappJid(telNorm.local) : { ok: false };
  const mail = cliente?.email ? emailValido(cliente.email) : { ok: false };

  return {
    ok: true,
    venta: {
      id: venta.id,
      tipo_f: venta.tipo_f,
      nro_cbte: venta.nro_cbte,
      punto_venta: venta.punto_venta,
      cliente_nombre: venta.cliente_nombre,
      cliente_id: venta.cliente_id,
      total: venta.total,
      cae_id: venta.cae_id,
      cae_resultado: venta.cae_resultado
    },
    puedeEnviar: regla.ok,
    motivoBloqueo: regla.ok ? null : regla.motivo,
    cliente: cliente
      ? {
          id: cliente.id,
          nombre: cliente.nombre,
          telefono: cliente.telefono || '',
          email: cliente.email || '',
          telefonoLocal: telNorm.ok ? telNorm.local : null,
          telefonoE164: jid.ok ? jid.e164 : null,
          emailOk: mail.ok,
          emailNorm: mail.ok ? mail.email : null
        }
      : null,
    whatsappEmpresa: whatsappEmpresa.getStatus(),
    sinClienteId: !venta.cliente_id
  };
}

async function enviarComprobante(req, { ventaId, canal }) {
  const data = await cargarVentaCompleta(ventaId);
  if (!data) {
    return { ok: false, status: 404, message: 'Venta no encontrada' };
  }
  const { venta, productos } = data;

  const regla = puedeEnviarComprobante(venta);
  if (!regla.ok) {
    return { ok: false, status: 400, message: regla.motivo };
  }

  if (!venta.cliente_id) {
    return {
      ok: false,
      status: 400,
      message: 'Esta venta no tiene cliente vinculado; no se puede completar el contacto desde acá'
    };
  }

  if (!productos?.length) {
    return { ok: false, status: 400, message: 'La venta no tiene ítems para armar el PDF' };
  }

  const cliente = await cargarClienteVivo(venta.cliente_id);
  if (!cliente) {
    return { ok: false, status: 404, message: 'Cliente no encontrado' };
  }

  const canalNorm = String(canal || '').toLowerCase();
  if (canalNorm !== 'whatsapp' && canalNorm !== 'email') {
    return { ok: false, status: 400, message: 'Canal inválido (whatsapp | email)' };
  }

  const tipoLabel = `Factura ${String(venta.tipo_f || '').toUpperCase()}`;
  const nro = venta.nro_cbte != null
    ? `${String(venta.punto_venta || '').padStart(4, '0')}-${String(venta.nro_cbte).padStart(8, '0')}`
    : `#${venta.id}`;
  const fileName = `Factura_${String(venta.cliente_nombre || 'cliente').replace(/[^a-zA-Z0-9]/g, '_')}.pdf`;
  const caption = `${tipoLabel} ${nro} — ${venta.cliente_nombre} — Total $${formatearMonto(venta.total)}`;

  let destino = '';
  let pdfBuffer;

  try {
    pdfBuffer = await pdfGenerator.generarFactura(venta, productos);
  } catch (err) {
    return { ok: false, status: 500, message: `Error generando PDF: ${err.message}` };
  }

  try {
    if (canalNorm === 'whatsapp') {
      const jid = aWhatsappJid(cliente.telefono);
      if (!jid.ok) {
        return { ok: false, status: 400, message: jid.error || 'Celular inválido' };
      }
      destino = jid.e164;
      await whatsappEmpresa.enviarDocumento({
        jid: jid.jid,
        buffer: pdfBuffer,
        fileName,
        caption
      });
    } else {
      const mail = emailValido(cliente.email);
      if (!mail.ok) {
        return { ok: false, status: 400, message: mail.error };
      }
      destino = mail.email;
      await mailFactura.enviarFacturaMail({
        to: mail.email,
        subject: `${tipoLabel} ${nro} — Vertimar`,
        html: `<p>Adjuntamos la <strong>${tipoLabel} ${nro}</strong>.</p>
               <p>Cliente: ${venta.cliente_nombre}<br/>Total: $${formatearMonto(venta.total)}</p>
               <p style="color:#666;font-size:12px">Vertimar</p>`,
        text: `${tipoLabel} ${nro}\nCliente: ${venta.cliente_nombre}\nTotal: $${formatearMonto(venta.total)}`,
        pdfBuffer,
        fileName
      });
    }

    await registrarEnvio({
      ventaId: venta.id,
      clienteId: cliente.id,
      canal: canalNorm,
      destino,
      empleado: req.user,
      estado: 'enviado',
      detalle: null
    });

    await auditarOperacion(req, {
      accion: 'EXPORT',
      tabla: 'ventas',
      registroId: venta.id,
      detallesAdicionales: `Comprobante enviado por ${canalNorm} a ${destino}`
    });

    return {
      ok: true,
      canal: canalNorm,
      destino,
      message: canalNorm === 'whatsapp'
        ? `Factura enviada por WhatsApp a ${destino}`
        : `Factura enviada por mail a ${destino}`
    };
  } catch (err) {
    console.error('Error enviando comprobante:', err);
    await registrarEnvio({
      ventaId: venta.id,
      clienteId: cliente.id,
      canal: canalNorm,
      destino: destino || '(sin destino)',
      empleado: req.user,
      estado: 'error',
      detalle: err.message
    });

    const status = err.code === 'WA_DISCONNECTED' ? 503
      : err.code === 'RESEND_MISSING' ? 503
      : err.code === 'BAILEYS_MISSING' ? 503
      : err.code === 'WA_NOT_FOUND' ? 400
      : err.code === 'WA_NO_ACK' || err.code === 'WA_REJECTED' ? 502
      : 500;

    return {
      ok: false,
      status,
      message: err.message || 'Error al enviar',
      code: err.code || null
    };
  }
}

/**
 * Resuelve la factura de un pedido.
 * ventas no tiene pedido_id (la migración M006 no está aplicada).
 * Se usa el mismo criterio que la facturación: mismo cliente e importe,
 * y la factura emitida a partir de la fecha del pedido.
 */
async function ventaIdPorPedido(pedidoId) {
  const [rows] = await dbPool.query(
    `SELECT v.id
     FROM ventas v
     INNER JOIN pedidos p ON p.id = ?
     WHERE v.cliente_id = p.cliente_id
       AND v.cliente_nombre = p.cliente_nombre
       AND ABS(v.total - p.total) < 0.01
       AND (v.tipo_doc IS NULL OR v.tipo_doc = '' OR v.tipo_doc = 'FACTURA')
       AND v.fecha >= DATE_SUB(p.fecha, INTERVAL 2 MINUTE)
     ORDER BY v.fecha ASC, v.id ASC
     LIMIT 1`,
    [pedidoId]
  );
  return rows[0]?.id || null;
}

module.exports = {
  previewEnvio,
  enviarComprobante,
  ventaIdPorPedido,
  cargarVentaCompleta
};
