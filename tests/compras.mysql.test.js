/**
 * Integración compras + gastos contra MySQL aislado (socket local). NO usa .env.
 * Ejecuta los servicios reales con SQL real: atomicidad, idempotencia, concurrencia,
 * costo/precio de catálogo, kardex, fondos, anulación y último costo.
 *
 *   ERP_TEST_DB=erp_compras_test  (esquema Nov2026 + M009 + M018 + M020)
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const SOCK = process.env.COMPRAS_TEST_SOCKET || '/tmp/erp-reportes-mysql/mysql.sock';
const DB = process.env.COMPRAS_TEST_DB || 'erp_compras_test';

const uuid = () => crypto.randomUUID();

async function run() {
  if (!fs.existsSync(SOCK)) {
    console.log('⏭️  compras.mysql.test.js OMITIDO: no hay MySQL aislado en', SOCK);
    return;
  }
  let pool;
  try {
    pool = mysql.createPool({ socketPath: SOCK, user: 'root', database: DB, connectionLimit: 8, multipleStatements: true });
    await pool.query('SELECT 1');
  } catch (e) {
    console.log('⏭️  compras.mysql.test.js OMITIDO: no conecta', e.message);
    return;
  }
  assert.ok(SOCK.startsWith('/tmp/'), 'solo instancia aislada en /tmp');

  // Sustituye el pool de producción por el del socket de prueba (los servicios no cambian).
  const dbPath = require.resolve('../db/index');
  require.cache[dbPath] = {
    id: dbPath, filename: dbPath, loaded: true,
    exports: { query: (s, p) => pool.query(s, p), getConnection: () => pool.getConnection(), end: () => pool.end() },
  };

  // Migraciones idempotentes requeridas por el código
  for (const f of ['M009_operaciones_idempotencia.sql', 'M018_precision_operaciones.sql', 'M020_compras_costos.sql']) {
    await pool.query(fs.readFileSync(path.join(__dirname, '..', 'migrations', f), 'utf8'));
  }

  const comprasService = require('../services/comprasService');
  const gastosService = require('../services/gastosService');
  const AppError = require('../errors/AppError');

  const q = async (sql, params = []) => (await pool.query(sql, params))[0];
  const one = async (sql, params = []) => (await q(sql, params))[0];
  const rechaza = async (fn, code, statusCode) => {
    try {
      await fn();
    } catch (e) {
      assert.ok(e instanceof AppError, `esperaba AppError y llegó ${e && e.stack}`);
      if (code) assert.strictEqual(e.code, code, `código esperado ${code}, obtenido ${e.code}: ${e.message}`);
      if (statusCode) assert.strictEqual(e.statusCode, statusCode);
      return e;
    }
    assert.fail(`debía rechazar con ${code}`);
  };

  // --- Datos base ---
  await q('SET FOREIGN_KEY_CHECKS=0');
  for (const t of ['movimiento_fondos', 'movimiento_stock', 'compras_cont', 'compras', 'gastos',
    'operaciones_idempotencia', 'productos', 'proveedores', 'cuenta_fondos', 'categorias_gastos', 'categorias']) {
    await q(`DELETE FROM ${t}`);
  }
  await q('SET FOREIGN_KEY_CHECKS=1');
  await q("INSERT INTO categorias(id, nombre) VALUES (1,'General')");
  await q("INSERT IGNORE INTO empleados(id,nombre,apellido,usuario,password,rol) VALUES (12,'Vera','Vendedora','vera','x','VENDEDOR')");
  await q("INSERT INTO proveedores(id,nombre,cuit) VALUES (1,'Prov Uno','20-1'),(2,'Prov Dos','20-2')");
  await q("INSERT INTO cuenta_fondos(id,nombre,saldo) VALUES (1,'Caja',1000000),(2,'Banco',500)");
  await q(`INSERT INTO productos(id,nombre,unidad_medida,costo,precio,categoria_id,iva,stock_actual,activo) VALUES
    (1,'Alimento A','Unidades',100,150,1,21,10,1),
    (2,'Decapante B','Litros',0,200,1,10.5,0,1),
    (3,'Producto baja','Unidades',5,9,1,21,0,0),
    (4,'Producto C','Unidades',40,60,1,21,5,1)`);

  const gerente = { id: 77, nombre: 'Gina', apellido: 'Gerente', usuario: 'gina', rol: 'GERENTE' };
  const estado = async () => ({
    compras: Number((await one('SELECT COUNT(*) n FROM compras')).n),
    lineas: Number((await one('SELECT COUNT(*) n FROM compras_cont')).n),
    kardex: Number((await one('SELECT COUNT(*) n FROM movimiento_stock')).n),
    fondos: Number((await one('SELECT COUNT(*) n FROM movimiento_fondos')).n),
    ops: Number((await one('SELECT COUNT(*) n FROM operaciones_idempotencia')).n),
    saldo1: Number((await one('SELECT saldo FROM cuenta_fondos WHERE id=1')).saldo),
    stock1: Number((await one('SELECT stock_actual FROM productos WHERE id=1')).stock_actual),
  });

  const compraBase = (extra = {}) => ({
    proveedor_id: 1,
    proveedor_nombre: 'IGNORADO (el servidor usa el de la base)',
    fecha: '2026-12-01',
    cuentaId: 1,
    actualizarStock: true,
    productos: [
      { id: 1, nombre: 'x', cantidad: 2.5, precio_costo: 120, precio_venta: 180, subtotal: 1 },
      { id: 2, nombre: 'y', cantidad: 3, precio_costo: 50, precio_venta: 90, subtotal: 1 },
    ],
    ...extra,
  });

  // 1) Camino feliz: cabecera + renglones + stock + kardex + catálogo + fondos
  const opId = uuid();
  const s0 = await estado();
  const r1 = await comprasService.registrarCompraConStock(compraBase({ operacion_id: opId }), gerente);
  assert.ok(!r1.existing);
  assert.strictEqual(r1.subtotal, 450); // 2,5×120 + 3×50
  assert.strictEqual(r1.iva_total, 78.75); // 21% de 300 + 10,5% de 150
  assert.strictEqual(r1.total, 528.75);
  const cab = await one('SELECT * FROM compras WHERE id=?', [r1.compra_id]);
  assert.strictEqual(cab.proveedor_nombre, 'Prov Uno');
  assert.strictEqual(Number(cab.total), 528.75);
  assert.strictEqual(cab.empleado_id, 77, 'el empleado sale de la sesión');
  assert.strictEqual(cab.empleado_nombre, 'Gina Gerente');
  const lineas = await q('SELECT * FROM compras_cont WHERE compra_id=? ORDER BY producto_id', [r1.compra_id]);
  assert.strictEqual(lineas.length, 2);
  assert.strictEqual(Number(lineas[0].cantidad), 2.5);
  assert.strictEqual(Number(lineas[0].subtotal), 300);
  assert.strictEqual(Number(lineas[0].costo), 120);
  assert.strictEqual(Number(lineas[0].precio), 180);
  assert.strictEqual(Math.round((Number(lineas[0].IVA) + Number(lineas[1].IVA)) * 100), 7875);
  const p1 = await one('SELECT costo, precio, stock_actual FROM productos WHERE id=1');
  assert.deepStrictEqual([Number(p1.costo), Number(p1.precio), Number(p1.stock_actual)], [120, 180, 12.5]);
  const p2 = await one('SELECT costo, precio, stock_actual FROM productos WHERE id=2');
  assert.deepStrictEqual([Number(p2.costo), Number(p2.precio), Number(p2.stock_actual)], [50, 90, 3]);
  assert.strictEqual((await q("SELECT * FROM movimiento_stock WHERE referencia_tipo='compras' AND referencia_id=?", [r1.compra_id])).length, 2);
  const mf = await q("SELECT * FROM movimiento_fondos WHERE origen='compras' AND referencia_id=?", [r1.compra_id]);
  assert.strictEqual(mf.length, 1);
  assert.strictEqual(mf[0].tipo, 'EGRESO');
  assert.strictEqual((await estado()).saldo1, s0.saldo1 - 528.75);
  const cambio1 = r1.actualizaciones_catalogo.find((c) => c.producto_id === 1);
  assert.deepStrictEqual(
    [cambio1.costo_anterior, cambio1.costo_nuevo, cambio1.precio_anterior, cambio1.precio_nuevo],
    [100, 120, 150, 180]
  );

  // 2) Reintento (respuesta perdida): misma compra, sin efectos duplicados
  const sCompra = await estado();
  const r2 = await comprasService.registrarCompraConStock(compraBase({ operacion_id: opId }), gerente);
  assert.strictEqual(r2.existing, true);
  assert.strictEqual(r2.compra_id, r1.compra_id);
  assert.deepStrictEqual(await estado(), sCompra);
  // El orden de los renglones no cambia la identidad de la operación
  const r2b = await comprasService.registrarCompraConStock(
    compraBase({ operacion_id: opId, productos: compraBase().productos.slice().reverse() }), gerente);
  assert.strictEqual(r2b.existing, true);

  // 3) Misma operación con contenido distinto: conflicto 409
  await rechaza(() => comprasService.registrarCompraConStock(
    compraBase({ operacion_id: opId, productos: [{ id: 1, cantidad: 9, precio_costo: 120, precio_venta: 180 }] }), gerente),
    'OPERACION_CONFLICTO', 409);
  assert.deepStrictEqual(await estado(), sCompra);

  // 4) Concurrencia: dos solicitudes simultáneas con el mismo UUID => una sola compra
  const opConc = uuid();
  const sConc = await estado();
  const payloadConc = compraBase({ operacion_id: opConc, productos: [{ id: 4, cantidad: 1, precio_costo: 45, precio_venta: 70 }] });
  const resConc = await Promise.allSettled([
    comprasService.registrarCompraConStock(payloadConc, gerente),
    comprasService.registrarCompraConStock(payloadConc, gerente),
    comprasService.registrarCompraConStock(payloadConc, gerente),
  ]);
  const okConc = resConc.filter((x) => x.status === 'fulfilled');
  assert.ok(okConc.length >= 1);
  assert.strictEqual(new Set(okConc.map((x) => x.value.compra_id)).size, 1, 'una sola compra');
  assert.strictEqual(okConc.filter((x) => !x.value.existing).length, 1, 'un solo alta real');
  const sConc2 = await estado();
  assert.strictEqual(sConc2.compras, sConc.compras + 1);
  assert.strictEqual(sConc2.fondos, sConc.fondos + 1);
  assert.strictEqual(Number((await one('SELECT stock_actual FROM productos WHERE id=4')).stock_actual), 6);
  for (const x of resConc.filter((r) => r.status === 'rejected')) {
    assert.ok(x.reason instanceof AppError && x.reason.statusCode === 409, 'los perdedores reciben 409, no 500');
  }

  // 5) Validaciones: nada se persiste (rollback / rechazo previo)
  const sVal = await estado();
  await rechaza(() => comprasService.registrarCompraConStock(compraBase({ total: 999999 }), gerente), 'TOTAL_INCONSISTENTE');
  await rechaza(() => comprasService.registrarCompraConStock(
    compraBase({ productos: [{ id: 1, cantidad: -1, precio_costo: 10 }] }), gerente), 'VALIDATION_ERROR');
  await rechaza(() => comprasService.registrarCompraConStock(
    compraBase({ productos: [{ id: 1, cantidad: 1, precio_costo: 'abc' }] }), gerente), 'VALIDATION_ERROR');
  await rechaza(() => comprasService.registrarCompraConStock(
    compraBase({ productos: [{ id: 999, cantidad: 1, precio_costo: 10 }] }), gerente), 'PRODUCT_NOT_FOUND', 404);
  await rechaza(() => comprasService.registrarCompraConStock(
    compraBase({ productos: [{ id: 3, cantidad: 1, precio_costo: 10 }] }), gerente), 'PRODUCT_INACTIVE');
  await rechaza(() => comprasService.registrarCompraConStock(compraBase({ proveedor_id: 99 }), gerente), 'PROVEEDOR_NO_ENCONTRADO', 404);
  await rechaza(() => comprasService.registrarCompraConStock(compraBase({ fecha: '2099-01-01' }), gerente), 'VALIDATION_ERROR');
  await rechaza(() => comprasService.registrarCompraConStock(compraBase({ operacion_id: 'no-es-uuid' }), gerente), 'OPERACION_ID_REQUERIDO', 422);
  assert.deepStrictEqual(await estado(), sVal);

  // 6) Rollback total: cuenta inexistente => ni compra, ni stock, ni catálogo, ni reserva de idempotencia
  const opFalla = uuid();
  const costoAntes = Number((await one('SELECT costo FROM productos WHERE id=2')).costo);
  await rechaza(() => comprasService.registrarCompraConStock(compraBase({ operacion_id: opFalla, cuentaId: 999 }), gerente), 'CUENTA_INVALIDA');
  assert.deepStrictEqual(await estado(), sVal);
  assert.strictEqual(Number((await one('SELECT costo FROM productos WHERE id=2')).costo), costoAntes);
  // La misma operación puede reintentarse corregida (la reserva se revirtió)
  const rFix = await comprasService.registrarCompraConStock(compraBase({ operacion_id: opFalla, cuentaId: 1 }), gerente);
  assert.ok(!rFix.existing && rFix.compra_id);

  // 7) Compra con fecha anterior NO pisa el costo/precio de una compra más nueva
  const antes = await one('SELECT costo, precio FROM productos WHERE id=1');
  const rVieja = await comprasService.registrarCompraConStock(compraBase({
    fecha: '2026-11-01', operacion_id: uuid(),
    productos: [{ id: 1, cantidad: 1, precio_costo: 95, precio_venta: 140 }],
  }), gerente);
  const despues = await one('SELECT costo, precio FROM productos WHERE id=1');
  assert.deepStrictEqual([Number(despues.costo), Number(despues.precio)], [Number(antes.costo), Number(antes.precio)]);
  assert.strictEqual(rVieja.actualizaciones_catalogo[0].catalogo_actualizado, false);
  // pero el costo histórico queda registrado en la compra (lo usan los reportes)
  assert.strictEqual(Number((await one('SELECT costo FROM compras_cont WHERE compra_id=?', [rVieja.compra_id])).costo), 95);

  // 8) Sin precio de venta: se actualiza costo y se conserva el precio; actualizarStock=false no toca stock
  const stock4 = Number((await one('SELECT stock_actual FROM productos WHERE id=4')).stock_actual);
  await comprasService.registrarCompraConStock(compraBase({
    fecha: '2026-12-02', actualizarStock: false, operacion_id: uuid(),
    productos: [{ id: 4, cantidad: 1, precio_costo: 48 }],
  }), gerente);
  const p4 = await one('SELECT costo, precio, stock_actual FROM productos WHERE id=4');
  assert.deepStrictEqual([Number(p4.costo), Number(p4.precio), Number(p4.stock_actual)], [48, 70, stock4]);

  // 9) Último costo: proveedor > otro proveedor > catálogo
  await comprasService.registrarCompraConStock(compraBase({
    proveedor_id: 2, fecha: '2026-12-02', operacion_id: uuid(),
    productos: [{ id: 2, cantidad: 1, precio_costo: 55, precio_venta: 95 }],
  }), gerente);
  const uc = await comprasService.obtenerUltimosCostos({ proveedorId: 1, productoIds: [1, 2, 3, 4, 999] });
  const por = Object.fromEntries(uc.map((x) => [x.producto_id, x]));
  assert.strictEqual(por[1].origen, 'PROVEEDOR');
  assert.strictEqual(por[1].costo, 120); // última de prov 1 (la de 95 es anterior)
  assert.strictEqual(por[2].origen, 'PROVEEDOR');
  assert.strictEqual(por[2].costo, 50);
  const ucDos = Object.fromEntries((await comprasService.obtenerUltimosCostos({ proveedorId: 2, productoIds: [1, 2, 3] })).map((x) => [x.producto_id, x]));
  assert.strictEqual(ucDos[2].origen, 'PROVEEDOR');
  assert.strictEqual(ucDos[2].costo, 55);
  assert.strictEqual(ucDos[1].origen, 'OTRO_PROVEEDOR');
  assert.strictEqual(ucDos[1].proveedor_nombre, 'Prov Uno');
  assert.strictEqual(ucDos[3].origen, 'CATALOGO');
  assert.strictEqual(ucDos[3].costo, 5);
  assert.ok(!('999' in por), 'producto inexistente no se devuelve');

  // 10) Anulación: stock y fondos vuelven; la compra anulada deja de ser fuente de costo
  const sAnu = await estado();
  const stock2Antes = Number((await one('SELECT stock_actual FROM productos WHERE id=2')).stock_actual);
  const rAnular = await comprasService.registrarCompraConStock(compraBase({
    proveedor_id: 2, fecha: '2026-12-03', operacion_id: uuid(),
    productos: [{ id: 2, cantidad: 4, precio_costo: 70, precio_venta: 99 }],
  }), gerente);
  assert.strictEqual(Number((await one('SELECT stock_actual FROM productos WHERE id=2')).stock_actual), stock2Antes + 4);
  await comprasService.anularCompra(rAnular.compra_id, gerente);
  assert.strictEqual(Number((await one('SELECT stock_actual FROM productos WHERE id=2')).stock_actual), stock2Antes);
  assert.strictEqual((await estado()).saldo1 + 0, sAnu.saldo1);
  assert.strictEqual((await one('SELECT estado FROM compras WHERE id=?', [rAnular.compra_id])).estado, 'Anulada');
  const ucPost = (await comprasService.obtenerUltimosCostos({ proveedorId: 2, productoIds: [2] }))[0];
  assert.strictEqual(ucPost.costo, 55, 'la compra anulada no es fuente de costo');

  // 11) Gastos: idempotencia, fecha de ocurrencia, cuenta inválida y "Otros"
  const g0 = Number((await one('SELECT saldo FROM cuenta_fondos WHERE id=2')).saldo);
  const gOp = uuid();
  const hace2d = new Date(Date.now() - 2 * 86400000).toISOString();
  const gBody = { descripcion: 'Combustible', monto: '100,50', forma_pago: 'Efectivo', cuentaId: 2, operacion_id: gOp, fecha: hace2d };
  const rg1 = await gastosService.crearGasto(gBody, 12);
  assert.ok(!rg1.existing);
  const fila = await one('SELECT * FROM gastos WHERE id=?', [rg1.id]);
  assert.strictEqual(fila.empleado_id, 12);
  assert.strictEqual(Number(fila.monto), 100.5);
  const difDias = (Date.now() - new Date(fila.fecha).getTime()) / 86400000;
  assert.ok(difDias > 1.9 && difDias < 2.1, 'usa la fecha de ocurrencia, no la de sincronización');
  const rg2 = await gastosService.crearGasto(gBody, 12);
  assert.strictEqual(rg2.existing, true);
  assert.strictEqual(rg2.id, rg1.id);
  assert.strictEqual(Number((await one('SELECT saldo FROM cuenta_fondos WHERE id=2')).saldo), g0 - 100.5, 'descuenta una sola vez');
  assert.strictEqual(Number((await one("SELECT COUNT(*) n FROM movimiento_fondos WHERE origen='gastos' AND referencia_id=?", [rg1.id])).n), 1);
  // Un gasto intentado online (sin fecha) y reenviado desde la cola del teléfono (con fecha) es el mismo
  const { fecha: _omitida, ...gSinFecha } = gBody;
  const rgSinFecha = await gastosService.crearGasto(gSinFecha, 12);
  assert.strictEqual(rgSinFecha.existing, true);
  assert.strictEqual(rgSinFecha.id, rg1.id);
  // Dos gastos iguales con UUID distinto son dos gastos legítimos
  const rg3 = await gastosService.crearGasto({ ...gBody, operacion_id: uuid() }, 12);
  assert.notStrictEqual(rg3.id, rg1.id);
  assert.strictEqual(Number((await one('SELECT saldo FROM cuenta_fondos WHERE id=2')).saldo), g0 - 201);
  // Mismo UUID con otro contenido: conflicto
  await rechaza(() => gastosService.crearGasto({ ...gBody, monto: 5 }, 12), 'OPERACION_CONFLICTO', 409);
  // Cuenta inexistente: no queda nada
  const nGastos = Number((await one('SELECT COUNT(*) n FROM gastos')).n);
  await rechaza(() => gastosService.crearGasto({ ...gBody, operacion_id: uuid(), cuentaId: 999 }, 12), 'CUENTA_INVALIDA');
  assert.strictEqual(Number((await one('SELECT COUNT(*) n FROM gastos')).n), nGastos);
  // Otros sin detalle
  await rechaza(() => gastosService.crearGasto({ ...gBody, operacion_id: uuid(), descripcion: 'Otros gastos operativos' }, 12), 'DETALLE_REQUERIDO');
  // Concurrencia del mismo gasto
  const gConc = { ...gBody, operacion_id: uuid(), monto: 7 };
  const gRes = await Promise.allSettled([gastosService.crearGasto(gConc, 12), gastosService.crearGasto(gConc, 12)]);
  assert.strictEqual(new Set(gRes.filter((x) => x.status === 'fulfilled').map((x) => x.value.id)).size, 1);
  assert.strictEqual(Number((await one("SELECT COUNT(*) n FROM gastos WHERE monto=7")).n), 1);

  // 12) Categorías: defaults mientras la tabla esté vacía; la primera alta siembra los defaults
  const cat0 = await gastosService.listarCategorias();
  assert.strictEqual(cat0.origen, 'default');
  assert.strictEqual(cat0.categorias[cat0.categorias.length - 1].nombre, 'Otros gastos operativos');
  assert.strictEqual(cat0.categorias[cat0.categorias.length - 1].requiere_detalle, true);
  await gastosService.crearCategoria({ nombre: 'Peajes' });
  const cat1 = await gastosService.listarCategorias();
  assert.strictEqual(cat1.origen, 'tabla');
  assert.ok(cat1.categorias.some((c) => c.nombre === 'Peajes'));
  assert.ok(cat1.categorias.some((c) => c.nombre === 'Combustible'), 'los defaults se conservan');
  assert.strictEqual(cat1.categorias[cat1.categorias.length - 1].nombre, 'Otros gastos operativos');
  await rechaza(() => gastosService.crearCategoria({ nombre: 'peajes' }), 'CATEGORIA_DUPLICADA', 409);

  console.log('✅ compras.mysql.test.js OK');
  await pool.end();
  process.exit(0);
}

run().catch((error) => {
  console.error('❌ compras.mysql.test.js FAIL', error);
  process.exit(1);
});
