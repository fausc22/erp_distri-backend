const { moneyToCents, compararFilasLibroIva } = require('../consultas/vistas');

const MESES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
];

/** Línea de flete: el nombre lo dice, o el producto plantilla aunque la descripción se haya editado. */
const ES_LINEA_FLETE_SQL = `(
  UPPER(COALESCE(vc.producto_nombre, '')) LIKE '%FLETE%'
  OR UPPER(TRIM(COALESCE(p.nombre, ''))) = 'FLETE DE HACIENDA'
)`;

const MAX_MESES = 12;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function ultimoDiaMes(anio, mes) {
  return new Date(anio, mes, 0).getDate();
}

function entero(valor) {
  const n = Number(valor);
  return Number.isInteger(n) ? n : NaN;
}

function aCentavos(valor) {
  if (valor === null || valor === undefined || valor === '') return 0;
  const n = Number(valor);
  if (!Number.isFinite(n)) return 0;
  const exacto = moneyToCents(n.toFixed(2));
  return exacto === null ? 0 : exacto;
}

function esNotaCredito(tipoDoc) {
  const tipo = String(tipoDoc || 'FACTURA').trim().toUpperCase().replace(/\s+/g, '_');
  return tipo === 'NOTA_CREDITO' || tipo === 'NOTA_DE_CREDITO';
}

function nombreComprobante(tipoDocRaw, tipoFRaw) {
  const tipoDoc = String(tipoDocRaw || '').trim().toUpperCase();
  const tipoF = String(tipoFRaw || '').trim().toUpperCase();
  if (tipoDoc === 'NOTA_DEBITO' || tipoDoc === 'NOTA DEBITO') {
    return `NOTA DE DÉBITO ${tipoF}`.trim();
  }
  if (tipoDoc === 'NOTA_CREDITO' || tipoDoc === 'NOTA CREDITO') {
    return `NOTA DE CRÉDITO ${tipoF}`.trim();
  }
  if (tipoDoc === 'FACTURA' || !tipoDoc) {
    return `FACTURA ${tipoF}`.trim();
  }
  return `${tipoDoc.replace(/_/g, ' ')} ${tipoF}`.trim();
}

function formatearDia(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return iso || '';
  return `${Number(m[3])}/${Number(m[2])}/${m[1]}`;
}

/**
 * Acepta un mes (mes + anio) o un rango (mesDesde/anioDesde/mesHasta/anioHasta).
 * El fin es el último día del mes final.
 */
function resolverPeriodoFletes(body) {
  const b = body || {};
  const tieneRango = b.mesDesde != null || b.mesHasta != null || b.anioDesde != null || b.anioHasta != null;
  const unSoloMes = !tieneRango && b.mes != null && b.anio != null;

  const mesDesde = entero(unSoloMes ? b.mes : (b.mesDesde ?? b.mes));
  const anioDesde = entero(unSoloMes ? b.anio : (b.anioDesde ?? b.anio));
  const mesHasta = entero(unSoloMes ? b.mes : (b.mesHasta ?? b.mesDesde ?? b.mes));
  const anioHasta = entero(unSoloMes ? b.anio : (b.anioHasta ?? b.anioDesde ?? b.anio));

  const mesOk = (m) => Number.isInteger(m) && m >= 1 && m <= 12;
  const anioOk = (a) => Number.isInteger(a) && a >= 2000 && a <= 2100;
  if (!mesOk(mesDesde) || !mesOk(mesHasta) || !anioOk(anioDesde) || !anioOk(anioHasta)) {
    return { error: 'Debe indicar mes y año de inicio y de fin' };
  }

  const desdeIndex = anioDesde * 12 + mesDesde;
  const hastaIndex = anioHasta * 12 + mesHasta;
  if (hastaIndex < desdeIndex) {
    return { error: 'El mes final es anterior al mes inicial' };
  }
  const cantidadMeses = hastaIndex - desdeIndex + 1;
  if (cantidadMeses > MAX_MESES) {
    return { error: `El período no puede superar ${MAX_MESES} meses` };
  }

  const desde = `${anioDesde}-${pad2(mesDesde)}-01`;
  const hasta = `${anioHasta}-${pad2(mesHasta)}-${pad2(ultimoDiaMes(anioHasta, mesHasta))}`;

  const meses = [];
  let anio = anioDesde;
  let mes = mesDesde;
  while (anio * 12 + mes <= hastaIndex) {
    meses.push({
      anio,
      mes,
      clave: `${anio}-${pad2(mes)}`,
      nombre: `${MESES[mes - 1]} ${anio}`
    });
    mes += 1;
    if (mes > 12) {
      mes = 1;
      anio += 1;
    }
  }

  const periodoTexto = cantidadMeses === 1
    ? `${MESES[mesDesde - 1]} ${anioDesde}`
    : `${formatearDia(desde)} al ${formatearDia(hasta)}`;

  return { desde, hasta, meses, periodoTexto, mesDesde, anioDesde, mesHasta, anioHasta };
}

