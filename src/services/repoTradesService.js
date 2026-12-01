// Части (ноги) сделок РЕПО для Центрального депозитария.
// Одна запись = одна часть сделки РЕПО по одной стороне; у обеих частей одинаковый набор полей (REPO_FIELDS).
//
// UsTrades копит историю: неисполненные строки выгружаются заново каждый торговый день, исполненные/отменённые —
// один раз, в день изменения. Поэтому по каждому ключу (TradeNum, ClassCode, FirmId, Operation) берётся одна
// строка с максимальной TradeDate (ust_last), более ранние строки игнорируются. Фильтра по текущей дате нет.
// Связь UsTrades ↔ Trades — только через RepoTradeNum (UsTrades.TradeNum может совпасть с номером другой сделки).
//
// Из UsTrades — статус, номер части, сторона/счета, отчёты и фактическое время исполнения.
// Цены, суммы, НКД и прочие условия — из Trades: они не меняются после заключения сделки, а Accruedint/Value
// неисполненных строк UsTrades пересчитываются на текущую дату.
//
// Значения — как в БД: numeric строкой (pg не преобразует во float), дата "YYYY-MM-DD",
// дата-время "YYYY-MM-DD HH:MM:SS" без перевода часовых поясов, NULL → null.
import pgPool from "../config/dbPostgres.js";
import logger from "../utils/logger.js";
import {
  PART1_SETTLED_ON_TRADE_DATE_CODES,
  KIND_PART1,
  TYPE_PART1,
  TYPE_PART2,
  DEALSTATE_SETTLED,
  DEALSTATE_CANCELLED,
  DEALSTATE_PENDING,
  CD_STATUS,
  PART1_SETTLED_BY,
  REPO_TIMEZONE,
} from "../config/repoTrades.js";

/** Поля записи в порядке выдачи — одинаковые для обеих частей. */
export const REPO_FIELDS = [
  "repo_trade_num", "part", "cd_status", "leg_num",
  "class_code", "sec_code", "settle_code", "currency",
  "deal_date", "deal_datetime", "planned_settle_date", "actual_settle_datetime", "cancel_datetime", "is_overdue",
  "operation", "firm_id", "firm_name", "client_code", "account",
  "cp_firm_id", "cp_firm_name", "cp_account",
  "qty", "qty_pcs", "price", "accrued_int", "cash_amount",
  "repo_rate", "repo_term", "repo_value", "repo2_value",
  "start_discount", "lower_discount", "upper_discount", "block_securities",
  "report_num", "cp_report_num", "source_deal_state", "part1_settled_by",
];

/** Колонки БД, на которых построена выборка (проверяются при первом запросе). */
const REQUIRED_COLUMNS = {
  Trades: [
    "TradeNum", "Operation", "ClassCode", "TradeDate", "TradeDateTime", "SecCode", "Kind", "SettleCode",
    "SettleCurrency", "FirmId", "FirmName", "ClientCode", "Account", "CPFirmId", "CPFirmName",
    "Qty", "Qty_pcs", "Price", "Price2", "Accruedint", "Accruedint2", "RepoValue", "Repo2Value",
    "RepoRate", "RepoTerm", "StartDiscount", "LowerDiscount", "UpperDiscount", "BlockSecurities",
  ],
  UsTrades: [
    "TradeNum", "TradeDate", "ClassCode", "Operation", "RepoTradeNum", "FirmId", "Type", "DealState",
    "UsTradeSettleDateTime", "ClientCode", "Account", "CPAccount", "ReportNum", "CPReportNum",
  ],
  // время регистрации отчётов — момент отмены второй части (встречный отчёт «Отказ от исполнения»)
  NegReports: ["ClassCode", "ReportNum", "ReportDateTime"],
};

// Формат дат ответа: YYYY-MM-DD и YYYY-MM-DD HH:MM:SS.
export const DATE_FMT = "YYYY-MM-DD";
export const TS_FMT = "YYYY-MM-DD HH24:MI:SS";
const date = (expr) => `to_char(${expr}, '${DATE_FMT}')`;
const ts = (expr) => `to_char(${expr}, '${TS_FMT}')`;

