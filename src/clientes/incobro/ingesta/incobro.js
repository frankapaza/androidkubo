// Ingesta de llamadas del marcador de Incobro (API gestioncrm "reporte_kubos") a su SQL Server.
// Mismo criterio que Wolkvox en ContactoEficaz: solo se registran las llamadas que el marcador
// NO pasó al asesor (no contesta, ocupado, fallido, en cola, máquina). Las contestadas ya las
// tipificó el asesor en el CRM (CALL.TBL_GESTION_CALL): subirlas las duplicaría.
//
// Esas llamadas llegan sin campaña/cliente/teléfono, solo con el número: se identifican cruzando
// el número con las listas enviadas al marcador (CONFIGURACION.TBL_SESSION_TELEFONO) de las
// campañas del día y del día anterior. Si traen los códigos cifrados, se usan esos.
//
// Flujo: descarga → identifica → CARGA.TMP_GESTION → SP_EJECUTAR_CARGA_GESTIONES_ASTERISK → dedup.
// El resultado del marcador (SOLUCION) se conserva en la observación.
require('dotenv').config();
const fs   = require('fs');
const path = require('path');
const sql  = require('mssql');
const { decryptTripleDES }       = require('../../../shared/ingesta/crypto');
const { createPool, limpiarTmpGestiones,
        bulkRegistrarTmpGestiones,
        registrarGestiones,
        dedupGestionesVarios }   = require('../../../shared/ingesta/mcob');
const { notificarEjecucion }     = require('../../../shared/ingesta/notificar');
const { acquireLock }            = require('../../../shared/ingesta/lock');

const DISPLAY_NAME     = 'Incobro — Ingesta Llamadas';
const DOWNLOADS_DIR    = path.resolve(process.env.DOWNLOAD_DIR || './descargas');
const FETCH_TIMEOUT_MS = parseInt(process.env.INCOBRO_FETCH_TIMEOUT_MS || '300000', 10); // 5 min: ~8 MB por día
const MAX_REINTENTOS   = parseInt(process.env.INCOBRO_MAX_REINTENTOS || '2', 10);
const BACKOFF_MS       = parseInt(process.env.INCOBRO_BACKOFF_MS || '5000', 10);
const LOCK_TTL_MS      = parseInt(process.env.WOLKVOX_LOCK_TTL_MS || '1200000', 10);
const LOCK_WAIT_MS     = parseInt(process.env.WOLKVOX_LOCK_WAIT_MS || '900000', 10);
const LOCK_POLL_MS     = parseInt(process.env.WOLKVOX_LOCK_POLL_MS || '5000', 10);

const LAST_FILE = path.join(DOWNLOADS_DIR, 'last_run_incobro.json');
const HIST_FILE = path.join(DOWNLOADS_DIR, 'history_incobro.json');

const OBS_MAX = 600; // DES_OBS_VC VarChar(600)

const sleep = ms => new Promise(r => setTimeout(r, ms));

// El servidor de gestioncrm no envía el certificado intermedio (Let's Encrypt YE2), y su raíz (ISRG
// Root YE) aún no viene en Node. Windows lo completa solo; Linux no (UNABLE_TO_VERIFY_LEAF_SIGNATURE).
// Cada descarga se hace con https y ca = raíces de Node + el intermedio YE2 y Root YE firmada por
// ISRG Root X2 (certs/). No depende de la versión de Node ni de variables de entorno.
const CERTS_API = path.join(__dirname, 'certs', 'letsencrypt-ye.pem');

