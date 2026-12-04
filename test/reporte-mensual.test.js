const test = require('node:test');
const assert = require('node:assert');
const {
  decidirAccion, extraerConsultaTipo1, aISO, diaSiguiente, COLUMNAS,
} = require('../src/shared/ingesta/reporte-mensual');
const { getFechas, resumirDias, puedeCrearDia } = require('../src/clientes/contactoeficaz/reporte/gestiones');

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

test('decidirAccion: día inexistente solo se crea con crearDia (job diario), no desde Wolkvox/IPB', () => {
  assert.strictEqual(decidirAccion({ filasReporteDia: 0, faltantes: 500 }), 'esperar_job');
  assert.strictEqual(decidirAccion({ filasReporteDia: 0, faltantes: null, crearDia: true }), 'crear');
  assert.strictEqual(decidirAccion({ filasReporteDia: 1000, faltantes: 0 }), 'al_dia');
  assert.strictEqual(decidirAccion({ filasReporteDia: 1000, faltantes: 5 }), 'completar');
  assert.strictEqual(decidirAccion({ filasReporteDia: 1000, faltantes: 5, crearDia: true }), 'completar');
});

// Forma de REPORTE.VW_GESTIONES_MES: tipo 1 en vivo (hoy) UNION ALL la tabla.
const VISTA = `CREATE   VIEW [REPORTE].[VW_GESTIONES_MES]
AS
SELECT GES.TIPO AS CODIGO_TIPO,
GES.CODIGO, GES.FECHA_GESTION
FROM (SELECT 1 TIPO, TX.ID CODIGO, TX.FEC_GEST_DT FECHA_GESTION FROM CALL.TBL_GESTION_CALL TX
  WHERE TX.FLG_EST_BO = 1
	AND CONVERT(DATE,TX.FEC_GEST_DT) = CONVERT(DATE,GETDATE())) GES
UNION ALL
SELECT CODIGO_TIPO,
CODIGO,
FECHA_GESTION
FROM REPORTE.TBL_GESTIONES_MENSUAL WITH (NOLOCK);`;

test('extraerConsultaTipo1: toma el bloque en vivo y cambia hoy por el rango', () => {
  const columnasOk = VISTA.replace('CODIGO,\nFECHA_GESTION', COLUMNAS.filter(c => !['CODIGO_TIPO', 'EMAIL'].includes(c)).join(',\n'));
  const { consulta, columnas } = extraerConsultaTipo1(columnasOk);
  assert.match(consulta, /^SELECT GES\.TIPO AS CODIGO_TIPO/);
  assert.match(consulta, /TX\.FEC_GEST_DT >= @ini AND TX\.FEC_GEST_DT < @fin\) GES\s*$/);
  assert.doesNotMatch(consulta, /GETDATE|UNION/i);
  assert.strictEqual(columnas.length, 49);
  assert.strictEqual(columnas[0], 'CODIGO_TIPO');
});

test('extraerConsultaTipo1: falla si la vista cambió de forma', () => {
  assert.throws(() => extraerConsultaTipo1(VISTA.replace('CONVERT(DATE,GETDATE())', "'2026-12-01'")), /filtro de fecha/);
  assert.throws(() => extraerConsultaTipo1(VISTA.replace('GES.TIPO AS', 'TIPO AS')), /bloque tipo 1/);
  assert.throws(() => extraerConsultaTipo1(VISTA), /columnas inesperadas/); // solo 3 columnas
  assert.throws(() => extraerConsultaTipo1(''), /bloque tipo 1/);
});

test('puedeCrearDia: solo días pasados del mes de ayer', () => {
  assert.strictEqual(puedeCrearDia('2026-12-03', '2026-12-04'), true);
  assert.strictEqual(puedeCrearDia('2026-12-04', '2026-12-04'), false);       // hoy no
  assert.strictEqual(puedeCrearDia('2026-11-30', '2026-12-04'), false);       // mes anterior ya borrado
  assert.strictEqual(puedeCrearDia('2026-11-30', '2026-12-01'), true);        // el día 1 cierra noviembre
  assert.strictEqual(puedeCrearDia('2026-11-28', '2026-12-01'), true);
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

  const c = resumirDias([
    { fecha: '2026-12-03', accion: 'crear', tipo1: 31650, faltantes: 453497, insertadas: 490023 },
    { fecha: '2026-12-02', accion: 'al_dia' },
  ]);
  assert.strictEqual(c.status, 'ok');
  assert.strictEqual(c.creados, 1);
  assert.strictEqual(c.insertadas, 31650 + 490023);
  assert.match(c.detalle, /^03\/12: día cargado \(31.650 CRM \+ 490.023 cargas\)$/);

  const e = resumirDias([{ fecha: '2026-11-27', accion: 'error', error: 'timeout' }]);
  assert.strictEqual(e.status, 'error');
  assert.match(e.error, /timeout/);
});