/* ---------- Проверка схемы (кэшируется на время жизни процесса) ---------- */

export class RepoTradesSchemaError extends Error {
  constructor(missing) {
    super(
      "В базе нет колонок, необходимых для /api/repo-trades: " +
        missing.map((m) => `${m.table}.${m.column}`).join(", ")
    );
    this.name = "RepoTradesSchemaError";
    this.missing = missing;
  }
}

let schemaPromise = null;

async function checkSchema(db) {
  const tables = Object.keys(REQUIRED_COLUMNS);
  const result = await db.query(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [tables]
  );
  const present = new Set(result.rows.map((r) => `${r.table_name}.${r.column_name}`));
  const missing = [];
  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    for (const column of columns) if (!present.has(`${table}.${column}`)) missing.push({ table, column });
  }
  if (missing.length) throw new RepoTradesSchemaError(missing);
}

function ensureSchema(db) {
  if (!schemaPromise) {
    schemaPromise = checkSchema(db).catch((err) => {
      schemaPromise = null; // не кэшируем ошибку — после исправления БД заработает без рестарта
      throw err;
    });
  }
  return schemaPromise;
}

/* ---------- Построение SQL ---------- */

class Params {
  constructor() {
    this.values = [];
  }
  add(value) {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

/**
 * Общие CTE: ust_last — последняя строка UsTrades по каждому ключу; t — сделки РЕПО из Trades
 * (с фильтрами по сделке: класс, бумага, номер сделки).
 */
function commonCtes(p, f) {
  const classes = p.add(f.classes);
  const tWhere = [`tr."ClassCode" = ANY(${classes}::text[])`, `tr."Kind" = ${p.add(KIND_PART1)}`];
  if (f.secCodes) tWhere.push(`tr."SecCode" = ANY(${p.add(f.secCodes)}::text[])`);
  if (f.repoTradeNums) tWhere.push(`tr."TradeNum" = ANY(${p.add(f.repoTradeNums)}::numeric[])`);
  const sql = `
    ust_last AS (
      SELECT DISTINCT ON (u."TradeNum", u."ClassCode", u."FirmId", u."Operation") u.*
        FROM public."UsTrades" u
       WHERE u."ClassCode" = ANY(${classes}::text[])
       ORDER BY u."TradeNum", u."ClassCode", u."FirmId", u."Operation", u."TradeDate" DESC
    ),
    t AS (
      SELECT tr.* FROM public."Trades" tr
       WHERE ${tWhere.join(" AND ")}
    )`;
  return sql;
}

/** Поля условий сделки из Trades — одинаковые у обеих частей. */
function tradeTermColumns() {
  return {
    class_code: `t."ClassCode"`,
    sec_code: `t."SecCode"`,
    settle_code: `t."SettleCode"`,
    currency: `t."SettleCurrency"`,
    deal_date: date(`t."TradeDate"`),
    deal_datetime: ts(`t."TradeDateTime"`),
    firm_name: `t."FirmName"`,
    cp_firm_id: `t."CPFirmId"`,
    cp_firm_name: `t."CPFirmName"`,
    qty: `t."Qty"`,
    qty_pcs: `t."Qty_pcs"`,
    repo_rate: `t."RepoRate"`,
    repo_term: `t."RepoTerm"`,
    repo_value: `t."RepoValue"`,
    repo2_value: `t."Repo2Value"`,
    start_discount: `t."StartDiscount"`,
    lower_discount: `t."LowerDiscount"`,
    upper_discount: `t."UpperDiscount"`,
    block_securities: `t."BlockSecurities"`,
  };
}

function selectList(columns, extra = {}) {
  for (const name of REPO_FIELDS) {
    if (!(name in columns)) throw new Error(`repo-trades: нет выражения для поля ${name}`);
  }
  return Object.entries({ ...columns, ...extra }).map(([name, expr]) => `${expr} AS "${name}"`).join(",\n           ");
}

function orderedColumns(columns) {
  return Object.fromEntries(REPO_FIELDS.map((name) => [name, columns[name]]));
}

/**
 * Фильтры, общие для обеих частей, по уже вычисленным выражениям записи.
 * e = { firmId, dealDate, plannedDate, isOverdue, changedAt } — SQL-выражения.
 */
function recordFilters(p, f, e) {
  const where = [];
  if (f.firmIds) where.push(`${e.firmId} = ANY(${p.add(f.firmIds)}::text[])`);
  const dateExpr = f.dateField === "settle" ? e.plannedDate : e.dealDate;
  if (f.dateFrom) where.push(`${dateExpr} >= ${p.add(f.dateFrom)}::date`);
  if (f.dateTo) where.push(`${dateExpr} <= ${p.add(f.dateTo)}::date`);
  if (f.changedSince) where.push(`${e.changedAt} >= ${p.add(f.changedSince)}::timestamp`);
  if (f.overdue != null) where.push(`${e.isOverdue} = ${p.add(f.overdue)}::boolean`);
  return where;
}

/** «Сегодня» для is_overdue — по часовому поясу системы, а не сервера БД; в тестах можно задать f.today. */
function todayExpr(p, f) {
  return f.today ? `${p.add(f.today)}::date` : `(now() AT TIME ZONE ${p.add(REPO_TIMEZONE)})::date`;
}

function buildPart1Query(f) {
  const p = new Params();
  const ctes = commonCtes(p, f);
  const type1 = p.add(TYPE_PART1);
  const type2 = p.add(TYPE_PART2);
  const settled = p.add(DEALSTATE_SETTLED);
  const t0Codes = p.add(PART1_SETTLED_ON_TRADE_DATE_CODES);
  const by = {
    T0: p.add(PART1_SETTLED_BY.T0) + "::text",
    USTRADES: p.add(PART1_SETTLED_BY.USTRADES) + "::text",
    PART2_EXISTS: p.add(PART1_SETTLED_BY.PART2_EXISTS) + "::text",
  };

  const actual = `CASE s.settled_by
        WHEN ${by.T0} THEN t."TradeDateTime"
        WHEN ${by.USTRADES} THEN u1."UsTradeSettleDateTime"
      END`;
  const where = [
    "s.settled_by IS NOT NULL",
    ...recordFilters(p, f, {
      firmId: `t."FirmId"`,
      dealDate: `t."TradeDate"::date`,
      plannedDate: `t."TradeDate"::date`,
      isOverdue: `false`,
      // момент изменения — фактическое исполнение; если время неизвестно (PART2_EXISTS) — время сделки
      changedAt: `COALESCE(${actual}, t."TradeDateTime")`,
    }),
  ];

  const columns = orderedColumns({
    ...tradeTermColumns(),
    repo_trade_num: `t."TradeNum"`,
    part: `1`,
    cd_status: p.add(CD_STATUS.PART1_SETTLED) + "::text",
    leg_num: `t."TradeNum"`,
    planned_settle_date: date(`t."TradeDate"`),
    actual_settle_datetime: ts(actual),
    cancel_datetime: `NULL::text`,
    is_overdue: `false`,
    operation: `t."Operation"`,
    firm_id: `t."FirmId"`,
    client_code: `t."ClientCode"`,
    account: `t."Account"`,
    cp_account: `cp."Account"`,
    price: `t."Price"`,
    accrued_int: `t."Accruedint"`,
    cash_amount: `t."RepoValue"`,
    report_num: `NULL::numeric`,
    cp_report_num: `NULL::numeric`,
    source_deal_state: `NULL::text`,
    part1_settled_by: `s.settled_by`,
  });

  const sql = `
    WITH ${ctes}
    SELECT ${selectList(columns)}
      FROM t
      -- строка первой части этой стороны в UsTrades (только у S0)
      LEFT JOIN LATERAL (
        SELECT u."DealState", u."UsTradeSettleDateTime"
          FROM ust_last u
         WHERE u."RepoTradeNum" = t."TradeNum"
           AND u."ClassCode" = t."ClassCode"
           AND u."FirmId" = t."FirmId"
           AND u."Operation" = t."Operation"
           AND u."Type" = ${type1}
         ORDER BY u."TradeDate" DESC, u."TradeNum"
         LIMIT 1
      ) u1 ON true
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN t."SettleCode" = ANY(${t0Codes}::text[]) THEN ${by.T0}           -- (A)
          WHEN u1."DealState" = ${settled} THEN ${by.USTRADES}                  -- (B)
          -- (C) вторая часть создаётся только после исполнения первой; если строка первой части
          -- в UsTrades есть и она не исполнена — не выводим никогда
          WHEN u1."DealState" IS NULL AND EXISTS (
            SELECT 1 FROM ust_last u2
             WHERE u2."RepoTradeNum" = t."TradeNum"
               AND u2."ClassCode" = t."ClassCode"
               AND u2."Type" = ${type2}
          ) THEN ${by.PART2_EXISTS}
        END AS settled_by
      ) s
      -- встречная строка той же сделки: её Account — счёт контрагента (колонки CPAccount в Trades нет)
      LEFT JOIN LATERAL (
        SELECT c."Account" FROM public."Trades" c
         WHERE c."TradeNum" = t."TradeNum"
           AND c."ClassCode" = t."ClassCode"
           AND c."Operation" <> t."Operation"
         ORDER BY c."TradeDate" DESC
         LIMIT 1
      ) cp ON true
     WHERE ${where.join("\n       AND ")}`;
  return { sql, params: p.values };
}

function buildPart2Query(f, cdStatuses) {
  const p = new Params();
  const ctes = commonCtes(p, f);
  const type2 = p.add(TYPE_PART2);
  const settled = p.add(DEALSTATE_SETTLED);
  const cancelled = p.add(DEALSTATE_CANCELLED);
  const pending = p.add(DEALSTATE_PENDING);
  const today = todayExpr(p, f);
  const st = {
    PENDING: p.add(CD_STATUS.PENDING) + "::text",
    PART2_SETTLED: p.add(CD_STATUS.PART2_SETTLED) + "::text",
    PART2_CANCELLED: p.add(CD_STATUS.PART2_CANCELLED) + "::text",
  };

  const isOverdue = `(stx.cd_status = ${st.PENDING} AND pl.planned < ${today})`;
  // момент отмены второй части: позднее время регистрации двух отчётов (отмена срабатывает на встречном);
  // если отчётов в NegReports нет — первая выгрузка UsTrades со статусом 'Отменена пользователем' (00:00:00)
  const cancelAt = `COALESCE(nr.report_time, cf.first_cancelled_export)`;
  const changedAt = `CASE stx.cd_status
        WHEN ${st.PENDING} THEN t."TradeDateTime"
        WHEN ${st.PART2_SETTLED} THEN u."UsTradeSettleDateTime"
        WHEN ${st.PART2_CANCELLED} THEN ${cancelAt}
      END`;
  const where = [
    `u."Type" = ${type2}`,
    `stx.cd_status = ANY(${p.add(cdStatuses)}::text[])`,
    ...recordFilters(p, f, {
      firmId: `u."FirmId"`,
      dealDate: `t."TradeDate"::date`,
      plannedDate: `pl.planned`,
      isOverdue,
      changedAt,
    }),
  ];

  const columns = orderedColumns({
    ...tradeTermColumns(),
    repo_trade_num: `u."RepoTradeNum"`,
    part: `2`,
    cd_status: `stx.cd_status`,
    leg_num: `u."TradeNum"`,
    // плановая дата: дата сделки + срок РЕПО (календарные дни). Не из UsTradeSettleDateTime —
    // после исполнения там фактическое время.
    planned_settle_date: date(`pl.planned`),
    actual_settle_datetime: `CASE WHEN stx.cd_status = ${st.PART2_SETTLED} THEN ${ts(`u."UsTradeSettleDateTime"`)} END`,
    cancel_datetime: `CASE WHEN stx.cd_status = ${st.PART2_CANCELLED} THEN ${ts(cancelAt)} END`,
    is_overdue: isOverdue,
    operation: `u."Operation"`,
    firm_id: `u."FirmId"`,
    client_code: `u."ClientCode"`,
    account: `u."Account"`,
    cp_account: `u."CPAccount"`,
    price: `t."Price2"`,
    accrued_int: `t."Accruedint2"`, // не UsTrades.Accruedint: у неисполненных он пересчитан на текущую дату
    cash_amount: `t."Repo2Value"`,
    report_num: `u."ReportNum"`,
    cp_report_num: `u."CPReportNum"`,
    source_deal_state: `u."DealState"`,
    part1_settled_by: `NULL::text`,
  });
  const internal = {
    _unknown_state: `NOT COALESCE(u."DealState" = ANY(${pending}::text[]) OR u."DealState" IN (${settled}, ${cancelled}), false)`,
    _cancel_fallback: `(stx.cd_status = ${st.PART2_CANCELLED} AND nr.report_time IS NULL)`,
  };

  const sql = `
    WITH ${ctes}
    SELECT ${selectList(columns, internal)}
      FROM ust_last u
      -- связь только по RepoTradeNum; направление второй части противоположно первой.
      -- Строки без пары в Trades (старые тестовые сделки) отбрасываются этим JOIN.
      JOIN t
        ON t."TradeNum" = u."RepoTradeNum"
       AND t."ClassCode" = u."ClassCode"
       AND t."FirmId" = u."FirmId"
       AND t."Operation" <> u."Operation"
      CROSS JOIN LATERAL (SELECT (t."TradeDate"::date + t."RepoTerm") AS planned) pl
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN u."DealState" = ${settled} THEN ${st.PART2_SETTLED}
          WHEN u."DealState" = ${cancelled} THEN ${st.PART2_CANCELLED}
          ELSE ${st.PENDING}  -- 'Не исполнена', 'Включена в отчет', 'Отказ' (и неизвестные — с предупреждением)
        END AS cd_status
      ) stx
      -- только для отменённых: время регистрации отчётов сторон (ReportNum = 0 — отчёта нет, не связываем;
      -- повторы отчёта в истории NegReports не мешают — берётся MAX)
      LEFT JOIN LATERAL (
        SELECT MAX(r."ReportDateTime") AS report_time
          FROM public."NegReports" r
         WHERE r."ClassCode" = u."ClassCode"
           AND r."ReportNum" IN (NULLIF(u."ReportNum", 0), NULLIF(u."CPReportNum", 0))
      ) nr ON stx.cd_status = ${st.PART2_CANCELLED}
      LEFT JOIN LATERAL (
        SELECT MIN(h."TradeDate") AS first_cancelled_export
          FROM public."UsTrades" h
         WHERE h."TradeNum" = u."TradeNum" AND h."ClassCode" = u."ClassCode"
           AND h."FirmId" = u."FirmId" AND h."Operation" = u."Operation"
           AND h."DealState" = ${cancelled}
      ) cf ON stx.cd_status = ${st.PART2_CANCELLED}
     WHERE ${where.join("\n       AND ")}`;
  return { sql, params: p.values };
}

/* ---------- Сортировка ---------- */

/** Сравнение numeric-строк без потери точности. */
function compareNumeric(a, b) {
  if (a === b) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  const [ai, af = ""] = String(a).split(".");
  const [bi, bf = ""] = String(b).split(".");
  if (ai.length !== bi.length) return ai.length - bi.length;
  if (ai !== bi) return ai < bi ? -1 : 1;
  const len = Math.max(af.length, bf.length);
  const ap = af.padEnd(len, "0");
  const bp = bf.padEnd(len, "0");
  return ap === bp ? 0 : ap < bp ? -1 : 1;
}

function compareText(a, b) {
  if (a === b) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  return a < b ? -1 : 1;
}

/** Стабильный порядок: repo_trade_num, part, firm_id, operation (+ leg_num). */
export function compareRecords(a, b) {
  return (
    compareNumeric(a.repo_trade_num, b.repo_trade_num) ||
    a.part - b.part ||
    compareText(a.firm_id, b.firm_id) ||
    compareText(a.operation, b.operation) ||
    compareNumeric(a.leg_num, b.leg_num)
  );
}

/* ---------- Публичная функция ---------- */

/**
 * @param {object} f
 * @param {string[]} f.cdStatuses     PART1_SETTLED | PENDING | PART2_SETTLED | PART2_CANCELLED
 * @param {string[]} f.classes        классы (уже пересечённые с REPO_CLASSES и правами доступа)
 * @param {string[]} [f.secCodes]
 * @param {string[]} [f.firmIds]
 * @param {string[]} [f.repoTradeNums]
 * @param {string}   [f.dateFrom]     YYYY-MM-DD включительно
 * @param {string}   [f.dateTo]       YYYY-MM-DD включительно
 * @param {"deal"|"settle"} [f.dateField] по чему фильтровать даты (по умолчанию deal)
 * @param {string}   [f.changedSince] YYYY-MM-DD[ HH:MM:SS]
 * @param {boolean}  [f.overdue]      true/false — фильтр по is_overdue; не задан — без фильтра
 * @param {number}   [f.limit]
 * @param {number}   [f.offset]
 * @param {string}   [f.today]        YYYY-MM-DD вместо текущей даты (для тестов)
 * @param {{query: Function}} [db]
 * @returns {Promise<{records: object[], total: number}>} отсортированные записи (страница) и всего найдено
 */
export async function fetchRepoTradesPage(f, db = pgPool) {
  if (!f.classes?.length || !f.cdStatuses?.length) return { records: [], total: 0 };
  await ensureSchema(db);

  const part2Statuses = f.cdStatuses.filter((s) => s !== CD_STATUS.PART1_SETTLED);
  // часть 1 не бывает просроченной — при overdue=true не выдаётся
  const wantPart1 = f.cdStatuses.includes(CD_STATUS.PART1_SETTLED) && f.overdue !== true;

  const [part1, part2] = await Promise.all([
    wantPart1 ? runQuery(db, buildPart1Query(f)) : [],
    part2Statuses.length ? runQuery(db, buildPart2Query(f, part2Statuses)) : [],
  ]);

  const unknown = [];
  const cancelFallback = [];
  for (const row of part2) {
    const ref = { repo_trade_num: row.repo_trade_num, leg_num: row.leg_num, firm_id: row.firm_id,
      operation: row.operation, source_deal_state: row.source_deal_state };
    if (row._unknown_state) unknown.push(ref);
    if (row._cancel_fallback) cancelFallback.push({ ...ref, cancel_datetime: row.cancel_datetime });
    delete row._unknown_state;
    delete row._cancel_fallback;
  }
  if (unknown.length) {
    logger.warn("repo-trades: неизвестный DealState второй части — выдан как PENDING", { records: unknown });
  }
  if (cancelFallback.length) {
    logger.warn("repo-trades: отчёты отмены не найдены в NegReports — cancel_datetime по первой выгрузке UsTrades", {
      records: cancelFallback,
    });
  }
  logSideDivergence(part2);

  const all = [...part1, ...part2].sort(compareRecords);
  const offset = f.offset ?? 0;
  const records = f.limit != null ? all.slice(offset, offset + f.limit) : all.slice(offset);
  return { records, total: all.length };
}

/** Все записи без постраничной выдачи. */
export async function fetchRepoTrades(f, db = pgPool) {
  const { records } = await fetchRepoTradesPage({ ...f, limit: undefined, offset: undefined }, db);
  return records;
}

/** Статусы сторон второй части расходятся (одна исполнила/отменила, другая — нет) — только предупреждение в лог. */
function logSideDivergence(part2) {
  const byDeal = new Map();
  for (const r of part2) {
    if (!byDeal.has(r.repo_trade_num)) byDeal.set(r.repo_trade_num, new Set());
    byDeal.get(r.repo_trade_num).add(r.cd_status);
  }
  const diverged = [...byDeal].filter(([, s]) => s.size > 1).map(([num, s]) => ({ repo_trade_num: num, cd_status: [...s] }));
  if (diverged.length) logger.warn("repo-trades: статусы сторон второй части расходятся", { deals: diverged });
}

async function runQuery(db, { sql, params }) {
  const result = await db.query(sql, params);
  return result.rows;
}
