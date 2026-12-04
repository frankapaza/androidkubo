require('dotenv').config();
const fs   = require('fs');
const path = require('path');
const { createPool }              = require('../../../shared/ingesta/mcob');
const { notificarEjecucion }      = require('../../../shared/ingesta/notificar');
const { completarReporteMensual, diaSiguiente } = require('../../../shared/ingesta/reporte-mensual');

// Carga diaria de BD_MCOB.REPORTE.TBL_GESTIONES_MENSUAL (único proceso que la llena).
//
// Revisa los últimos N días hasta ayer (nunca hoy: la vista lo muestra en vivo):
//   - Día que no existe → lo crea completo: gestiones del CRM (tipo 1) + Wolkvox/IPBusiness (tipo 2).
//     Solo días del mes de ayer: el mes anterior se borra a mano el día 2 o 3 y no debe volver.
//   - Día que existe → agrega las gestiones de tipo 2 que llegaron tarde.
// Wolkvox e IPBusiness también completan al terminar su carga (solo días que ya existen).
//
// Variables:
//   REPORTE_GESTIONES_DIAS_ATRAS   días hacia atrás a revisar (default 7). Nunca incluye hoy.
//   REPORTE_GESTIONES_FECHA_INICIO / _FIN  override manual (yyyy-MM-dd, fin inclusivo).
//   REPORTE_GESTIONES_DRY=true     solo cuenta, no inserta.

const DOWNLOADS_DIR = path.resolve(process.env.DOWNLOAD_DIR || './descargas');

function hoyLimaISO() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
}

