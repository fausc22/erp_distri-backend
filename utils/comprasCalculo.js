/**
 * Cálculos y validaciones puras de compras a proveedores.
 * Sin acceso a base de datos: el servicio las usa dentro de la transacción y los
 * tests las ejecutan sin conexión. Todo el dinero se opera en centavos enteros.
 *
 * Convenciones (idénticas a compras_cont):
 *  - costo: costo unitario NETO (sin IVA) pagado al proveedor.
 *  - precio_venta: precio de venta unitario NETO (sin IVA), igual que productos.precio.
 *  - subtotal de línea = cantidad × costo, redondeado a centavos.
 *  - IVA de línea: reparto proporcional del IVA total, con resto asignado para que
 *    la suma de líneas coincida exactamente con el IVA de cabecera.
 */
const AppError = require('../errors/AppError');

const IVA_PERMITIDOS = [0, 10.5, 21];
const MAX_IMPORTE = 99999999.99;
const MAX_CANTIDAD = 99999999.999;
const TOLERANCIA_CENTAVOS = 1;

const aCentavos = (valor) => Math.round((Number(valor) + Number.EPSILON) * 100);
const deCentavos = (centavos) => Number((centavos / 100).toFixed(2));

function numeroFinito(valor) {
  if (valor === null || valor === undefined || valor === '') return NaN;
  if (typeof valor === 'number') return valor;
  const normalizado = String(valor).trim().replace(',', '.');
  return normalizado === '' ? NaN : Number(normalizado);
}

function errorValidacion(mensaje, details = null) {
  return new AppError(mensaje, 'VALIDATION_ERROR', 400, details);
}

/**
 * Normaliza y valida una línea. Acepta los nombres usados por el frontend
 * (id, precio_costo, precio_venta) y los de la base (producto_id, costo).
 */
function normalizarLineaCompra(raw, indice = 0, { decimales = 3 } = {}) {
  const etiqueta = `Línea ${indice + 1}`;
  const productoId = Number(raw?.id ?? raw?.producto_id);
  if (!Number.isInteger(productoId) || productoId <= 0) {
    throw errorValidacion(`${etiqueta}: producto inválido`, { linea: indice });
  }

  const cantidad = numeroFinito(raw?.cantidad);
  if (!Number.isFinite(cantidad) || cantidad <= 0) {
    throw errorValidacion(`${etiqueta}: la cantidad debe ser mayor a 0`, { linea: indice });
  }
  if (cantidad > MAX_CANTIDAD) {
    throw errorValidacion(`${etiqueta}: cantidad fuera de rango`, { linea: indice });
  }
  const cantidadMilesimas = Math.round(cantidad * 1000);
  if (cantidadMilesimas <= 0) {
    throw errorValidacion(`${etiqueta}: la cantidad mínima es 0,001`, { linea: indice });
  }
  // Si la base todavía tiene columnas de stock/cantidad con 1 decimal (antes de M018/M020)
  // no se aceptan más decimales: stock y detalle de compra quedarían desalineados.
  const factor = 10 ** decimales;
  if (Math.abs(cantidad * factor - Math.round(cantidad * factor)) > 1e-6) {
    throw errorValidacion(
      `${etiqueta}: la cantidad admite hasta ${decimales} decimal${decimales === 1 ? '' : 'es'}`,
      { linea: indice, decimales }
    );
  }

  const costo = numeroFinito(raw?.precio_costo ?? raw?.costo);
  if (!Number.isFinite(costo) || costo <= 0) {
    throw errorValidacion(`${etiqueta}: el costo debe ser mayor a 0`, { linea: indice });
  }
  const costoCentavos = aCentavos(costo);
  if (costoCentavos <= 0 || costoCentavos > MAX_IMPORTE * 100) {
    throw errorValidacion(`${etiqueta}: costo fuera de rango`, { linea: indice });
  }

  let precioVentaCentavos = null;
  const crudoVenta = raw?.precio_venta ?? raw?.precioVenta;
  if (crudoVenta !== undefined && crudoVenta !== null && crudoVenta !== '') {
    const precioVenta = numeroFinito(crudoVenta);
    if (!Number.isFinite(precioVenta) || precioVenta < 0 || precioVenta > MAX_IMPORTE) {
      throw errorValidacion(`${etiqueta}: precio de venta inválido`, { linea: indice });
    }
    precioVentaCentavos = aCentavos(precioVenta);
  }

  const subtotalCentavos = Math.round((cantidadMilesimas * costoCentavos) / 1000);
  if (subtotalCentavos > MAX_IMPORTE * 100) {
    throw errorValidacion(`${etiqueta}: subtotal fuera de rango`, { linea: indice });
  }

  return {
    producto_id: productoId,
    producto_nombre: raw?.nombre ?? raw?.producto_nombre ?? null,
    producto_um: raw?.unidad_medida ?? raw?.producto_um ?? null,
    cantidad: cantidadMilesimas / 1000,
    cantidadMilesimas,
    costo: deCentavos(costoCentavos),
    costoCentavos,
    precio_venta: precioVentaCentavos === null ? null : deCentavos(precioVentaCentavos),
    precioVentaCentavos,
    subtotal: deCentavos(subtotalCentavos),
    subtotalCentavos,
  };
}