function sumar(items, campo) {
  return items.reduce((acc, item) => acc + item[campo], 0);
}

/**
 * Una fila por línea de flete, agrupadas por mes. La nota de crédito resta.
 * `cantidad` de cada mes y del total cuenta comprobantes distintos, no líneas.
 */
function armarListadoFletes(lineas, periodo) {
  const porMes = new Map(periodo.meses.map((m) => [m.clave, []]));

  // sort es estable: dentro de un mismo comprobante se conserva el orden de las líneas.
  const ordenadas = [...(lineas || [])].sort(compararFilasLibroIva);
  for (const fila of ordenadas) {
    const lista = porMes.get(String(fila.periodo || '').slice(0, 7));
    if (!lista) continue;

    const signo = esNotaCredito(fila.tipo_doc) ? -1 : 1;
    const neto = aCentavos(fila.subtotal) * signo;
    const iva = aCentavos(fila.iva) * signo;
    lista.push({
      venta_id: fila.venta_id,
      fecha: fila.fecha,
      comprobante: nombreComprobante(fila.tipo_doc, fila.tipo_f),
      numero: fila.numero_factura || '-',
      cliente: fila.cliente_nombre || 'Sin nombre',
      cuit: fila.cliente_cuit || '-',
      producto: String(fila.producto_nombre || 'FLETE').replace(/\s+/g, ' ').trim(),
      cantidad: Number(fila.cantidad) || 0,
      neto,
      iva,
      total: neto + iva
    });
  }

  const meses = periodo.meses.map((m) => {
    const filas = porMes.get(m.clave) || [];
    return {
      ...m,
      lineas: filas,
      cantidad: new Set(filas.map((f) => f.venta_id)).size,
      neto: sumar(filas, 'neto'),
      iva: sumar(filas, 'iva'),
      total: sumar(filas, 'total')
    };
  });

  const todos = meses.flatMap((m) => m.lineas);
  return {
    meses,
    multiple: meses.length > 1,
    cantidadComprobantes: new Set(todos.map((f) => f.venta_id)).size,
    neto: sumar(meses, 'neto'),
    iva: sumar(meses, 'iva'),
    total: sumar(meses, 'total')
  };
}

function pesosDesdeCentavos(centavos) {
  return centavos / 100;
}

/**
 * Si el período ya terminó pero la última venta cargada es anterior a su fin, el PDF avisa:
 * los meses sin comprobantes pueden ser meses sin datos en esa base, no meses sin fletes.
 */
function avisoDatosIncompletos(ultimaVenta, periodo, hoy) {
  const ultima = String(ultimaVenta || '').slice(0, 10);
  const actual = String(hoy || '').slice(0, 10);
  if (!ultima) {
    return 'La base consultada no tiene ventas facturadas cargadas.';
  }
  if (ultima >= periodo.hasta || periodo.hasta >= actual) return '';
  return `Las ventas cargadas en esta base llegan hasta el ${formatearDia(ultima)}. ` +
    'Los días y meses posteriores figuran sin comprobantes porque no hay datos, no porque no haya fletes.';
}

module.exports = {
  ES_LINEA_FLETE_SQL,
  MESES,
  resolverPeriodoFletes,
  armarListadoFletes,
  pesosDesdeCentavos,
  avisoDatosIncompletos,
  aCentavos
};