let caApi = null;
function certificadosApi() {
  if (caApi) return caApi;
  const tls = require('tls');
  let extra = [];
  try {
    extra = fs.readFileSync(CERTS_API, 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
  } catch (e) { console.warn(`[incobro] no se pudo leer ${CERTS_API}: ${e.message}`); }
  caApi = [...tls.rootCertificates, ...extra];
  return caApi;
}

// GET que devuelve el JSON. Errores: HTTP nnn, timeout (name=TimeoutError) o el de red/TLS con su code.
function getJson(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const u = new URL(url);
  const mod = u.protocol === 'http:' ? require('http') : require('https');
  const opciones = u.protocol === 'http:' ? {} : { ca: certificadosApi() };
  return new Promise((resolve, reject) => {
    const req = mod.get(u, opciones, res => {
      const trozos = [];
      res.on('data', c => trozos.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const cuerpo = Buffer.concat(trozos).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(cuerpo)); } catch (e) { reject(new Error(`respuesta no es JSON: ${e.message}`)); }
      });
    });
    req.setTimeout(timeoutMs, () => {
      const e = new Error('timeout'); e.name = 'TimeoutError'; req.destroy(e);
    });
    req.on('error', reject);
  });
}

// Mensaje de error de descarga con la causa (ej. UNABLE_TO_VERIFY_LEAF_SIGNATURE, ECONNREFUSED).
function describirErrorFetch(err) {
  if (err.name === 'TimeoutError') return `timeout ${FETCH_TIMEOUT_MS / 1000}s`;
  if (err.code && !String(err.message).includes(err.code)) return `${err.message} (${err.code})`;
  const c = err.cause;
  const causa = c && (c.code || c.message);
  return causa && !String(err.message).includes(causa) ? `${err.message} (${causa})` : err.message;
}

// ─── Funciones puras (testeadas en test/incobro.test.js) ──────────────────────

function construirUrl(base, fecha, campana) {
  return `${String(base).trim().replace(/\/+$/, '')}/${fecha}/${encodeURIComponent(campana)}`;
}

// Códigos de campaña del MARCADOR (cod_campania en la API), no del CRM: la campaña del CRM viene
// en cada llamada (CAMPANA). 0 = todas las campañas del marcador de esa fecha; si viene junto a
// otras se usa solo 0, porque si no esas campañas se descargarían (y registrarían) dos veces.
function getCampanas(valor) {
  const lista = [...new Set(String(valor || '').split(',').map(s => s.trim()).filter(Boolean)
    .map(s => (/^0+$/.test(s) ? '0' : s)))];
  return lista.includes('0') ? ['0'] : lista;
}

// YYYYMMDD (panel) o yyyy-MM-dd → yyyy-MM-dd. Vacío → null.
function fechaDesdeEnv(valor) {
  const v = String(valor || '').trim();
  if (!v) return null;
  if (/^\d{8}$/.test(v)) return `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  throw new Error(`INCOBRO_FECHA inválida: "${v}" (usar YYYYMMDD o yyyy-MM-dd)`);
}

function fechaDDMMYYYY(fecha) {
  const [y, m, d] = fecha.split('-');
  return `${d}/${m}/${y}`;
}

// Hoy (Lima) menos N días, en yyyy-MM-dd.
function fechaPorDefecto(diasAtras) {
  const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
  const d = new Date(`${hoy}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - (diasAtras || 0));
  return d.toISOString().slice(0, 10);
}

// "SOLUCION - OBSERVACION": conserva en la observación lo que el marcador realmente obtuvo.
function construirObservacion(item) {
  const partes = [item.SOLUCION, item.OBSERVACION]
    .map(v => (v == null ? '' : String(v).trim()))
    .filter(Boolean);
  return partes.join(' - ').slice(0, OBS_MAX);
}

// Los códigos llegan cifrados y URL-encodeados (ej. "pr8nnU9P3Q4%3d").
function descifrarId(valor, keyCrypt) {
  const v = String(valor || '').trim();
  if (!v) return 0;
  let b64 = v;
  try { b64 = decodeURIComponent(v); } catch {}
  return Number(decryptTripleDES(b64, keyCrypt));
}

// Resultado del marcador (SOLUCION) → resultado del CRM. Solo llamadas que NO llegaron al asesor,
// como la HOMOLOGACION de Wolkvox. Lo que no está aquí (CONTESTADO MARCADOR, CONTESTADO, vacío)
// lo atendió un asesor y ya está en el CRM.
const HOMOLOGACION = {
  'NO CONTESTA':          'noContesta',
  'OCUPADO':              'noContesta',
  'FALLIDO':              'noContesta',   // no salió; NO CONTESTA para no invalidar el teléfono
  'EN COLA':              'noContesta',   // abandonada en cola (ABANDON en Wolkvox)
  'MAQUINA CONTESTADORA': 'buzon',
};

