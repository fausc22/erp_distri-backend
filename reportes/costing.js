// Reportes v2: costeo de líneas de venta con compras a proveedores. Módulo puro (sin BD).
//
// Regla de costo (decidida con el gerente, ver plan compras-gastos-rentabilidad):
//   1. COMPRA  : último costo (compras_cont.costo, neto sin IVA) de una compra NO anulada del
//                producto con fecha (día) anterior o igual a la del comprobante. Es el único
//                costo "verificable". Con igual fecha manda la compra más nueva (id mayor).
//                Un costo 0 en una compra no es un costo verificable: se ignora y se sigue
//                con la compra anterior.
//   2. FICHA   : si no hay compra previa, el costo ACTUAL de productos.costo (> 0), siempre
//                marcado como estimación (el costo de ficha puede haber cambiado desde la venta).
//   3. SIN_COSTO: sin compra previa y con costo de ficha 0/ausente, o línea sin producto.
//   Nunca se usa el margen automático del 25 %.
//   NO_ATRIBUIBLE: fletes, notas de débito, notas sin referencia y comprobantes pendientes
//   de clasificar no tienen un costo de producto asociable; se muestran aparte.
//
// Notas de crédito con factura de referencia revierten el costo de esa factura: se costean
// con la fecha de la factura original (mismo producto, mismo costo), con cantidad negativa.
// Todo en centavos enteros (BigInt); cantidades en décimos como en buildReport.
const { cents } = require('./money');

const FUENTES = Object.freeze({
  COMPRA: 'COMPRA',
  FICHA: 'FICHA',
  SIN_COSTO: 'SIN_COSTO',
  NO_ATRIBUIBLE: 'NO_ATRIBUIBLE',
});

const MOTIVOS_NO_ATRIBUIBLE = Object.freeze({
  FLETE: 'Flete (servicio, sin costo de producto)',
  NOTA_DEBITO: 'Nota de débito (cargo sin movimiento de producto)',
  NOTA_SIN_REFERENCIA: 'Nota de crédito sin factura de referencia válida',
  PENDIENTE: 'Comprobante pendiente de clasificación',
});

/**
 * Índice de costos de compra por producto, ordenado ascendente por (fecha, compra, línea).
 * Cada fila: { producto_id, compra_id, linea_id, fecha:'YYYY-MM-DD', costo:'12.50', proveedor_nombre }
 * Se descartan costos 0 o inválidos (no verificables).
 */
function indexarCostosCompra(rows = []) {
  const index = new Map();
  for (const r of rows) {
    if (r.producto_id == null) continue;
    let costo;
    try {
      costo = cents(r.costo);
    } catch {
      continue;
    }
    if (costo <= 0n) continue;
    const key = String(r.producto_id);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push({
      compra_id: Number(r.compra_id),
      linea_id: Number(r.linea_id ?? 0),
      fecha: String(r.fecha),
      costo,
      proveedor: r.proveedor_nombre ?? null,
    });
  }
  for (const list of index.values()) {
    list.sort(
      (a, b) =>
        a.fecha.localeCompare(b.fecha) ||
        a.compra_id - b.compra_id ||
        a.linea_id - b.linea_id
    );
  }
  return index;
}

/** Costo de ficha actual por producto. Filas: { producto_id, costo }. Solo costos > 0. */
function indexarCostosFicha(rows = []) {
  const index = new Map();
  for (const r of rows) {
    if (r.producto_id == null) continue;
    let costo;
    try {
      costo = cents(r.costo);
    } catch {
      continue;
    }
    if (costo > 0n) index.set(String(r.producto_id), costo);
  }
  return index;
}

/** Última compra con fecha <= `fecha` (búsqueda binaria sobre la lista ordenada). */
function compraVigente(list, fecha) {
  if (!list || !list.length || !fecha) return null;
  let lo = 0;
  let hi = list.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].fecha <= fecha) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found >= 0 ? list[found] : null;
}

/** División entera redondeando half-away-from-zero. */
function divRedondeada(num, den) {
  const sign = num < 0n ? -1n : 1n;
  const abs = num * sign;
  return sign * ((abs + den / 2n) / den);
}

/** Costo total de una línea: décimos de unidad × costo unitario (centavos) / 10. */
function costoDeLinea(decimos, costoUnitario) {
  return divRedondeada(BigInt(decimos) * costoUnitario, 10n);
}

function motivoNoAtribuible(linea) {
  if (linea.es_flete) return 'FLETE';
  if (linea.tipo === 'NOTA_DEBITO') return 'NOTA_DEBITO';
  if (linea.tipo === 'NOTA_CREDITO' && !linea.referencia_id)
    return 'NOTA_SIN_REFERENCIA';
  if (linea.segmento === 'pendiente') return 'PENDIENTE';
  return null;
}

/**
 * Costea una línea. `linea` necesita: producto_id, cantidad_decimos (con signo), fecha,
 * tipo, referencia_id, referencia_fecha, segmento, es_flete.
 * Devuelve { fuente, motivo?, costo_unitario, costo_total, compra_id, fecha_compra, proveedor }.
 */
