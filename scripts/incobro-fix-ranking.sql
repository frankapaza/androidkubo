/* =============================================================================
   Incobro (BD_MCOB del servidor de Incobro) — Habilitar el ranking de clientes
   -----------------------------------------------------------------------------
   Problema:
     CARGA.TBL_CLIENTE_RANKING tiene DEFAULT 0 en MEJ_TIP_RES_CALL_SI, MEJ_TIP_SOL_CALL_SI,
     ULT_TIP_RES_CALL_SI y ULT_TIP_SOL_CALL_SI, con FK a CALL.TBL_TIPO_RESULTADO. En ContactoEficaz
     existe el resultado 0 ('' en blanco); en Incobro NO. Por eso:
       - No se pueden crear filas de ranking (error FK_TBL_CLIENTE_RANKING_TBL_TIPO_RESULTADO en
         CARGA.SP_EJECUTAR_CARGA_GESTIONES_ASTERISK, también en las cargas propias de Incobro).
       - La mayoría de clientes no tenía ranking y el SP descartaba sus gestiones
         (INNER JOIN CARGA.TBL_CLIENTE_RANKING).

   Qué hace (idempotente, se puede ejecutar más de una vez):
     1) Crea el resultado 0 en CALL.TBL_TIPO_RESULTADO, copiado del de ContactoEficaz.
     2) Crea la fila de ranking (solo ID_CLIE_BI, el resto por defecto) de los clientes que no la
        tienen: lo mismo que intenta el SP de carga.

   Reversión: ver la nota al final del script.
   ============================================================================= */

USE BD_MCOB;
SET NOCOUNT ON;
SET XACT_ABORT ON;

-- ── Antes ────────────────────────────────────────────────────────────────────
SELECT 'ANTES' AS momento,
       (SELECT COUNT(*) FROM CALL.TBL_TIPO_RESULTADO WHERE ID_TIP_RES_SI = 0)            AS resultado_0,
       (SELECT COUNT(*) FROM CARGA.TBL_CLIENTE)                                           AS clientes,
       (SELECT COUNT(*) FROM CARGA.TBL_CLIENTE_RANKING)                                   AS ranking,
       (SELECT COUNT(*) FROM CARGA.TBL_CLIENTE C
         WHERE NOT EXISTS (SELECT 1 FROM CARGA.TBL_CLIENTE_RANKING R
                           WHERE R.ID_CLIE_BI = C.ID_CLIE_BI))                            AS sin_ranking;

BEGIN TRANSACTION;

-- ── 1) Resultado 0 (copia exacta del de ContactoEficaz) ──────────────────────
IF NOT EXISTS (SELECT 1 FROM CALL.TBL_TIPO_RESULTADO WHERE ID_TIP_RES_SI = 0)
BEGIN
    INSERT INTO CALL.TBL_TIPO_RESULTADO
        (ID_TIP_RES_SI, DES_TIP_RES_VC, ABR_TIP_RES_VC, STA_TIP_RES_SI, PRI_TIP_RES_SI,
         PES_TIP_RES_SI, CAL_TIP_RES_SI, TEL_EST_VAL_SI, DIR_EST_VAL_SI, DIR_TIP_DIR_SI,
         FLG_ES_PAD_BO, ID_ES_PAD_SI, FLG_CMP_BO, FLG_OPO_BO, FLG_CAN_BO, FLG_CIT_BO,
         FLG_CNV_BO, FLG_CON_PAG_BO, FLG_VAL_PAG_BO, FLG_EST_BO,
         USU_CRE_SI, FEC_CRE_DT, IP_CRE_VC)
    VALUES
        (0, '', NULL, NULL, NULL,
         NULL, NULL, NULL, NULL, NULL,
         1, 0, NULL, NULL, NULL, NULL,
         NULL, 0, NULL, 1,
         1, GETDATE(), '[kubot-fix]');
    PRINT 'Resultado 0 creado.';
END
ELSE
    PRINT 'Resultado 0 ya existía.';

-- ── 2) Ranking de los clientes que no lo tienen ──────────────────────────────
INSERT INTO CARGA.TBL_CLIENTE_RANKING (ID_CLIE_BI)
SELECT C.ID_CLIE_BI
FROM CARGA.TBL_CLIENTE C
WHERE NOT EXISTS (SELECT 1 FROM CARGA.TBL_CLIENTE_RANKING R WHERE R.ID_CLIE_BI = C.ID_CLIE_BI);

PRINT CONCAT('Filas de ranking creadas: ', @@ROWCOUNT);

COMMIT TRANSACTION;

-- ── Después ──────────────────────────────────────────────────────────────────
SELECT 'DESPUES' AS momento,
       (SELECT COUNT(*) FROM CALL.TBL_TIPO_RESULTADO WHERE ID_TIP_RES_SI = 0)            AS resultado_0,
       (SELECT COUNT(*) FROM CARGA.TBL_CLIENTE)                                           AS clientes,
       (SELECT COUNT(*) FROM CARGA.TBL_CLIENTE_RANKING)                                   AS ranking,
       (SELECT COUNT(*) FROM CARGA.TBL_CLIENTE C
         WHERE NOT EXISTS (SELECT 1 FROM CARGA.TBL_CLIENTE_RANKING R
                           WHERE R.ID_CLIE_BI = C.ID_CLIE_BI))                            AS sin_ranking;

/* Esperado: resultado_0 = 1, sin_ranking = 0.

   Nota reversión del paso 2: las filas nuevas quedan con todos los campos de ranking en su valor
   por defecto (MEJ_TIP_RES_CALL_SI = 0, etc.). Si se necesitara deshacer antes de que el CRM las
   actualice:
     DELETE FROM CARGA.TBL_CLIENTE_RANKING
     WHERE MEJ_TIP_RES_CALL_SI = 0 AND ULT_TIP_RES_CALL_SI = 0
       AND MEJ_TIP_SOL_CALL_SI = 0 AND ULT_TIP_SOL_CALL_SI = 0;
   (Antes del fix ninguna fila podía tener 0 ahí, porque el resultado 0 no existía.)
*/