function homologar(solucion, tipos) {
  const clave = HOMOLOGACION[String(solucion || '').trim().toUpperCase()];
  return clave ? tipos[clave] : null;
}

// Clave de cruce: solo dígitos, últimos 9 (celular sin prefijo 51).
function normalizarTelefono(tel) {
  const d = String(tel || '').replace(/\D/g, '');
  return d.length > 9 ? d.slice(-9) : d;
}

// filas: [{ DES_TEL_VC, ID_TEL_BI, ID_CLIE_BI, ID_CONF_BI, FEC_DES_DT }] de TBL_SESSION_TELEFONO.
// Un número en varias campañas → la más reciente (si empatan, el ID mayor).
// Un número con varios teléfonos (clientes que comparten número) → ambiguo, no se registra.
function construirIndiceTelefonos(filas) {
  const indice = new Map();
  for (const f of filas) {
    const num = normalizarTelefono(f.DES_TEL_VC);
    if (!num) continue;
    const cand = {
      idTelBi: Number(f.ID_TEL_BI), idClieBi: Number(f.ID_CLIE_BI), idConfBi: Number(f.ID_CONF_BI),
      desde: new Date(f.FEC_DES_DT).getTime() || 0,
    };
    const prev = indice.get(num);
    if (!prev) { indice.set(num, cand); continue; }
    if (prev.ambiguo) continue;
    if (prev.idTelBi !== cand.idTelBi) { indice.set(num, { ambiguo: true }); continue; }
    if (cand.desde > prev.desde || (cand.desde === prev.desde && cand.idConfBi > prev.idConfBi)) {
      indice.set(num, cand);
    }
  }
  return indice;
}

// Devuelve { reg } para TMP_GESTION o { motivo } si no se registra:
// contestada | fuera_horario | sin_match | ambiguo | sin_datos
function parsearLlamada(item, { keyCrypt, tipos, indice }) {
  const tipResSi = homologar(item.SOLUCION, tipos);
  if (!tipResSi) return { motivo: 'contestada' };

  const hora = parseInt(String(item.HORA || '').slice(0, 2), 10);
  if (!(hora >= 7 && hora < 21)) return { motivo: 'fuera_horario' };
  if (!item.FECHA || !item.HORA) return { motivo: 'sin_datos' };

  // 1) Códigos cifrados del CRM, si vienen. 2) Cruce por número.
  let id = null;
  try {
    const idClieBi = descifrarId(item.CODCLIENTE, keyCrypt);
    const idTelBi  = descifrarId(item.CODTELEFONO, keyCrypt);
    const idConfBi = Number(item.CAMPANA);
    if (idClieBi > 0 && idTelBi > 0 && idConfBi > 0) id = { idClieBi, idTelBi, idConfBi };
  } catch {}
  if (!id) {
    const m = indice && indice.get(normalizarTelefono(item.TELEFONO));
    if (!m) return { motivo: 'sin_match' };
    if (m.ambiguo) return { motivo: 'ambiguo' };
    id = m;
  }

  return {
    reg: {
      idConfBi:      id.idConfBi,
      idClieBi:      id.idClieBi,
      idTelBi:       id.idTelBi,
      fecGesVc:      item.FECHA,
      horGesVc:      item.HORA,
      tipResSi,
      tipSolSi:      tipos.sol,
      nroTelVc:      normalizarTelefono(item.TELEFONO),
      desObsVc:      construirObservacion(item),
      rutAudVc:      String(item.AUDIO || '').slice(0, 100),
      tipGesSi:      1,
      idTipResModSi: tipResSi,
      idTipSolModSi: tipos.sol,
    },
  };
}

// ─── Configuración ────────────────────────────────────────────────────────────

