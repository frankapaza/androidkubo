// Carga y completa BD_MCOB.REPORTE.TBL_GESTIONES_MENSUAL (solo guarda el mes en curso; el mes
// anterior se borra a mano el día 2 o 3).
//
// Cada día tiene dos bloques:
//   - CODIGO_TIPO=1 (gestiones del CRM, CALL.TBL_GESTION_CALL): la vista REPORTE.VW_GESTIONES_MES las
//     muestra EN VIVO solo para hoy; al día siguiente hay que guardarlas en la tabla. La consulta se
//     toma de la propia vista (bloque antes del UNION ALL) cambiando "hoy" por el día a cargar.
//   - CODIGO_TIPO=2 (CALL.TBL_GESTION_VARIOS: Wolkvox, IPBusiness, cargas manuales).
//
// Reglas:
//   - Nunca borra. Tipo 2 solo AGREGA lo que falta (anti-join por CODIGO_TIPO=2 + CODIGO), así
//     también entran las cargas tardías (ej. Santander Temprana 27/11/2026, cargado el 29/11).
//   - Crear un día que no existe (tipo 1 + tipo 2) lo hace solo el job diario (crearDia), nunca
//     para hoy. Wolkvox/IPBusiness solo completan días que ya existen.
//   - La consulta tipo 2 replica el bloque TIPO=2 de ETL.SP_PROCESAR_GESTIONES (copiado del script original).
const sql = require('mssql');

// Columnas de REPORTE.TBL_GESTIONES_MENSUAL en orden.
const COLUMNAS = [
  'CODIGO_TIPO', 'DES_TIP_VC', 'DES_TIP_DET_VC', 'CODIGO', 'ID_CONFIGURACION',
  'NOMBRE_CONFIGURACION', 'DOCUMENTO', 'NOMBRE_COMPLETO', 'NUMERO_CUENTA',
  'DES_PROD_VC', 'DES_GRUP_VC', 'DES_SEGM_VC', 'DES_ESTR_VC', 'PROVEEDOR',
  'CARTERA', 'SUBCARTERA', 'FECHA_GESTION', 'HORA_GESTION', 'TELEFONO', 'EMAIL',
  'TIPO_GESTION', 'TIPO_CONTACTO', 'TIPO_RESULTADO', 'TIPO_SOLUCION',
  'FECHA_CITA', 'HORA_CITA', 'FECHA_RELLAMADA', 'HORA_RELLAMADA',
  'HORARIO_UBICACION', 'MONTO_CANCELACION', 'FECHA_CANCELACION',
  'NUMERO_AGENCIA', 'FECHA_COMPROMISO', 'IMPORTE_COMPROMISO',
  'FECHA_OPORTUNIDAD', 'IMPORTE_OPORTUNIDAD', 'VALOR_CUOTA_INICIAL',
  'FECHA_CUOTA_INICIAL', 'VALOR_CUOTA_MENSUAL', 'NUMERO_CUOTAS',
  'OBSERVACION', 'MONTO_CAPITAL', 'MONTO_DEUDA_TOTAL', 'ASESOR_ASIGNADO',
  'ASESOR_GESTIONA', 'SUPERVISOR_ASIGNADO', 'STATUS', 'CONDICION',
  'ESTADO_CLIENTE', 'PESO_RESULTADO',
];

