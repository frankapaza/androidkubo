const test = require('node:test');
const assert = require('node:assert');
const { decidirAccion, aISO, diaSiguiente, COLUMNAS } = require('../src/shared/ingesta/reporte-mensual');
const { getFechas, resumirDias } = require('../src/clientes/contactoeficaz/reporte/gestiones');

test('aISO acepta los formatos de Wolkvox, IPBusiness y dedup', () => {
  assert.strictEqual(aISO('20261127'), '2026-11-27');
  assert.strictEqual(aISO('2026-11-27'), '2026-11-27');
  assert.strictEqual(aISO('27/11/2026'), '2026-11-27');
  assert.throws(() => aISO('27-11-2026'));
});

test('diaSiguiente cruza fin de mes y año', () => {
  assert.strictEqual(diaSiguiente('2026-11-30'), '2026-12-01');
  assert.strictEqual(diaSiguiente('2026-12-31'), '2027-01-01');
});

test('decidirAccion: no toca días que el job antiguo aún no procesó', () => {
  assert.strictEqual(decidirAccion({ filasReporteDia: 0, faltantes: 500 }), 'esperar_job');
  assert.strictEqual(decidirAccion({ filasReporteDia: 1000, faltantes: 0 }), 'al_dia');
  assert.strictEqual(decidirAccion({ filasReporteDia: 1000, faltantes: 5 }), 'completar');
});

test('COLUMNAS: 50 columnas de TBL_GESTIONES_MENSUAL sin repetir', () => {
  assert.strictEqual(COLUMNAS.length, 50);
  assert.strictEqual(new Set(COLUMNAS).size, 50);
});

test('getFechas: últimos N días hasta ayer, nunca hoy', () => {
  assert.deepStrictEqual(getFechas({ REPORTE_GESTIONES_DIAS_ATRAS: '3' }, '2026-12-01'),
    ['2026-11-28', '2026-11-29', '2026-11-30']);
  assert.strictEqual(getFechas({}, '2026-12-01').length, 7);
});

test('getFechas: override manual con fin inclusivo', () => {
  assert.deepStrictEqual(getFechas({ REPORTE_GESTIONES_FECHA_INICIO: '2026-11-27' }, '2026-12-01'), ['2026-11-27']);
  assert.deepStrictEqual(
    getFechas({ REPORTE_GESTIONES_FECHA_INICIO: '2026-11-27', REPORTE_GESTIONES_FECHA_FIN: '2026-11-28' }, '2026-12-01'),
    ['2026-11-27', '2026-11-28']);
});

test('resumirDias: ok si todo al día, warning si completó, error si falló un día', () => {
  assert.strictEqual(resumirDias([{ fecha: '2026-11-26', accion: 'al_dia' }]).status, 'ok');

  const w = resumirDias([
    { fecha: '2026-11-26', accion: 'al_dia' },
    { fecha: '2026-11-27', accion: 'completar', faltantes: 10, insertadas: 12,
      porCampana: [{ camp: 477499, proveedor: 'BANCO SANTANDER', cartera: 'TEMPRANA', n: 10 }] },
  ]);
  assert.strictEqual(w.status, 'warning');
  assert.strictEqual(w.insertadas, 12);
  assert.match(w.detalle, /27\/11: 10 gestiones faltaban \(477499 BANCO SANTANDER TEMPRANA: 10\)/);

  const e = resumirDias([{ fecha: '2026-11-27', accion: 'error', error: 'timeout' }]);
  assert.strictEqual(e.status, 'error');
  assert.match(e.error, /timeout/);
});