function leerConfig() {
  return {
    apiUrl:    process.env.INCOBRO_API_URL || '',
    campanas:  getCampanas(process.env.INCOBRO_CAMPANAS),
    keyCrypt:  process.env.INCOBRO_KEY_CRYPT || process.env.KEY_CRYPT,
    tipos: {
      noContesta: parseInt(process.env.INCOBRO_TIP_RES_NO_CONTESTA || '50', 10),
      buzon:      parseInt(process.env.INCOBRO_TIP_RES_BUZON || '51', 10),
      sol:        parseInt(process.env.INCOBRO_TIP_SOL_NO_CONTESTA || '0', 10),
    },
    diasCampana: parseInt(process.env.INCOBRO_DIAS_CAMPANA || '7', 10), // las listas se marcan varios días después de su vigencia
    diasAtras: parseInt(process.env.INCOBRO_DIAS_ATRAS || '0', 10),
    db: {
      server:   process.env.INCOBRO_DB_SERVER,
      database: process.env.INCOBRO_DB_DATABASE,
      user:     process.env.INCOBRO_DB_USER,
      pass:     process.env.INCOBRO_DB_PASS,
    },
  };
}

function validarConfig(cfg) {
  const faltan = [];
  if (!cfg.apiUrl) faltan.push('INCOBRO_API_URL');
  if (!cfg.campanas.length) faltan.push('INCOBRO_CAMPANAS');
  if (!cfg.keyCrypt) faltan.push('INCOBRO_KEY_CRYPT');
  for (const k of ['server', 'database', 'user', 'pass']) {
    if (!cfg.db[k]) faltan.push(`INCOBRO_DB_${k === 'pass' ? 'PASS' : k.toUpperCase()}`);
  }
  if (!(cfg.tipos.noContesta > 0)) faltan.push('INCOBRO_TIP_RES_NO_CONTESTA');
  if (!(cfg.tipos.buzon > 0)) faltan.push('INCOBRO_TIP_RES_BUZON');
  if (faltan.length) throw new Error(`Falta configurar: ${faltan.join(', ')}`);
}

// Si Incobro comparte BD con ContactoEficaz, comparte también CARGA.TMP_GESTION:
// en ese caso se usa el mismo candado que Wolkvox/IPBusiness para no pisarse.
function lockPath(cfg) {
  const misma = cfg.db.server && cfg.db.server === process.env.MCOB_DB_SERVER
             && cfg.db.database === process.env.MCOB_DB_DATABASE;
  return path.join(DOWNLOADS_DIR, misma ? 'wolkvox.lock' : 'incobro.lock');
}

// ─── API ──────────────────────────────────────────────────────────────────────

async function listarLlamadas(url) {
  const json = await getJson(url);
  if (json.status === false) throw new Error(`API status=false${json.mensaje ? `: ${json.mensaje}` : ''}`);
  return Array.isArray(json.informacion) ? json.informacion : [];
}

// Descarga una campaña del marcador con reintentos (sin repetir UNIQUEID). Nunca lanza.
async function descargarCampana(cfg, fecha, campana) {
  const url = construirUrl(cfg.apiUrl, fecha, campana);
  let ultimoError = null;
  for (let intento = 1; intento <= MAX_REINTENTOS + 1; intento++) {
    try {
      const todas = await listarLlamadas(url);
      const vistos = new Set();
      const llamadas = [];
      let duplicados = 0;
      for (const item of todas) {
        if (item.UNIQUEID) {
          if (vistos.has(item.UNIQUEID)) { duplicados++; continue; }
          vistos.add(item.UNIQUEID);
        }
        llamadas.push(item);
      }
      console.log(`[incobro] campaña ${campana} → ${todas.length} llamadas`);
      return {
        detalle: { campana, resultado: todas.length ? 'ok' : 'vacio', raw: todas.length,
                   validos: 0, duplicados, intentos: intento, error: null },
        llamadas,
      };
    } catch (err) {
      ultimoError = describirErrorFetch(err);
      console.error(`[incobro] campaña ${campana} intento ${intento} error: ${ultimoError}`);
      if (intento <= MAX_REINTENTOS) await sleep(BACKOFF_MS * intento);
    }
  }
  return {
    detalle: { campana, resultado: 'error', raw: 0, validos: 0, duplicados: 0,
               intentos: MAX_REINTENTOS + 1, error: ultimoError },
    llamadas: [],
  };
}

