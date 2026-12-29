const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const {
  parsearLlamada, construirObservacion, construirUrl, getCampanas, fechaDesdeEnv, fechaDDMMYYYY,
  homologar, normalizarTelefono, construirIndiceTelefonos,
} = require('../src/clientes/incobro/ingesta/incobro');

const KEY = 'clave-de-prueba';

// Cifra igual que el proveedor (3DES 2-key ECB, clave MD5) y lo URL-encodea como llega en la API.
function cifrar(texto) {
  const key = crypto.createHash('md5').update(KEY, 'utf8').digest();
  const c = crypto.createCipheriv('des-ede', key, '');
  return encodeURIComponent(Buffer.concat([c.update(texto, 'utf8'), c.final()]).toString('base64'));
}

const TIPOS = { noContesta: 50, buzon: 51, sol: 0 };
const INDICE = construirIndiceTelefonos([
  { DES_TEL_VC: '900000001', ID_TEL_BI: 129958, ID_CLIE_BI: 47759, ID_CONF_BI: 60, FEC_DES_DT: '2026-12-02' },
]);
const OPTS = { keyCrypt: KEY, tipos: TIPOS, indice: INDICE };

// Llamada del marcador que no llegó al asesor: sin campaña ni códigos, solo el número.
function item(over = {}) {
  return {
    CAMPANA: null, CODCLIENTE: null, CODTELEFONO: null,
    FECHA: '02/12/2026', HORA: '08:09:19', RESULTADO: '1055', SOLUCION: 'NO CONTESTA',
    TELEFONO: '900000001', OBSERVACION: null, AUDIO: '', UNIQUEID: '16-1796217080.3124', ...over,
  };
}

test('parsearLlamada: no contestada se identifica por número y va como NO CONTESTA', () => {
  const { reg } = parsearLlamada(item(), OPTS);
  assert.strictEqual(reg.idConfBi, 60);
  assert.strictEqual(reg.idClieBi, 47759);
  assert.strictEqual(reg.idTelBi, 129958);
  assert.strictEqual(reg.tipResSi, 50);
  assert.strictEqual(reg.idTipResModSi, 50);
  assert.strictEqual(reg.tipSolSi, 0);
  assert.strictEqual(reg.fecGesVc, '02/12/2026');
  assert.strictEqual(reg.horGesVc, '08:09:19');
  assert.strictEqual(reg.nroTelVc, '900000001');
  assert.strictEqual(reg.desObsVc, 'NO CONTESTA');
  assert.strictEqual(reg.tipGesSi, 1);
});

test('parsearLlamada: homologación como Wolkvox (ocupado/fallido/en cola → 50, máquina → 51)', () => {
  for (const s of ['OCUPADO', 'FALLIDO', 'EN COLA', 'no contesta']) {
    assert.strictEqual(parsearLlamada(item({ SOLUCION: s }), OPTS).reg.tipResSi, 50, s);
  }
  assert.strictEqual(parsearLlamada(item({ SOLUCION: 'MAQUINA CONTESTADORA' }), OPTS).reg.tipResSi, 51);
});

test('parsearLlamada: las contestadas no se suben (ya están tipificadas en el CRM)', () => {
  for (const s of ['CONTESTADO MARCADOR', 'CONTESTADO', null, '']) {
    assert.deepStrictEqual(parsearLlamada(item({ SOLUCION: s }), OPTS), { motivo: 'contestada' });
  }
});

test('parsearLlamada: si trae códigos cifrados del CRM se usan esos', () => {
  const { reg } = parsearLlamada(item({
    SOLUCION: 'EN COLA', CAMPANA: '61', CODCLIENTE: cifrar('123'), CODTELEFONO: cifrar('456'),
  }), OPTS);
  assert.deepStrictEqual([reg.idConfBi, reg.idClieBi, reg.idTelBi], [61, 123, 456]);
});

test('parsearLlamada: número desconocido, ambiguo o fuera de horario no se registra', () => {
  assert.deepStrictEqual(parsearLlamada(item({ TELEFONO: '999999999' }), OPTS), { motivo: 'sin_match' });
  assert.deepStrictEqual(parsearLlamada(item({ HORA: '06:59:59' }), OPTS), { motivo: 'fuera_horario' });
  assert.deepStrictEqual(parsearLlamada(item({ HORA: '21:00:00' }), OPTS), { motivo: 'fuera_horario' });
  const ambiguo = construirIndiceTelefonos([
    { DES_TEL_VC: '900000001', ID_TEL_BI: 1, ID_CLIE_BI: 10, ID_CONF_BI: 60, FEC_DES_DT: '2026-12-02' },
    { DES_TEL_VC: '900000001', ID_TEL_BI: 2, ID_CLIE_BI: 20, ID_CONF_BI: 60, FEC_DES_DT: '2026-12-02' },
  ]);
  assert.deepStrictEqual(parsearLlamada(item(), { ...OPTS, indice: ambiguo }), { motivo: 'ambiguo' });
});