function costearLinea(linea, { compras, ficha }) {
  const motivo = motivoNoAtribuible(linea);
  if (motivo) {
    return {
      fuente: FUENTES.NO_ATRIBUIBLE,
      motivo,
      costo_unitario: null,
      costo_total: 0n,
      compra_id: null,
      fecha_compra: null,
      proveedor: null,
    };
  }
  const sinCosto = {
    fuente: FUENTES.SIN_COSTO,
    costo_unitario: null,
    costo_total: 0n,
    compra_id: null,
    fecha_compra: null,
    proveedor: null,
  };
  if (linea.producto_id == null) return sinCosto;
  // NC referenciada: revierte el costo con que se vendió la factura original.
  const fechaCosto =
    linea.tipo === 'NOTA_CREDITO' && linea.referencia_fecha
      ? linea.referencia_fecha
      : linea.fecha;
  const key = String(linea.producto_id);
  const compra = compraVigente(compras.get(key), fechaCosto);
  if (compra) {
    return {
      fuente: FUENTES.COMPRA,
      costo_unitario: compra.costo,
      costo_total: costoDeLinea(linea.cantidad_decimos, compra.costo),
      compra_id: compra.compra_id,
      fecha_compra: compra.fecha,
      proveedor: compra.proveedor,
    };
  }
  const costoFicha = ficha.get(key);
  if (costoFicha) {
    return {
      fuente: FUENTES.FICHA,
      costo_unitario: costoFicha,
      costo_total: costoDeLinea(linea.cantidad_decimos, costoFicha),
      compra_id: null,
      fecha_compra: null,
      proveedor: null,
    };
  }
  return sinCosto;
}

/** Costea todas las líneas. Devuelve un arreglo paralelo a `lineas`. */
function costearLineas(lineas, { costos_compra, costos_ficha } = {}) {
  const ctx = {
    compras: indexarCostosCompra(costos_compra),
    ficha: indexarCostosFicha(costos_ficha),
  };
  return lineas.map((l) => costearLinea(l, ctx));
}

const vacio = () => ({ neto: 0n, costo: 0n, ganancia: 0n, lineas: 0, decimos: 0 });
function sumar(acum, linea, costeo) {
  acum.neto += linea.neto;
  acum.costo += costeo.costo_total;
  acum.ganancia += linea.neto - costeo.costo_total;
  acum.lineas += 1;
  acum.decimos += linea.cantidad_decimos;
}

/** Margen en puntos porcentuales con 2 decimales ("23.45"), o null sin base. */
function margenPorcentaje(ganancia, neto) {
  if (neto <= 0n) return null;
  const centesimas = divRedondeada(ganancia * 10000n, neto);
  const abs = centesimas < 0n ? -centesimas : centesimas;
  return `${centesimas < 0n ? '-' : ''}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`;
}

/** Porcentaje de `parte` sobre `total` con 1 decimal ("87.5"), o null si total <= 0. */
function participacion(parte, total) {
  if (total <= 0n) return null;
  const decimas = divRedondeada(parte * 1000n, total);
  const abs = decimas < 0n ? -decimas : decimas;
  return `${decimas < 0n ? '-' : ''}${abs / 10n}.${abs % 10n}`;
}

/**
 * Resume líneas ya costeadas. `items`: [{ linea, costeo }].
 * Devuelve los acumulados por fuente y la cobertura de importe/líneas/unidades.
 */
function resumirRentabilidad(items) {
  const cubierto = vacio();
  const estimado = vacio();
  const sinCosto = vacio();
  const noAtribuible = { ...vacio(), motivos: {} };
  for (const { linea, costeo } of items) {
    if (costeo.fuente === FUENTES.COMPRA) sumar(cubierto, linea, costeo);
    else if (costeo.fuente === FUENTES.FICHA) sumar(estimado, linea, costeo);
    else if (costeo.fuente === FUENTES.SIN_COSTO) {
      sinCosto.neto += linea.neto;
      sinCosto.lineas += 1;
      sinCosto.decimos += linea.cantidad_decimos;
    } else {
      noAtribuible.neto += linea.neto;
      noAtribuible.lineas += 1;
      noAtribuible.decimos += linea.cantidad_decimos;
      const m = (noAtribuible.motivos[costeo.motivo] ??= {
        neto: 0n,
        lineas: 0,
      });
      m.neto += linea.neto;
      m.lineas += 1;
    }
  }
  // Cobertura sobre lo atribuible a productos (excluye fletes y no atribuibles).
  const netoAtribuible = cubierto.neto + estimado.neto + sinCosto.neto;
  const lineasAtribuibles = cubierto.lineas + estimado.lineas + sinCosto.lineas;
  const decimosAtribuibles =
    cubierto.decimos + estimado.decimos + sinCosto.decimos;
  const pct = (parte, total) => participacion(BigInt(parte), BigInt(total));
  return {
    cubierto,
    estimado,
    sinCosto,
    noAtribuible,
    atribuible: {
      neto: netoAtribuible,
      lineas: lineasAtribuibles,
      decimos: decimosAtribuibles,
    },
    cobertura: {
      importe_verificado: participacion(cubierto.neto, netoAtribuible),
      importe_estimado: participacion(estimado.neto, netoAtribuible),
      importe_sin_costo: participacion(sinCosto.neto, netoAtribuible),
      lineas_verificadas: pct(cubierto.lineas, lineasAtribuibles),
      lineas_estimadas: pct(estimado.lineas, lineasAtribuibles),
      lineas_sin_costo: pct(sinCosto.lineas, lineasAtribuibles),
      unidades_verificadas: pct(cubierto.decimos, decimosAtribuibles),
      unidades_estimadas: pct(estimado.decimos, decimosAtribuibles),
      unidades_sin_costo: pct(sinCosto.decimos, decimosAtribuibles),
    },
    // Verificado al 100 %: todo lo atribuible tiene una compra previa que lo respalda.
    cobertura_completa:
      lineasAtribuibles > 0 && estimado.lineas === 0 && sinCosto.lineas === 0,
  };
}

module.exports = {
  FUENTES,
  MOTIVOS_NO_ATRIBUIBLE,
  indexarCostosCompra,
  indexarCostosFicha,
  compraVigente,
  costoDeLinea,
  costearLinea,
  costearLineas,
  resumirRentabilidad,
  margenPorcentaje,
  participacion,
};
