require('dotenv').config();
const fs   = require('fs');
const path = require('path');
const { createPool }              = require('../../../shared/ingesta/mcob');
const { notificarEjecucion }      = require('../../../shared/ingesta/notificar');
const { completarReporteMensual, diaSiguiente } = require('../../../shared/ingesta/reporte-mensual');

// Validador diario de BD_MCOB.REPORTE.TBL_GESTIONES_MENSUAL.
//
// El job antiguo (fuera de este repo) carga cada día una sola vez; las gestiones que Wolkvox/
// IPBusiness registran después (cargas tardías, regularizaciones) no entran. Wolkvox e IPBusiness
// ya completan al terminar su carga; este job es la red de seguridad: revisa los últimos N días
// hasta ayer, agrega lo que falte y lo reporta.
//
// Variables:
//   REPORTE_GESTIONES_DIAS_ATRAS   días hacia atrás a validar (default 7). Nunca incluye hoy.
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

// Estado final a partir del resultado por día.
function resumirDias(dias) {
  const conError   = dias.filter(d => d.accion === 'error');
  const completados = dias.filter(d => d.accion === 'completar');
  const insertadas = completados.reduce((a, d) => a + (d.insertadas || 0), 0);
  const faltantes  = completados.reduce((a, d) => a + (d.faltantes || 0), 0);
  const status = conError.length ? 'error' : completados.length ? 'warning' : 'ok';
  const fmt = iso => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
  const detalle = completados.length
    ? completados.map(d => `${fmt(d.fecha)}: ${d.faltantes} gestiones faltaban` +
        (d.porCampana && d.porCampana.length
          ? ` (${d.porCampana.slice(0, 5).map(c => `${c.camp} ${c.proveedor || ''} ${c.cartera || ''}: ${c.n}`.replace(/\s+/g, ' ')).join('; ')}${d.porCampana.length > 5 ? '; …' : ''})`
          : '')).join(' | ')
    : 'Reporte al día: no faltaban gestiones';
  return { status, insertadas, faltantes, detalle,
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
    console.log(`[reporte-gestiones] validando ${fechas.length} días: ${estado.rango}${dryRun ? ' (DRY)' : ''}`);

    for (const f of fechas) {
      estado.fase = `validar_${f}`;
      try {
        const r = await completarReporteMensual(pool, f, { dryRun });
        console.log(`[reporte-gestiones] ${f}: ${r.accion}` +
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
    estado.tamaño = res.faltantes
      ? `${res.faltantes} gestiones faltantes${dryRun ? ' (DRY, sin insertar)' : `, ${res.insertadas} filas agregadas`}`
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

    try { await notificarEjecucion(estado, 'Reporte Gestiones — Validación'); } catch (e) {
      console.error(`[reporte-gestiones] notificar error: ${e.message}`);
    }
    process.stdout.write(`\n${JSON.stringify(estado)}\n`);
  }
  process.exit(estado.status === 'error' ? 1 : 0);
}

if (require.main === module) {
  main().catch(err => { console.error('Fatal:', err); process.exit(1); });
}

module.exports = { main, getFechas, resumirDias };
