/**
 * Categorías de gasto por defecto. Son las mismas que mostraba el formulario
 * (frontend/hooks/gastos/useFormularioGasto.js) para no cambiar los textos que ya
 * quedaron guardados en gastos.descripcion y que usan los reportes.
 * Mientras la tabla categorias_gastos esté vacía se usan estas; si el gerente agrega
 * categorías, la tabla pasa a ser la fuente (ver gastosService.listarCategorias).
 */
const CATEGORIA_OTROS = 'Otros gastos operativos';

const CATEGORIAS_GASTO_DEFAULT = [
  'Combustible',
  'Mantenimiento de vehículos',
  'Servicios públicos (luz, gas, agua)',
  'Internet y telefonía',
  'Material de oficina',
  'Limpieza y mantenimiento',
  'Seguros',
  'Impuestos y tasas',
  'Publicidad y marketing',
  'Capacitación y cursos',
  'Herramientas y equipos',
  'Reparaciones menores',
  'Viáticos y comidas',
  'Alquiler de equipos',
  'Honorarios profesionales',
  'Gastos bancarios',
  CATEGORIA_OTROS,
];

module.exports = { CATEGORIAS_GASTO_DEFAULT, CATEGORIA_OTROS };