function normalizarLineasCompra(productos, opciones = {}) {
  if (!Array.isArray(productos) || productos.length === 0) {
    throw errorValidacion('Datos incompletos. Se requiere al menos un producto.');
  }
  if (productos.length > 500) {
    throw errorValidacion('La compra supera el máximo de 500 renglones.');
  }
  const lineas = productos.map((p, i) => normalizarLineaCompra(p, i, opciones));
  const vistos = new Set();
  for (const linea of lineas) {
    if (vistos.has(linea.producto_id)) {
      throw errorValidacion(
        `El producto ${linea.producto_nombre || linea.producto_id} está repetido en la compra. Unifique las cantidades en un solo renglón.`,
        { producto_id: linea.producto_id }
      );
    }
    vistos.add(linea.producto_id);
  }
  return lineas;
}

/** IVA por defecto: cada línea con la alícuota de su producto (0 / 10,5 / 21). */
function calcularIvaPorProducto(lineas, ivaPorProducto = {}) {
  return lineas.reduce((acc, linea) => {
    const crudo = Number(ivaPorProducto[linea.producto_id]);
    const alicuota = IVA_PERMITIDOS.includes(crudo) ? crudo : 21;
    return acc + Math.round((linea.subtotalCentavos * alicuota) / 100);
  }, 0);
}