// Gestiones VARIOS activas de [@ini, @fin) que NO están en el reporte.
const SELECT_FALTANTES = `
SELECT 2 AS CODIGO_TIPO, 'CARGAS' AS DES_TIP_VC, 'PREDICTIVO' AS DES_TIP_DET_VC,
  GES.ID_GEST_CALL_BI AS CODIGO, GES.ID_CONF_BI AS ID_CONFIGURACION,
  CONF.DES_CON_VC AS NOMBRE_CONFIGURACION, CLI.NRO_DOC_VC AS DOCUMENTO,
  CLI.NOM_COMP_VC AS NOMBRE_COMPLETO, CUE.NRO_CTA_VC AS NUMERO_CUENTA,
  CDA.DES_PROD_VC, CDA.DES_GRUP_VC, CDA.DES_SEGM_VC, CDA.DES_ESTR_VC,
  PRO.NOM_PROV_VC AS PROVEEDOR, CAR.NOM_CART_VC AS CARTERA, SCA.NOM_SUB_CART_VC AS SUBCARTERA,
  CONVERT(DATE, GES.FEC_GEST_DT) AS FECHA_GESTION, CONVERT(TIME, GES.FEC_GEST_DT) AS HORA_GESTION,
  ISNULL(TEL.DES_TEL_VC, GES.DES_TEL_VC) AS TELEFONO, NULL AS EMAIL,
  TGE.DES_TIP_GES_VC AS TIPO_GESTION,
  CASE CASE WHEN TSO.ID_TIP_RES_SI > 0 THEN TSO.CAL_TIP_RES_SI ELSE TRE.CAL_TIP_RES_SI END
    WHEN 1 THEN 'CONTACTO DIRECTO' WHEN 2 THEN 'CONTACTO INDIRECTO' WHEN 3 THEN 'NO CONTACTO' END AS TIPO_CONTACTO,
  TRE.DES_TIP_RES_VC AS TIPO_RESULTADO, TSO.DES_TIP_RES_VC AS TIPO_SOLUCION,
  NULL AS FECHA_CITA, NULL AS HORA_CITA, NULL AS FECHA_RELLAMADA, NULL AS HORA_RELLAMADA,
  NULL AS HORARIO_UBICACION, 0 AS MONTO_CANCELACION, NULL AS FECHA_CANCELACION,
  NULL AS NUMERO_AGENCIA, CONVERT(DATE, GES.FEC_COMPR_DT) AS FECHA_COMPROMISO,
  ISNULL(GES.IMP_COMPR_DO, 0) AS IMPORTE_COMPROMISO,
  NULL AS FECHA_OPORTUNIDAD, 0 AS IMPORTE_OPORTUNIDAD, 0 AS VALOR_CUOTA_INICIAL,
  NULL AS FECHA_CUOTA_INICIAL, 0 AS VALOR_CUOTA_MENSUAL, 0 AS NUMERO_CUOTAS,
  GES.TEX_OBS_VC AS OBSERVACION,
  ISNULL(GCC.MON_CAPI_DO, 0) AS MONTO_CAPITAL, ISNULL(GCC.MON_DEUD_TOT_DO, 0) AS MONTO_DEUDA_TOTAL,
  NULL AS ASESOR_ASIGNADO, NULL AS ASESOR_GESTIONA,
  COALESCE(SREP.SUPERVISOR, USUP.LOG_USU_VC) AS SUPERVISOR_ASIGNADO,
  STA.DES_STA_CLI_VC AS STATUS, CON.DESC_COND_VC AS CONDICION,
  CASE WHEN CLI.FLG_RET_PRO_BO = 0 THEN 'ACTIVO' ELSE 'RETIRADO' END AS ESTADO_CLIENTE,
  CASE WHEN TSO.ID_TIP_RES_SI > 0 THEN TSO.PES_TIP_RES_SI ELSE TRE.PES_TIP_RES_SI END AS PESO_RESULTADO
FROM CALL.TBL_GESTION_VARIOS GES WITH (NOLOCK)
LEFT JOIN CALL.TBL_GESTION_VARIOS_CUENTAS GCC WITH (NOLOCK) ON GCC.ID_GEST_CALL_BI = GES.ID_GEST_CALL_BI
LEFT JOIN CARGA.TBL_TELEFONO TEL WITH (NOLOCK) ON TEL.ID_TEL_BI = GES.ID_TEL_BI
INNER JOIN CARGA.TBL_CLIENTE CLI WITH (NOLOCK) ON CLI.ID_CLIE_BI = GES.ID_CLIE_BI
LEFT JOIN CARGA.TBL_CLIENTE_DATOS_ADICIONALES CLDA WITH (NOLOCK) ON CLDA.NRO_DOC_VC = CLI.NRO_DOC_VC
LEFT JOIN CARGA.TRF_TIPO_CONDICION CON WITH (NOLOCK) ON CON.ID_TIP_CON_SI = CLDA.ID_TIP_CON_SI
LEFT JOIN CARGA.TRF_STATUS_CLIENTE STA WITH (NOLOCK) ON STA.ID_STA_CLI_SI = CLI.ID_STA_CLI_SI
LEFT JOIN CARGA.TBL_CUENTA CUE WITH (NOLOCK) ON CUE.ID_CTA_BI = GCC.ID_CTA_BI
LEFT JOIN CARGA.TBL_CUENTA_DATOS_ADICIONALES CDA WITH (NOLOCK) ON CDA.ID_CTA_BI = CUE.ID_CTA_BI
INNER JOIN CALL.TBL_TIPO_GESTION TGE WITH (NOLOCK) ON TGE.ID_TIP_GES_SI = GES.ID_TIP_GES_SI
INNER JOIN CALL.TBL_TIPO_RESULTADO TRE WITH (NOLOCK) ON TRE.ID_TIP_RES_SI = GES.ID_TIP_RES_SI
LEFT JOIN CALL.TBL_TIPO_RESULTADO TSO WITH (NOLOCK) ON TSO.ID_TIP_RES_SI = GES.ID_TIP_SOL_SI
LEFT JOIN CARGA.TBL_SUB_CARTERA SCA WITH (NOLOCK) ON SCA.ID_SUB_CART_SI = GCC.ID_SUB_CART_SI
LEFT JOIN CARGA.TBL_CARTERA CAR WITH (NOLOCK) ON CAR.ID_CART_SI = SCA.ID_CART_SI
LEFT JOIN CARGA.TBL_PROVEEDOR PRO WITH (NOLOCK) ON PRO.ID_PROV_SI = CAR.ID_PROV_SI
-- Supervisor: la asignación cambia cada mes (el día 1 se reemplaza la del mes anterior), así que al
-- completar un día pasado se toma primero el supervisor que el reporte ya muestra ese día para la
-- misma proveedora/cartera/subcartera, y si no hay, la asignación del mes de la gestión.
LEFT JOIN ADMINISTRACION.TBL_ASIG_CART_SUPERV ASI WITH (NOLOCK) ON ASI.ID_SUB_CART_BI = GCC.ID_SUB_CART_SI
  AND ASI.FLG_EST_BO = 1 AND ASI.FLG_ACT_BO = 1
  AND ASI.NU_ANIO_AC_SI = YEAR(GES.FEC_GEST_DT) AND ASI.NU_MES_AC_SI = MONTH(GES.FEC_GEST_DT)
LEFT JOIN BD_MSEG.DBO.TBL_USUARIO USUP WITH (NOLOCK) ON USUP.ID_USU_IN = ASI.ID_SUPER_SI
LEFT JOIN (
  SELECT PROVEEDOR, CARTERA, SUBCARTERA, MAX(SUPERVISOR_ASIGNADO) AS SUPERVISOR
  FROM REPORTE.TBL_GESTIONES_MENSUAL WITH (NOLOCK)
  WHERE FECHA_GESTION = @ini AND SUPERVISOR_ASIGNADO IS NOT NULL
  GROUP BY PROVEEDOR, CARTERA, SUBCARTERA
) SREP ON SREP.PROVEEDOR = PRO.NOM_PROV_VC AND SREP.CARTERA = CAR.NOM_CART_VC AND SREP.SUBCARTERA = SCA.NOM_SUB_CART_VC
LEFT JOIN CONFIGURACION.TBL_CONFIGURACION CONF WITH (NOLOCK) ON CONF.ID_CONF_BI = GES.ID_CONF_BI
WHERE GES.FLG_EST_BO = 1
  AND GES.FEC_GEST_DT >= @ini AND GES.FEC_GEST_DT < @fin
  AND NOT EXISTS (
    SELECT 1 FROM REPORTE.TBL_GESTIONES_MENSUAL R WITH (NOLOCK)
    WHERE R.FECHA_GESTION = @ini AND R.CODIGO_TIPO = 2 AND R.CODIGO = GES.ID_GEST_CALL_BI
  )`;