test('construirIndiceTelefonos: mismo teléfono en varias campañas → la más reciente', () => {
  const idx = construirIndiceTelefonos([
    { DES_TEL_VC: '51900000001', ID_TEL_BI: 1, ID_CLIE_BI: 10, ID_CONF_BI: 61, FEC_DES_DT: '2026-12-02' },
    { DES_TEL_VC: '900000001',   ID_TEL_BI: 1, ID_CLIE_BI: 10, ID_CONF_BI: 57, FEC_DES_DT: '2026-12-01' },
    { DES_TEL_VC: '900000001',   ID_TEL_BI: 1, ID_CLIE_BI: 10, ID_CONF_BI: 60, FEC_DES_DT: '2026-12-02' },
  ]);
  assert.strictEqual(idx.get('900000001').idConfBi, 61);
});

test('normalizarTelefono: solo dígitos, últimos 9', () => {
  assert.strictEqual(normalizarTelefono('51 900-000-001'), '900000001');
  assert.strictEqual(normalizarTelefono('014123456'), '014123456');
  assert.strictEqual(normalizarTelefono(null), '');
});

test('homologar: desconocido → null', () => {
  assert.strictEqual(homologar('LO QUE SEA', TIPOS), null);
});

test('construirObservacion: resultado + nota, o solo resultado', () => {
  assert.strictEqual(construirObservacion({ SOLUCION: 'NO CONTESTA', OBSERVACION: null }), 'NO CONTESTA');
  assert.strictEqual(construirObservacion({ SOLUCION: 'OCUPADO', OBSERVACION: '  ' }), 'OCUPADO');
  assert.strictEqual(construirObservacion({ SOLUCION: null, OBSERVACION: 'nota' }), 'nota');
  assert.strictEqual(construirObservacion({ SOLUCION: null, OBSERVACION: null }), '');
});

test('construirObservacion: se recorta a 600 caracteres (DES_OBS_VC)', () => {
  const o = construirObservacion({ SOLUCION: 'NO CONTESTA', OBSERVACION: 'x'.repeat(1000) });
  assert.strictEqual(o.length, 600);
});

test('construirUrl: base + fecha + campaña, tolera barra final', () => {
  const base = 'https://v3.alo.gestioncrm.app:8072/api/cliente_api_incobro/reporte_kubos';
  assert.strictEqual(construirUrl(base, '2026-11-25', '11'), `${base}/2026-11-25/11`);
  assert.strictEqual(construirUrl(base + '/', '2026-11-25', '11'), `${base}/2026-11-25/11`);
});

test('getCampanas: lista separada por comas, sin vacíos', () => {
  assert.deepStrictEqual(getCampanas('11'), ['11']);
  assert.deepStrictEqual(getCampanas(' 11, 12 ,,'), ['11', '12']);
  assert.deepStrictEqual(getCampanas(''), []);
  assert.deepStrictEqual(getCampanas(undefined), []);
});

test('getCampanas: 0 = todas las campañas del marcador; mezclado con otras se usa solo 0', () => {
  assert.deepStrictEqual(getCampanas('0'), ['0']);
  assert.deepStrictEqual(getCampanas('11, 0'), ['0']);   // si no, la 11 se descargaría dos veces
  assert.deepStrictEqual(getCampanas('00'), ['0']);
  assert.deepStrictEqual(getCampanas('11,11'), ['11']);
});

test('fechaDesdeEnv: acepta YYYYMMDD o yyyy-MM-dd; vacío = null', () => {
  assert.strictEqual(fechaDesdeEnv('20261125'), '2026-11-25');
  assert.strictEqual(fechaDesdeEnv('2026-11-25'), '2026-11-25');
  assert.strictEqual(fechaDesdeEnv(''), null);
  assert.throws(() => fechaDesdeEnv('25/11/2026'));
});

test('fechaDDMMYYYY', () => {
  assert.strictEqual(fechaDDMMYYYY('2026-11-25'), '25/11/2026');
});

test('describirErrorFetch: agrega la causa al "fetch failed"', () => {
  const { describirErrorFetch } = require('../src/clientes/incobro/ingesta/incobro');
  const e = new TypeError('fetch failed');
  e.cause = Object.assign(new Error('unable to verify'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
  assert.strictEqual(describirErrorFetch(e), 'fetch failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE)');
  assert.strictEqual(describirErrorFetch(new Error('HTTP 500')), 'HTTP 500');
  assert.match(describirErrorFetch(Object.assign(new Error('x'), { name: 'TimeoutError' })), /^timeout/);
});

test('certs/letsencrypt-ye.pem: intermedios YE1 y YE2 y Root YE firmada por ISRG Root X2', () => {
  // El servidor de la API no envía el intermedio y rota entre YE1 y YE2 al renovar (dic-2026 pasó a YE1).
  const fs = require('fs');
  const path = require('path');
  const { X509Certificate } = crypto;
  const pem = fs.readFileSync(path.join(__dirname, '../src/clientes/incobro/ingesta/certs/letsencrypt-ye.pem'), 'utf8');
  const certs = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g).map(p => new X509Certificate(p));
  const por = cn => certs.find(c => new RegExp(`CN=${cn}(\n|$)`).test(c.subject));
  const root = por('Root YE');
  assert.ok(root, 'falta Root YE');
  assert.match(root.issuer, /CN=ISRG Root X2/);
  for (const cn of ['YE1', 'YE2']) {
    const ye = por(cn);
    assert.ok(ye, `falta el intermedio ${cn}`);
    assert.ok(ye.verify(root.publicKey), `${cn} firmado por Root YE`);
  }
});