// ─── BD ───────────────────────────────────────────────────────────────────────

// Teléfonos enviados al marcador por las campañas vigentes entre fecha-diasCampana y fecha
// (una campaña se sigue marcando al día siguiente de creada).
async function cargarIndiceTelefonos(pool, fecha, diasCampana) {
  const req = pool.request();
  req.timeout = 300000;
  req.input('fecha', sql.Date, fecha);
  req.input('dias', sql.Int, diasCampana);
  const r = await req.query(`
    SELECT ST.DES_TEL_VC, ST.ID_TEL_BI, ST.ID_CLIE_BI, ST.ID_CONF_BI, C.FEC_DES_DT
    FROM CONFIGURACION.TBL_SESSION_TELEFONO ST WITH (NOLOCK)
    INNER JOIN CONFIGURACION.TBL_CONFIGURACION C WITH (NOLOCK) ON C.ID_CONF_BI = ST.ID_CONF_BI
    WHERE CONVERT(DATE, C.FEC_DES_DT) <= @fecha
      AND CONVERT(DATE, C.FEC_HAS_DT) >= DATEADD(DAY, -@dias, @fecha)
      AND ST.ID_TEL_BI > 0 AND ST.ID_CLIE_BI > 0`);
  return construirIndiceTelefonos(r.recordset);
}

// El SP de Incobro no usa transacción: si falla el INSERT a CARGA.TBL_CLIENTE_RANKING (FK propia,
// les pasa también en sus cargas) el resto del lote se registra igual y vacía TMP_GESTION.
const ERROR_RANKING = 'FK_TBL_CLIENTE_RANKING';
const TIPO_LOTE_BOT = 12; // CARGA.TBL_LOG_LOTE.ID_TIP_LOT_SI que crea CARGA.SP_EJECUTAR_CARGA_GESTIONES_ASTERISK