// yyyy-MM-dd → yyyy-MM-dd del día siguiente
function diaSiguiente(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// Acepta yyyyMMdd, yyyy-MM-dd o dd/MM/yyyy → yyyy-MM-dd
function aISO(fecha) {
  const s = String(fecha || '').trim();
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  throw new Error(`Fecha inválida: ${fecha}`);
}

// Decide qué hacer según el estado del reporte para ese día.
function decidirAccion({ filasReporteDia, faltantes, crearDia = false }) {
  if (filasReporteDia === 0) return crearDia ? 'crear' : 'esperar_job'; // el día lo crea el job diario
  if (faltantes === 0)       return 'al_dia';
  return 'completar';
}

// yyyy-MM-dd de hoy en Lima
function hoyLima() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
}

const FILTRO_HOY = /CONVERT\s*\(\s*DATE\s*,\s*TX\.FEC_GEST_DT\s*\)\s*=\s*CONVERT\s*\(\s*DATE\s*,\s*GETDATE\s*\(\s*\)\s*\)/gi;

// De la definición de REPORTE.VW_GESTIONES_MES saca la consulta tipo 1 (gestiones del CRM) para el
// rango [@ini, @fin) y las columnas en el orden de la vista. Falla si la vista cambió de forma.
function extraerConsultaTipo1(definicion) {
  const txt = String(definicion || '');
  const ini = txt.search(/SELECT\s+GES\.TIPO\s+AS\s+CODIGO_TIPO/i);
  const union = txt.search(/\bUNION\s+ALL\b/i);
  if (ini < 0 || union < ini) throw new Error('VW_GESTIONES_MES: no se encontró el bloque tipo 1');
  let consulta = txt.slice(ini, union);
  const hits = consulta.match(FILTRO_HOY) || [];
  if (hits.length !== 1) throw new Error(`VW_GESTIONES_MES: se esperaba 1 filtro de fecha de hoy, hay ${hits.length}`);
  consulta = consulta.replace(FILTRO_HOY, 'TX.FEC_GEST_DT >= @ini AND TX.FEC_GEST_DT < @fin');
  if (/GETDATE\s*\(/i.test(consulta)) throw new Error('VW_GESTIONES_MES: el bloque tipo 1 usa GETDATE() en otro lugar');

  const resto = txt.slice(union).replace(/^UNION\s+ALL/i, '');
  const m = resto.match(/^\s*SELECT\s+([\s\S]+?)\s+FROM\s+REPORTE\.TBL_GESTIONES_MENSUAL\b/i);
  if (!m) throw new Error('VW_GESTIONES_MES: no se encontró la lista de columnas de la tabla');
  const columnas = m[1].split(',').map(c => c.trim().replace(/^\[|\]$/g, ''));
  const desconocidas = columnas.filter(c => !COLUMNAS.includes(c));
  if (desconocidas.length || columnas.length < 40) {
    throw new Error(`VW_GESTIONES_MES: columnas inesperadas (${desconocidas.join(', ') || columnas.length})`);
  }
  return { consulta, columnas };
}

// Guarda las gestiones del CRM (tipo 1) de un día pasado. Devuelve las filas insertadas
// (en dry, las que se insertarían).
async function cargarTipo1(pool, iso, { dryRun, timeoutMs }) {
  const def = await pool.request().query(
    "SELECT OBJECT_DEFINITION(OBJECT_ID('REPORTE.VW_GESTIONES_MES')) AS d");
  const { consulta, columnas } = extraerConsultaTipo1(def.recordset[0].d);
  if (dryRun) {
    const c = await nuevoRequest(pool, iso, timeoutMs).query(`SELECT COUNT_BIG(*) AS n FROM (${consulta}) X`);
    return Number(c.recordset[0].n);
  }
  const cols = columnas.join(', ');
  const ins = await nuevoRequest(pool, iso, timeoutMs).query(`
    INSERT INTO REPORTE.TBL_GESTIONES_MENSUAL (${cols})
    SELECT ${cols} FROM (${consulta}) X`);
  return ins.rowsAffected[0] || 0;
}

function nuevoRequest(pool, iso, timeoutMs) {
  const req = pool.request();
  req.timeout = timeoutMs;
  req.input('ini', sql.Date, iso);
  req.input('fin', sql.Date, diaSiguiente(iso));
  return req;
}

/**
 * Completa el reporte mensual para una fecha. Con crearDia=true, si el día no existe lo crea
 * (tipo 1 desde la vista + tipo 2).
 * @returns {{fecha, accion, filasReporteDia, tipo1, faltantes, insertadas, porCampana}}
 *   tipo1 = filas tipo 1 guardadas (solo al crear); insertadas = filas tipo 2 agregadas.
 */
async function completarReporteMensual(pool, fecha, { dryRun = false, timeoutMs = 600000, crearDia = false } = {}) {
  const iso = aISO(fecha);

  const base = await nuevoRequest(pool, iso, timeoutMs).query(`
    SELECT COUNT_BIG(*) AS n FROM REPORTE.TBL_GESTIONES_MENSUAL WITH (NOLOCK) WHERE FECHA_GESTION = @ini`);
  const filasReporteDia = Number(base.recordset[0].n);
  const inicial = decidirAccion({ filasReporteDia, faltantes: null, crearDia });
  if (inicial === 'esperar_job') {
    // El día aún no existe: lo crea completo el job diario. No hace falta contar.
    return { fecha: iso, accion: 'esperar_job', filasReporteDia, tipo1: 0, faltantes: null, insertadas: 0, porCampana: [] };
  }
  let tipo1 = 0;
  if (inicial === 'crear') {
    if (iso >= hoyLima()) throw new Error(`No se crea el día ${iso}: el de hoy lo muestra la vista en vivo`);
    // Primero tipo 1: el supervisor de tipo 2 se toma de lo que el reporte ya muestra ese día.
    tipo1 = await cargarTipo1(pool, iso, { dryRun, timeoutMs });
  }

  const conteo = await nuevoRequest(pool, iso, timeoutMs).query(`
    SELECT F.ID_CONFIGURACION AS camp, MAX(F.PROVEEDOR) AS proveedor, MAX(F.CARTERA) AS cartera,
           COUNT_BIG(DISTINCT F.CODIGO) AS n
    FROM (${SELECT_FALTANTES}) F
    GROUP BY F.ID_CONFIGURACION ORDER BY n DESC`);
  const porCampana = conteo.recordset.map(r => ({
    camp: Number(r.camp), proveedor: r.proveedor, cartera: r.cartera, n: Number(r.n),
  }));
  const faltantes = porCampana.reduce((a, r) => a + r.n, 0);

  const accion = inicial === 'crear' ? 'crear' : decidirAccion({ filasReporteDia, faltantes });
  const resultado = { fecha: iso, accion, filasReporteDia, tipo1, faltantes, insertadas: 0, porCampana };
  if (faltantes === 0 || dryRun) return resultado;

  const cols = COLUMNAS.join(', ');
  const ins = await nuevoRequest(pool, iso, timeoutMs).query(`
    INSERT INTO REPORTE.TBL_GESTIONES_MENSUAL (${cols})
    SELECT ${cols} FROM (${SELECT_FALTANTES}) F`);
  resultado.insertadas = ins.rowsAffected[0] || 0;
  return resultado;
}

// Uso desde Wolkvox/IPBusiness: nunca hace fallar la ingesta.
async function completarTrasIngesta(pool, fecha, etiqueta) {
  if (process.env.REPORTE_MENSUAL_COMPLETAR === 'false') return { accion: 'deshabilitado' };
  try {
    const r = await completarReporteMensual(pool, fecha);
    console.log(`[${etiqueta}] reporte mensual ${r.fecha}: ${r.accion}` +
      (r.accion === 'completar' ? ` — ${r.insertadas} filas agregadas (${r.faltantes} gestiones)` : ''));
    return { fecha: r.fecha, accion: r.accion, faltantes: r.faltantes, insertadas: r.insertadas };
  } catch (e) {
    console.error(`[${etiqueta}] completar reporte mensual falló: ${e.message}`);
    return { accion: 'error', error: e.message };
  }
}

module.exports = {
  completarReporteMensual, completarTrasIngesta, decidirAccion, extraerConsultaTipo1, aISO, diaSiguiente, COLUMNAS,
};