function addDaysISO(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Lista de fechas (yyyy-MM-dd) a validar, de la más antigua a la más reciente.
function getFechas(env = process.env, hoy = hoyLimaISO()) {
  const ovIni = (env.REPORTE_GESTIONES_FECHA_INICIO || '').trim();
  const ovFin = (env.REPORTE_GESTIONES_FECHA_FIN || '').trim();
  let ini, fin;
  if (ovIni) { ini = ovIni; fin = ovFin || ovIni; }
  else {
    const n = Math.max(1, parseInt(env.REPORTE_GESTIONES_DIAS_ATRAS || '7', 10) || 7);
    ini = addDaysISO(hoy, -n);
    fin = addDaysISO(hoy, -1);
  }
  const out = [];
  for (let d = ini; d <= fin; d = diaSiguiente(d)) out.push(d);
  return out;
}

// ¿Se puede crear este día? Solo los del mes de ayer (el mes anterior se borra a mano el día 2 o 3).
function puedeCrearDia(iso, hoy = hoyLimaISO()) {
  return iso < hoy && iso.slice(0, 7) === addDaysISO(hoy, -1).slice(0, 7);
}

// Estado final a partir del resultado por día.
//   ok: días creados (lo normal cada mañana) o todo al día.
//   warning: había gestiones tardías que faltaban en días ya cargados.
//   error: falló algún día.
function resumirDias(dias) {
  const conError    = dias.filter(d => d.accion === 'error');
  const creados     = dias.filter(d => d.accion === 'crear');
  const completados = dias.filter(d => d.accion === 'completar');
  const suma = (arr, k) => arr.reduce((a, d) => a + (d[k] || 0), 0);
  const insertadas = suma(creados, 'tipo1') + suma(creados, 'insertadas') + suma(completados, 'insertadas');
  const faltantes  = suma(completados, 'faltantes');
  const status = conError.length ? 'error' : completados.length ? 'warning' : 'ok';
  const fmt = iso => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
  const n = x => Number(x || 0).toLocaleString('es-PE');
  const partes = [
    ...creados.map(d => `${fmt(d.fecha)}: día cargado (${n(d.tipo1)} CRM + ${n(d.insertadas)} cargas)`),
    ...completados.map(d => `${fmt(d.fecha)}: ${d.faltantes} gestiones faltaban` +
        (d.porCampana && d.porCampana.length
          ? ` (${d.porCampana.slice(0, 5).map(c => `${c.camp} ${c.proveedor || ''} ${c.cartera || ''}: ${c.n}`.replace(/\s+/g, ' ')).join('; ')}${d.porCampana.length > 5 ? '; …' : ''})`
          : '')),
  ];
  const detalle = partes.length ? partes.join(' | ') : 'Reporte al día: no faltaban gestiones';
  return { status, insertadas, faltantes, creados: creados.length, detalle,
           error: conError.length ? conError.map(d => `${d.fecha}: ${d.error}`).join(' | ') : null };
}

function formatDuracion(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

async function main() {
  const t0 = Date.now();
  const dryRun = process.env.REPORTE_GESTIONES_DRY === 'true';
  const estado = {
    status: 'ok', timestamp: new Date().toISOString(), fechaReporte: null, rango: null,
    tamaño: null, registrosValidos: null, faltantes: null, dias: [], detalle: null,
    dryRun, duracionMs: null, duracion: null, fase: 'inicio', error: null,
  };

  const pool = createPool({
    server:   process.env.MCOB_DB_SERVER,
    database: process.env.MCOB_DB_DATABASE,
    user:     process.env.MCOB_DB_USER,
    pass:     process.env.MCOB_DB_PASS,
  });

  try {
    await pool.connect();
    const fechas = getFechas();
    estado.rango = `${fechas[0]} → ${fechas[fechas.length - 1]}`;
    estado.fechaReporte = fechas.length === 1 ? fechas[0] : estado.rango;
    console.log(`[reporte-gestiones] revisando ${fechas.length} días: ${estado.rango}${dryRun ? ' (DRY)' : ''}`);

    for (const f of fechas) {
      estado.fase = `validar_${f}`;
      try {
        const r = await completarReporteMensual(pool, f, {
          dryRun, crearDia: puedeCrearDia(f), timeoutMs: 1800000,
        });
        const sufijo = dryRun ? ' (DRY, sin insertar)' : '';
        console.log(`[reporte-gestiones] ${f}: ${r.accion}` +
          (r.accion === 'crear' ? ` — ${r.tipo1} filas CRM + ${dryRun ? r.faltantes : r.insertadas} cargas${sufijo}` : '') +
          (r.accion === 'completar' ? ` — faltaban ${r.faltantes}, ${dryRun ? 'sin insertar (DRY)' : `${r.insertadas} filas agregadas`}` : ''));
        estado.dias.push(r);
      } catch (e) {
        console.error(`[reporte-gestiones] ${f}: ERROR ${e.message}`);
        estado.dias.push({ fecha: f, accion: 'error', error: e.message });
      }
    }

    const res = resumirDias(estado.dias);
    estado.status           = res.status;
    estado.error            = res.error;
    estado.detalle          = res.detalle;
    estado.faltantes        = res.faltantes;
    estado.registrosValidos = res.insertadas;
    estado.tamaño = res.creados || res.faltantes
      ? `${res.creados ? `${res.creados} día(s) cargado(s)` : ''}${res.creados && res.faltantes ? ', ' : ''}` +
        `${res.faltantes ? `${res.faltantes} gestiones tardías` : ''}` +
        (dryRun ? ' (DRY, sin insertar)' : ` — ${res.insertadas} filas`)
      : 'Reporte al día';
    estado.fase = 'completado';
  } catch (err) {
    estado.status = 'error';
    estado.error  = err.message;
    console.error(`[reporte-gestiones] ERROR (fase=${estado.fase}): ${err.message}`);
  } finally {
    try { await pool.close(); } catch {}
    estado.duracionMs = Date.now() - t0;
    estado.duracion   = formatDuracion(estado.duracionMs);

    fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
    fs.writeFileSync(path.join(DOWNLOADS_DIR, 'last_run_reporte_gestiones.json'), JSON.stringify(estado, null, 2));
    const histFile = path.join(DOWNLOADS_DIR, 'history_reporte_gestiones.json');
    let hist = [];
    try { if (fs.existsSync(histFile)) hist = JSON.parse(fs.readFileSync(histFile, 'utf8')); } catch {}
    hist.unshift(estado);
    if (hist.length > 90) hist = hist.slice(0, 90);
    fs.writeFileSync(histFile, JSON.stringify(hist, null, 2));

    try { await notificarEjecucion(estado, 'Reporte Gestiones — Carga diaria'); } catch (e) {
      console.error(`[reporte-gestiones] notificar error: ${e.message}`);
    }
    process.stdout.write(`\n${JSON.stringify(estado)}\n`);
  }
  process.exit(estado.status === 'error' ? 1 : 0);
}

if (require.main === module) {
  main().catch(err => { console.error('Fatal:', err); process.exit(1); });
}

module.exports = { main, getFechas, resumirDias, puedeCrearDia };
