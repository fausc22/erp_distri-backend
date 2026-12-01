/**
 * Normalización de teléfonos argentinos para WhatsApp.
 * Entrada esperada al guardar: "2302651250" (10 dígitos, área + número).
 * Salida para Baileys: "5492302651250" / JID "...@s.whatsapp.net".
 */

function soloDigitos(valor) {
  return String(valor || '').replace(/\D/g, '');
}

/**
 * Normaliza a 10 dígitos locales (sin 0, sin 15, sin 54/549).
 * @returns {{ ok: true, local: string } | { ok: false, error: string }}
 */
function normalizarTelefonoLocal(valor) {
  let digits = soloDigitos(valor);
  if (!digits) {
    return { ok: false, error: 'Cargá el celular como 2302651250 (10 dígitos)' };
  }

  // Internacional ya armado: 549 + 10, o 54 + 10
  if (digits.startsWith('549') && digits.length === 13) {
    digits = digits.slice(3);
  } else if (digits.startsWith('54') && digits.length === 12) {
    digits = digits.slice(2);
  }

  // Prefijo 0 de larga distancia: 02302651250 → 2302651250
  if (digits.startsWith('0') && digits.length === 11) {
    digits = digits.slice(1);
  }

  // Formato viejo con 15: 230215651250 → 2302651250 (área 2302 + 15 + 6)
  // Heurística: si tiene 12 dígitos y "15" después de 2–4 dígitos de área
  if (digits.length === 12) {
    for (const areaLen of [2, 3, 4]) {
      if (digits.slice(areaLen, areaLen + 2) === '15') {
        digits = digits.slice(0, areaLen) + digits.slice(areaLen + 2);
        break;
      }
    }
  }

  if (!/^\d{10}$/.test(digits)) {
    return {
      ok: false,
      error: 'Cargá el celular como 2302651250 (10 dígitos, sin 0 ni 15)'
    };
  }

  // Rechazar números triviales / basura
  if (/^(\d)\1{9}$/.test(digits) || digits === '1234567890' || digits === '0123456789') {
    return { ok: false, error: 'El teléfono no parece un celular válido' };
  }

  return { ok: true, local: digits };
}

/**
 * Convierte el local de 10 dígitos al E.164 argentino móvil para WhatsApp: 549 + local.
 */
function aWhatsappE164(localOCrudo) {
  const n = normalizarTelefonoLocal(localOCrudo);
  if (!n.ok) return n;
  return { ok: true, e164: `549${n.local}`, local: n.local };
}

function aWhatsappJid(localOCrudo) {
  const n = aWhatsappE164(localOCrudo);
  if (!n.ok) return n;
  return { ok: true, jid: `${n.e164}@s.whatsapp.net`, e164: n.e164, local: n.local };
}

function emailValido(email) {
  const e = String(email || '').trim();
  if (!e) return { ok: false, error: 'Falta el email' };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) {
    return { ok: false, error: 'El email no es válido' };
  }
  return { ok: true, email: e.toLowerCase() };
}

/**
 * ¿Se puede enviar factura? A/B con CAE, o X sin CAE.
 * No aplica a notas.
 */
function puedeEnviarComprobante(venta) {
  if (!venta) return { ok: false, motivo: 'Venta no encontrada' };
  const tipoDoc = String(venta.tipo_doc || 'FACTURA').trim().toUpperCase();
  if (tipoDoc === 'NOTA_CREDITO' || tipoDoc === 'NOTA_DEBITO') {
    return { ok: false, motivo: 'Solo se envían facturas' };
  }
  const tipoF = String(venta.tipo_f || '').trim().toUpperCase();
  if (tipoF === 'X') {
    return { ok: true, tipoF };
  }
  if (tipoF === 'A' || tipoF === 'B') {
    const caeOk = Boolean(venta.cae_id) &&
      Boolean(venta.cae_resultado) &&
      String(venta.cae_resultado).trim().toUpperCase() === 'A';
    if (!caeOk) {
      return { ok: false, motivo: 'La factura todavía no tiene CAE', tipoF };
    }
    return { ok: true, tipoF };
  }
  return { ok: false, motivo: `Tipo fiscal ${tipoF || 'desconocido'} no soportado` };
}

module.exports = {
  soloDigitos,
  normalizarTelefonoLocal,
  aWhatsappE164,
  aWhatsappJid,
  emailValido,
  puedeEnviarComprobante
};