/** Reparte `totalCentavos` según los pesos, método del mayor resto: la suma es exacta. */
function repartirCentavos(pesos, totalCentavos) {
  const sumaPesos = pesos.reduce((a, b) => a + b, 0);
  if (totalCentavos <= 0 || sumaPesos <= 0) return pesos.map(() => 0);
  const base = pesos.map((p) => Math.floor((p * totalCentavos) / sumaPesos));
  let resto = totalCentavos - base.reduce((a, b) => a + b, 0);
  const orden = pesos
    .map((p, i) => ({ i, frac: (p * totalCentavos) / sumaPesos - base[i] }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; resto > 0 && k < orden.length; k += 1, resto -= 1) {
    base[orden[k].i] += 1;
  }
  return base;
}

/**
 * Totales de la compra. Fuente de verdad: las líneas. Si el cliente envía
 * subtotal/total y no concilian (tolerancia 1 centavo) se rechaza: evita guardar
 * una cabecera distinta de lo que realmente se registró.
 */
function calcularTotalesCompra({ lineas, ivaTotal, subtotal, total, ivaPorProducto = {} }) {
  const subtotalCentavos = lineas.reduce((acc, l) => acc + l.subtotalCentavos, 0);

  let ivaCentavos;
  const ivaCrudo = numeroFinito(ivaTotal);
  if (ivaTotal === undefined || ivaTotal === null || ivaTotal === '') {
    ivaCentavos = calcularIvaPorProducto(lineas, ivaPorProducto);
  } else {
    if (!Number.isFinite(ivaCrudo) || ivaCrudo < 0) {
      throw errorValidacion('El IVA total debe ser un número mayor o igual a 0');
    }
    ivaCentavos = aCentavos(ivaCrudo);
  }
  if (ivaCentavos > subtotalCentavos) {
    throw errorValidacion('El IVA no puede superar el subtotal de la compra');
  }

  const totalCentavos = subtotalCentavos + ivaCentavos;
  if (totalCentavos <= 0 || totalCentavos > MAX_IMPORTE * 100) {
    throw errorValidacion('El total de la compra debe ser mayor a 0 y menor a $99.999.999,99');
  }

  const verificar = (valor, esperado, nombre) => {
    if (valor === undefined || valor === null || valor === '') return;
    const n = numeroFinito(valor);
    if (!Number.isFinite(n) || Math.abs(aCentavos(n) - esperado) > TOLERANCIA_CENTAVOS) {
      throw new AppError(
        `El ${nombre} enviado no coincide con el detalle de la compra (esperado ${deCentavos(esperado).toFixed(2)})`,
        'TOTAL_INCONSISTENTE',
        400,
        { esperado: deCentavos(esperado), recibido: valor }
      );
    }
  };
  verificar(subtotal, subtotalCentavos, 'subtotal');
  verificar(total, totalCentavos, 'total');

  const ivaLineas = repartirCentavos(
    lineas.map((l) => l.subtotalCentavos),
    ivaCentavos
  );

  return {
    subtotal: deCentavos(subtotalCentavos),
    subtotalCentavos,
    iva_total: deCentavos(ivaCentavos),
    ivaCentavos,
    total: deCentavos(totalCentavos),
    totalCentavos,
    lineas: lineas.map((linea, i) => ({
      ...linea,
      iva: deCentavos(ivaLineas[i]),
    })),
  };
}

/**
 * Fecha de la compra 'YYYY-MM-DD'. Por defecto, hoy (hora local del servidor).
 * Se rechazan fechas inválidas y futuras (>1 día, por diferencias de huso horario).
 */
function normalizarFechaCompra(fecha, ahora = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const hoy = `${ahora.getFullYear()}-${pad(ahora.getMonth() + 1)}-${pad(ahora.getDate())}`;
  if (fecha === undefined || fecha === null || fecha === '') return hoy;
  const texto = String(fecha).slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(texto);
  if (!m) throw errorValidacion('La fecha de la compra es inválida (use AAAA-MM-DD)');
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (
    d.getFullYear() !== Number(m[1]) ||
    d.getMonth() !== Number(m[2]) - 1 ||
    d.getDate() !== Number(m[3]) ||
    Number(m[1]) < 2000
  ) {
    throw errorValidacion('La fecha de la compra es inválida');
  }
  const limite = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate() + 1);
  if (d > limite) throw errorValidacion('La fecha de la compra no puede ser futura');
  return texto;
}

/**
 * Contenido relevante para la clave de idempotencia (ignora el orden de los renglones).
 * La fecha NO forma parte: un reintento tras medianoche con la fecha por defecto distinta
 * sigue siendo la misma operación.
 */
function payloadCanonicoCompra({ proveedorId, cuentaId, actualizarStock, totales }) {
  return {
    proveedor_id: Number(proveedorId),
    cuenta_id: cuentaId ? Number(cuentaId) : null,
    actualizar_stock: actualizarStock !== false,
    iva_total: totales.iva_total,
    total: totales.total,
    lineas: totales.lineas
      .map((l) => ({
        p: l.producto_id,
        c: l.cantidad,
        k: l.costo,
        v: l.precio_venta,
      }))
      .sort((a, b) => a.p - b.p),
  };
}

module.exports = {
  IVA_PERMITIDOS,
  aCentavos,
  deCentavos,
  normalizarLineaCompra,
  normalizarLineasCompra,
  calcularIvaPorProducto,
  repartirCentavos,
  calcularTotalesCompra,
  normalizarFechaCompra,
  payloadCanonicoCompra,
};