async function cargarEnBD(pool, registros, fecha, estado) {
  estado.fase = 'limpiar';
  await limpiarTmpGestiones(pool);
  estado.fase = 'bulk_insert';
  await bulkRegistrarTmpGestiones(pool, registros);

  // El SP descarta los clientes sin fila en CARGA.TBL_CLIENTE_RANKING (INNER JOIN).
  const sr = await pool.request().query(`
    SELECT COUNT(*) AS n FROM CARGA.TMP_GESTION T
    WHERE NOT EXISTS (SELECT 1 FROM CARGA.TBL_CLIENTE_RANKING R WHERE R.ID_CLIE_BI = T.ID_CLIE_BI)`);
  estado.sinRanking = sr.recordset[0].n;

  if (process.env.INCOBRO_SOLO_CARGA === 'true') {
    console.log('[incobro] INCOBRO_SOLO_CARGA=true — SP_EJECUTAR omitido, TMP_GESTION llena para revisión');
    estado.soloCarga = true;
    return null;
  }
  // El SP crea el ranking solo de clientes que YA tienen gestiones, pero descarta las gestiones de
  // los que no lo tienen: un cliente nuevo nunca entraría. Se crea antes la fila de ranking (solo
  // ID_CLIE_BI, el resto por defecto), lo mismo que haría el SP después.
  if (estado.sinRanking > 0) {
    estado.fase = 'crear_ranking';
    const cr = await pool.request().query(`
      INSERT INTO CARGA.TBL_CLIENTE_RANKING (ID_CLIE_BI)
      SELECT DISTINCT T.ID_CLIE_BI FROM CARGA.TMP_GESTION T
      WHERE T.ID_CLIE_BI > 0
        AND EXISTS (SELECT 1 FROM CARGA.TBL_CLIENTE C WHERE C.ID_CLIE_BI = T.ID_CLIE_BI)
        AND NOT EXISTS (SELECT 1 FROM CARGA.TBL_CLIENTE_RANKING R WHERE R.ID_CLIE_BI = T.ID_CLIE_BI)`);
    estado.rankingCreado = cr.rowsAffected[0] || 0;
    console.log(`[incobro] ranking creado para ${estado.rankingCreado} clientes nuevos (${estado.sinRanking} gestiones)`);
  }

  estado.fase = 'ejecutar';
  try {
    await registrarGestiones(pool);
  } catch (err) {
    if (!String(err.message).includes(ERROR_RANKING)) throw err;
    const t = await pool.request().query('SELECT COUNT(*) AS n FROM CARGA.TMP_GESTION');
    if (t.recordset[0].n > 0) throw err;   // el SP no llegó al final
    console.warn(`[incobro] SP terminó con error en ranking de clientes (propio de Incobro): ${err.message}`);
    estado.avisoRanking = 'El SP de Incobro falló al crear el ranking de clientes nuevos; las gestiones sí se registraron';
  }
  estado.bdRegistrado = true;

  estado.fase = 'dedup_sql';
  // Solo lotes del bot (tipo 12): las cargas propias de Incobro no se tocan.
  const inact = await dedupGestionesVarios(pool, fechaDDMMYYYY(fecha), { tipoLote: TIPO_LOTE_BOT });
  console.log(`[incobro] dedup SQL: ${inact} duplicados inactivados (${fechaDDMMYYYY(fecha)})`);
  return inact;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatDuracion(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

function leerJson(file, def) {
  try { if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  return def;
}

function guardarCorrida(estado) {
  const last = leerJson(LAST_FILE, null);
  // Regularizar una fecha pasada no debe tapar en la tarjeta la corrida más reciente.
  if (!last || !last.fechaReporte || !estado.fechaReporte || estado.fechaReporte >= last.fechaReporte) {
    fs.writeFileSync(LAST_FILE, JSON.stringify(estado, null, 2));
  }
  let hist = leerJson(HIST_FILE, []);
  hist.unshift(estado);
  if (hist.length > 90) hist = hist.slice(0, 90);
  fs.writeFileSync(HIST_FILE, JSON.stringify(hist, null, 2));
}

// ─── Corrida ──────────────────────────────────────────────────────────────────

async function ejecutar(cfg) {
  const t0 = Date.now();
  const estado = {
    status:           'ok',
    timestamp:        new Date().toISOString(),
    fechaReporte:     null,
    tamaño:           null,
    totalCampanas:    0,
    totalRegistros:   0,
    registrosValidos: 0,
    campanas:         [],
    bdRegistrado:     false,
    dupInactivados:   null,
    duracionMs:       null,
    duracion:         null,
    fase:             'inicio',
    error:            null,
  };
  let pool = null;

  try {
    const fecha = fechaDesdeEnv(process.env.INCOBRO_FECHA) || fechaPorDefecto(cfg.diasAtras);
    estado.fechaReporte  = fecha;
    estado.totalCampanas = cfg.campanas.length;
    console.log(`[incobro] fecha=${fecha}, campañas=${cfg.campanas.join(',')}`);

    const descargas = [];
    for (const campana of cfg.campanas) {
      estado.fase = `fetch_${campana}`;
      const r = await descargarCampana(cfg, fecha, campana);
      estado.campanas.push(r.detalle);
      descargas.push(r);
    }
    estado.totalRegistros = estado.campanas.reduce((a, c) => a + c.raw, 0);

    const registros = [];
    if (descargas.some(d => d.llamadas.length)) {
      estado.fase = 'conectar_bd';
      pool = createPool(cfg.db);
      await pool.connect();
      estado.fase = 'indice_telefonos';
      const indice = await cargarIndiceTelefonos(pool, fecha, cfg.diasCampana);
      console.log(`[incobro] índice: ${indice.size} números de campañas vigentes`);

      estado.fase = 'identificar';
      const omitidas = {};
      for (const d of descargas) {
        for (const item of d.llamadas) {
          const r = parsearLlamada(item, { keyCrypt: cfg.keyCrypt, tipos: cfg.tipos, indice });
          if (r.reg) { registros.push(r.reg); d.detalle.validos++; }
          else omitidas[r.motivo] = (omitidas[r.motivo] || 0) + 1;
        }
      }
      estado.omitidas = omitidas;
      console.log(`[incobro] omitidas: ${JSON.stringify(omitidas)}`);
    }

    estado.registrosValidos = registros.length;
    estado.tamaño = `${registros.length} registros válidos`;
    console.log(`[incobro] ${registros.length} válidos / ${estado.totalRegistros} total`);

    if (registros.length > 0) {
      estado.dupInactivados = await cargarEnBD(pool, registros, fecha, estado);
    }

    // Llamadas no contestadas que no se pudieron identificar: se avisa si son muchas.
    const noIdent = (estado.omitidas?.sin_match || 0) + (estado.omitidas?.ambiguo || 0);
    const detalle = [];
    if (noIdent) detalle.push(`${noIdent} no contestadas sin identificar (sin_match/ambiguo)`);
    if (estado.rankingCreado) detalle.push(`ranking creado para ${estado.rankingCreado} clientes nuevos (${estado.sinRanking} gestiones)`);
    else if (estado.sinRanking && estado.soloCarga) detalle.push(`${estado.sinRanking} de clientes sin ranking (se crea al registrar)`);
    if (estado.avisoRanking) detalle.push(estado.avisoRanking);
    if (detalle.length) estado.detalle = detalle.join(' · ');

    const errores = estado.campanas.filter(c => c.resultado === 'error');
    estado.fase = 'completado';
    if (errores.length === estado.campanas.length) {
      estado.status = 'error';
      estado.error  = errores.map(c => `Campaña ${c.campana}: ${c.error}`).join(' | ');
    } else if (errores.length) {
      estado.status = 'warning';
      estado.error  = errores.map(c => `Campaña ${c.campana}: ${c.error}`).join(' | ');
    }
    console.log(`[incobro] Procesamiento terminado — status=${estado.status}`);
  } catch (err) {
    estado.status = 'error';
    estado.error  = err.message;
    console.error(`[incobro] ERROR (fase=${estado.fase}): ${err.message}`);
  } finally {
    if (pool) { try { await pool.close(); } catch {} }
    estado.duracionMs = Date.now() - t0;
    estado.duracion   = formatDuracion(estado.duracionMs);
    guardarCorrida(estado);
    try { await notificarEjecucion(estado, DISPLAY_NAME); } catch (e) {
      console.error(`[incobro] notificar error: ${e.message}`);
    }
  }
  return estado;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });

  let salida;
  try {
    const cfg = leerConfig();
    validarConfig(cfg);
    console.log('[incobro] esperando candado...');
    const release = await acquireLock({
      lockPath: lockPath(cfg), ttlMs: LOCK_TTL_MS, pollMs: LOCK_POLL_MS, maxWaitMs: LOCK_WAIT_MS,
      mode: 'normal', label: 'incobro',
    });
    try { salida = await ejecutar(cfg); } finally { try { release(); } catch {} }
  } catch (err) {
    console.error(`[incobro] ERROR: ${err.message}`);
    salida = { status: 'error', timestamp: new Date().toISOString(), error: err.message, fase: 'config' };
    guardarCorrida(salida);
  }
  process.stdout.write(`\n${JSON.stringify(salida)}\n`);
  process.exit(salida.status === 'error' ? 1 : 0);
}

if (require.main === module) {
  main().catch(err => { console.error('Fatal:', err); process.exit(1); });
}

module.exports = {
  main, parsearLlamada, construirObservacion, construirUrl, getCampanas, fechaDesdeEnv, fechaDDMMYYYY,
  homologar, normalizarTelefono, construirIndiceTelefonos, getJson, describirErrorFetch,
};
