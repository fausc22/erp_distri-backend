const express = require('express');
const rateLimit = require('express-rate-limit');
const { requireEmployee, requireManager, authorizeRole } = require('../middlewares/authMiddleware');
const { middlewareAuditoria } = require('../middlewares/auditoriaMiddleware');
const envioService = require('../services/envioComprobanteService');
const whatsappEmpresa = require('../services/whatsappEmpresaService');

const router = express.Router();

const sendLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: 'Demasiados envíos. Probá de nuevo en unos minutos.',
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false }
});

/** Estado de WhatsApp empresa (gerente ve todo; vendedor solo connected) */
router.get('/whatsapp/estado',
  requireEmployee,
  async (req, res) => {
    const status = whatsappEmpresa.getStatus();
    if (req.user?.rol !== 'GERENTE') {
      return res.json({
        connected: status.connected,
        status: status.connected ? 'connected' : 'disconnected'
      });
    }
    return res.json(status);
  }
);

/** Generar código de vinculación (solo gerente) */
router.post('/whatsapp/vincular',
  requireManager,
  middlewareAuditoria({ accion: 'UPDATE', tabla: 'config', incluirBody: true }),
  async (req, res) => {
    try {
      const telefono = req.body?.telefono;
      const status = await whatsappEmpresa.generarCodigoVinculacion(telefono);
      return res.json({ success: true, ...status });
    } catch (err) {
      const code = err.code === 'PHONE_INVALID' ? 400 : 500;
      return res.status(code).json({ success: false, message: err.message });
    }
  }
);

router.post('/whatsapp/desconectar',
  requireManager,
  middlewareAuditoria({ accion: 'UPDATE', tabla: 'config' }),
  async (req, res) => {
    try {
      const status = await whatsappEmpresa.desconectar();
      return res.json({ success: true, ...status });
    } catch (err) {
      return res.status(500).json({ success: false, message: err.message });
    }
  }
);

function sanitizePreviewForRole(preview, rol) {
  if (!preview?.whatsappEmpresa) return preview;
  if (rol === 'GERENTE') return preview;
  return {
    ...preview,
    whatsappEmpresa: {
      connected: Boolean(preview.whatsappEmpresa.connected),
      status: preview.whatsappEmpresa.connected ? 'connected' : 'disconnected'
    }
  };
}

/** Preview: destino, regla A/B/X, datos del cliente vivo */
router.get('/preview/:ventaId',
  requireEmployee,
  authorizeRole(['GERENTE', 'VENDEDOR']),
  async (req, res) => {
    const ventaId = parseInt(req.params.ventaId, 10);
    if (!Number.isInteger(ventaId) || ventaId <= 0) {
      return res.status(400).json({ success: false, message: 'ventaId inválido' });
    }
    const preview = await envioService.previewEnvio(ventaId);
    if (!preview.ok) {
      return res.status(preview.status || 400).json({ success: false, message: preview.message });
    }
    return res.json({ success: true, ...sanitizePreviewForRole(preview, req.user?.rol) });
  }
);

/** Preview por pedido facturado → resuelve venta */
router.get('/preview-pedido/:pedidoId',
  requireEmployee,
  authorizeRole(['GERENTE', 'VENDEDOR']),
  async (req, res) => {
    try {
      const pedidoId = parseInt(req.params.pedidoId, 10);
      if (!Number.isInteger(pedidoId) || pedidoId <= 0) {
        return res.status(400).json({ success: false, message: 'pedidoId inválido' });
      }
      const ventaId = await envioService.ventaIdPorPedido(pedidoId);
      if (!ventaId) {
        return res.status(404).json({ success: false, message: 'No hay factura asociada a este pedido' });
      }
      const preview = await envioService.previewEnvio(ventaId);
      if (!preview.ok) {
        return res.status(preview.status || 400).json({ success: false, message: preview.message });
      }
      return res.json({ success: true, ventaId, ...sanitizePreviewForRole(preview, req.user?.rol) });
    } catch (err) {
      console.error('Error en preview de envío por pedido:', err);
      return res.status(500).json({ success: false, message: 'No se pudo preparar el envío' });
    }
  }
);

/** Enviar PDF por whatsapp | email */
router.post('/enviar',
  requireEmployee,
  authorizeRole(['GERENTE', 'VENDEDOR']),
  sendLimiter,
  middlewareAuditoria({ accion: 'EXPORT', tabla: 'ventas', incluirBody: true }),
  async (req, res) => {
    const ventaId = parseInt(req.body?.ventaId, 10);
    const canal = req.body?.canal;
    if (!Number.isInteger(ventaId) || ventaId <= 0) {
      return res.status(400).json({ success: false, message: 'ventaId inválido' });
    }
    const result = await envioService.enviarComprobante(req, { ventaId, canal });
    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        message: result.message,
        code: result.code || null
      });
    }
    return res.json({ success: true, ...result });
  }
);

module.exports = router;
