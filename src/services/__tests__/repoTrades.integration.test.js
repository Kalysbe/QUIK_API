// Интеграционные тесты GET /api/repo-trades на реальных данных базы экспорта QUIK (данные на 27.11.2026).
// Тесты, которым нужны состояния, отсутствующие в данных, меняют строки внутри транзакции и всегда откатывают её.
import { jest } from "@jest/globals";
import request from "supertest";
import pgPool from "../../config/dbPostgres.js";
import app from "../../app.js";
import { fetchRepoTrades, fetchRepoTradesPage, REPO_FIELDS } from "../repoTradesService.js";
import {
  REPO_CLASSES, CD_STATUS, STATUS_PARAM, TYPE_PART1, TYPE_PART2, DEALSTATE_PENDING,
} from "../../config/repoTrades.js";

jest.setTimeout(30000);

const ALL_STATUSES = Object.values(CD_STATUS);
// «сегодня» для is_overdue зафиксировано — ожидания спецификации даны на 27.11.2026
const TODAY = "2026-11-27";
const ALL = { cdStatuses: ALL_STATUSES, classes: REPO_CLASSES, today: TODAY };
const byRepo = (records, num) => records.filter((r) => r.repo_trade_num === num);
const part = (records, n) => records.filter((r) => r.part === n);
const deals = (records) => [...new Set(records.map((r) => r.repo_trade_num))];
const only = (cdStatus, extra = {}) => fetchRepoTrades({ ...ALL, cdStatuses: [cdStatus], ...extra });

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/** Выполняет fn внутри транзакции и откатывает её. */
async function inRolledBackTx(fn) {
  const client = await pgPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '3s'");
    return await fn(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

let all;
beforeAll(async () => {
  all = await fetchRepoTrades(ALL);
});

afterAll(async () => {
  await pgPool.end();
});

describe("repo-trades: проверки спецификации (п. 8)", () => {
  test("1. status=pending → 17 сделок, 34 записи", async () => {
    const recs = await only(CD_STATUS.PENDING);
    expect(recs).toHaveLength(34);
    expect(deals(recs)).toHaveLength(17);
    expect(deals(recs)).toEqual(expect.arrayContaining(["26070900000001", "26112600000003", "26112700000001"]));
    recs.forEach((r) => expect(DEALSTATE_PENDING).toContain(r.source_deal_state));
  });

  test("2. pending&overdue=true → 15 сделок (30 записей); 26112600000003 и 26112700000001 не просрочены", async () => {
    const recs = await only(CD_STATUS.PENDING, { overdue: true });
    expect(recs).toHaveLength(30);
    expect(deals(recs)).toHaveLength(15);
    expect(deals(recs)).not.toContain("26112600000003");
    expect(deals(recs)).not.toContain("26112700000001");
    recs.forEach((r) => expect(r.is_overdue).toBe(true));
  });

  test("2b. overdue=false → только is_overdue = false", async () => {
    const recs = await fetchRepoTrades({ ...ALL, overdue: false });
    expect(recs.length).toBeGreaterThan(0);
    recs.forEach((r) => expect(r.is_overdue).toBe(false));
    expect(deals(recs.filter((r) => r.cd_status === CD_STATUS.PENDING)).sort())
      .toEqual(["26112600000003", "26112700000001"]);
  });

  test("3. status=part2_cancelled → 4 записи: 26091700000011 (leg 26091700000017), 26112600000005 (leg 26112600000008)", async () => {
    const recs = await only(CD_STATUS.PART2_CANCELLED);
    expect(recs.map((r) => r.repo_trade_num + "/" + r.leg_num)).toEqual([
      "26091700000011/26091700000017", "26091700000011/26091700000017",
      "26112600000005/26112600000008", "26112600000005/26112600000008",
    ]);
  });

  test("4. status=part2_settled → 6 записей: 26112400000001, 26112500000001, 26112600000001", async () => {
    const recs = await only(CD_STATUS.PART2_SETTLED);
    expect(recs).toHaveLength(6);
    expect(deals(recs)).toEqual(["26112400000001", "26112500000001", "26112600000001"]);
    recs.forEach((r) => expect(r.actual_settle_datetime).toMatch(DATETIME));
  });

  test("5. 26112700000001, часть 2: НКД из Trades.Accruedint2, цена, сумма, плановая дата, PENDING", () => {
    const p2 = part(byRepo(all, "26112700000001"), 2);
    expect(p2).toHaveLength(2);
    p2.forEach((r) => {
      expect(r.accrued_int).toBe("22.30000000");
      expect(r.price).toBe("87.77000000");
      expect(r.cash_amount).toBe("900.04000000");
      expect(r.planned_settle_date).toBe("2026-11-30");
      expect(r.cd_status).toBe(CD_STATUS.PENDING);
      expect(r.actual_settle_datetime).toBeNull();
    });
  });

  test("6. repo_trade_num=26112700000001&status=part1_settled,pending → 4 записи", async () => {
    const recs = await fetchRepoTrades({
      ...ALL, cdStatuses: [CD_STATUS.PART1_SETTLED, CD_STATUS.PENDING], repoTradeNums: ["26112700000001"],
    });
    expect(recs.map((r) => [r.part, r.firm_id, r.operation, r.cd_status, r.part1_settled_by])).toEqual([
      [1, "BAKAI2008", "Купля", "PART1_SETTLED", "USTRADES"],
      [1, "SENTI2004", "Продажа", "PART1_SETTLED", "USTRADES"],
      [2, "BAKAI2008", "Продажа", "PENDING", null],
      [2, "SENTI2004", "Купля", "PENDING", null],
    ]);
  });

  test("7. первая часть S0 сделки 26112600000007 (не исполнена) не выводится", () => {
    expect(byRepo(all, "26112600000007")).toHaveLength(0);
  });

  test("8. дублей нет: repo_trade_num + part + firm_id + operation уникальны", () => {
    const keys = all.map((r) => [r.repo_trade_num, r.part, r.firm_id, r.operation].join("|"));
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("9. даты YYYY-MM-DD; limit/offset; date_field=settle", async () => {
    for (const r of all) {
      for (const f of ["deal_date", "planned_settle_date"]) if (r[f] != null) expect(r[f]).toMatch(DATE);
      for (const f of ["deal_datetime", "actual_settle_datetime"]) if (r[f] != null) expect(r[f]).toMatch(DATETIME);
    }
    const p1 = await fetchRepoTradesPage({ ...ALL, limit: 2, offset: 0 });
    const p2 = await fetchRepoTradesPage({ ...ALL, limit: 2, offset: 2 });
    expect(p1.records).toEqual(all.slice(0, 2));
    expect(p2.records).toEqual(all.slice(2, 4));
    expect(p1.total).toBe(all.length);

    const settle = await fetchRepoTrades({ ...ALL, dateField: "settle", dateFrom: "2026-11-30", dateTo: "2026-11-30" });
    expect(settle.length).toBeGreaterThan(0);
    settle.forEach((r) => expect(r.planned_settle_date).toBe("2026-11-30"));
  });
});

describe("repo-trades: правила частей и полей", () => {
  test("T0-сделка 26112400000001: часть 1 по T0 (время = время сделки), часть 2 исполнена", () => {
    const recs = byRepo(all, "26112400000001");
    const p1 = part(recs, 1);
    expect(p1).toHaveLength(2);
    p1.forEach((r) => {
      expect(r.part1_settled_by).toBe("T0");
      expect(r.actual_settle_datetime).toBe(r.deal_datetime);
      expect(r.planned_settle_date).toBe(r.deal_date);
    });
    const p2 = part(recs, 2);
    expect(p2).toHaveLength(2);
    p2.forEach((r) => {
      expect(r.leg_num).toBe("26112400000002");
      expect(r.cd_status).toBe(CD_STATUS.PART2_SETTLED);
      expect(r.actual_settle_datetime).toBe("2026-11-25 15:31:57");
      expect(r.planned_settle_date).toBe("2026-11-25");
    });
  });

  test("S0-сделка 26112500000001: часть 1 подтверждена в UsTrades, часть 2 исполнена досрочно", () => {
    const recs = byRepo(all, "26112500000001");
    expect(part(recs, 1)).toHaveLength(2);
    part(recs, 1).forEach((r) => {
      expect(r.part1_settled_by).toBe("USTRADES");
      expect(r.actual_settle_datetime).toBe("2026-11-25 16:58:19");
    });
    part(recs, 2).forEach((r) => {
      expect(r.cd_status).toBe(CD_STATUS.PART2_SETTLED);
      expect(r.planned_settle_date).toBe("2026-11-26");
      expect(r.actual_settle_datetime).toBe("2026-11-25 17:06:29");
    });
  });

  test("ложное совпадение номеров: вторая часть 26070900000003 — leg_num 26070900000007", () => {
    const p2 = part(byRepo(all, "26070900000003"), 2);
    expect(p2).toHaveLength(2);
    p2.forEach((r) => expect(r.leg_num).toBe("26070900000007"));
    all.filter((r) => r.part === 2 && r.leg_num === "26070900000003")
      .forEach((r) => expect(r.repo_trade_num).toBe("26070900000001"));
  });

  test("26103000000001 (пятница 30.10, срок 3): planned_settle_date 2026-11-02", () => {
    const p2 = part(byRepo(all, "26103000000001"), 2);
    expect(p2.length).toBeGreaterThan(0);
    p2.forEach((r) => expect(r.planned_settle_date).toBe("2026-11-02"));
  });

  test("условия второй части — из Trades (Price2, Accruedint2, Repo2Value), не из UsTrades", async () => {
    for (const r of part(all, 2)) {
      const { rows } = await pgPool.query(
        `SELECT "Price2", "Accruedint2", "Repo2Value", "Qty", "RepoRate" FROM public."Trades"
          WHERE "TradeNum" = $1 AND "FirmId" = $2 AND "Operation" <> $3`, [r.repo_trade_num, r.firm_id, r.operation]);
      expect(rows).toHaveLength(1);
      expect([r.price, r.accrued_int, r.cash_amount, r.qty, r.repo_rate])
        .toEqual([rows[0].Price2, rows[0].Accruedint2, rows[0].Repo2Value, rows[0].Qty, rows[0].RepoRate]);
    }
  });

  test("счета второй части совпадают со счетами первой части той же фирмы", () => {
    for (const r2 of part(all, 2)) {
      const r1 = all.find((r) => r.part === 1 && r.repo_trade_num === r2.repo_trade_num &&
        r.firm_id === r2.firm_id && r.operation !== r2.operation);
      expect(r1).toBeDefined();
      expect({ account: r2.account, cp_account: r2.cp_account }).toEqual({ account: r1.account, cp_account: r1.cp_account });
    }
  });

  test("набор полей одинаков у всех записей; числа — строки как в БД", () => {
    for (const r of all) {
      expect(Object.keys(r)).toEqual(REPO_FIELDS);
      for (const f of ["qty", "price", "accrued_int", "cash_amount", "repo_rate", "repo_value", "repo2_value"]) {
        if (r[f] != null) expect(typeof r[f]).toBe("string");
      }
      expect(typeof r.is_overdue).toBe("boolean");
    }
  });

  test("история UsTrades: по ключу (TradeNum, ClassCode, FirmId, Operation) — строка с max TradeDate", async () => {
    const { rows } = await pgPool.query(
      `SELECT DISTINCT ON ("TradeNum", "ClassCode", "FirmId", "Operation")
              "TradeNum"::text AS n, "FirmId" AS f, "Operation" AS op, "DealState" AS st
         FROM public."UsTrades" WHERE "Type" = $1
        ORDER BY "TradeNum", "ClassCode", "FirmId", "Operation", "TradeDate" DESC`, [TYPE_PART2]);
    const latest = new Map(rows.map((r) => [[r.n, r.f, r.op].join("|"), r.st]));
    part(all, 2).forEach((r) => expect(r.source_deal_state).toBe(latest.get([r.leg_num, r.firm_id, r.operation].join("|"))));
  });

  test("более ранние строки UsTrades игнорируются, даже с другим состоянием", async () => {
    await inRolledBackTx(async (client) => {
      await client.query(
        `INSERT INTO public."UsTrades" SELECT (jsonb_populate_record(NULL::public."UsTrades",
           to_jsonb(u) || jsonb_build_object('TradeDate', '2000-01-01', 'DealState', 'Не исполнена'))).*
           FROM public."UsTrades" u WHERE u."RepoTradeNum" = 26112400000001 AND u."Type" = $1`, [TYPE_PART2]);
      expect(byRepo(await fetchRepoTrades(ALL, client), "26112400000001")).toEqual(byRepo(all, "26112400000001"));
    });
  });

  test("статус второй части — по каждой стороне отдельно", async () => {
    await inRolledBackTx(async (client) => {
      await client.query(
        `UPDATE public."UsTrades" SET "DealState" = 'Отказ'
          WHERE "TradeNum" = 26112400000002 AND "Type" = $1 AND "FirmId" = 'BAKAI2008'`, [TYPE_PART2]);
      const p2 = part(byRepo(await fetchRepoTrades(ALL, client), "26112400000001"), 2);
      expect(Object.fromEntries(p2.map((r) => [r.firm_id, r.cd_status]))).toEqual({
        BAKAI2008: CD_STATUS.PENDING,
        SENTI2004: CD_STATUS.PART2_SETTLED,
      });
    });
  });

  test("первая часть S0 с 'Отказ' не выводится; после 'Исполнена' — выводится (USTRADES)", async () => {
    await inRolledBackTx(async (client) => {
      const set = (state) => client.query(
        `UPDATE public."UsTrades" SET "DealState" = $1 WHERE "RepoTradeNum" = 26111700000007 AND "Type" = $2`,
        [state, TYPE_PART1]);
      await set("Исполнена");
      const p1 = part(byRepo(await fetchRepoTrades(ALL, client), "26111700000007"), 1);
      expect(p1).toHaveLength(2);
      p1.forEach((r) => expect(r.part1_settled_by).toBe("USTRADES"));
      await set("Отказ");
      expect(byRepo(await fetchRepoTrades(ALL, client), "26111700000007")).toHaveLength(0);
    });
  });
});

describe("repo-trades: фильтры", () => {
  test("status разделяет записи без пересечений, вместе дают полный набор", async () => {
    let total = 0;
    for (const s of ALL_STATUSES) {
      const recs = await only(s);
      total += recs.length;
      recs.forEach((r) => expect(r.cd_status).toBe(s));
    }
    expect(total).toBe(all.length);
  });

  test("date_from/date_to по дате сделки (по умолчанию)", async () => {
    const recs = await fetchRepoTrades({ ...ALL, dateFrom: "2026-11-24", dateTo: "2026-11-25" });
    expect(recs.length).toBeGreaterThan(0);
    expect(recs).toEqual(all.filter((r) => r.deal_date >= "2026-11-24" && r.deal_date <= "2026-11-25"));
  });

  test("changed_since: по моменту изменения статуса", async () => {
    const since = "2026-11-26 00:00:00";
    const recs = await fetchRepoTrades({ ...ALL, changedSince: since });
    expect(recs.length).toBeGreaterThan(0);
    for (const r of recs) {
      if (r.cd_status === CD_STATUS.PENDING) expect(r.deal_datetime >= since).toBe(true);
      if (r.cd_status === CD_STATUS.PART2_SETTLED) expect(r.actual_settle_datetime >= since).toBe(true);
    }
    // старые неисполненные (сделка июля) — не изменились
    expect(byRepo(recs, "26070900000001")).toHaveLength(0);
  });

  test("sec_code, firm_id, repo_trade_num", async () => {
    const sec = all[0].sec_code;
    expect(await fetchRepoTrades({ ...ALL, secCodes: [sec] })).toEqual(all.filter((r) => r.sec_code === sec));
    expect(await fetchRepoTrades({ ...ALL, firmIds: ["BAKAI2008"] })).toEqual(all.filter((r) => r.firm_id === "BAKAI2008"));
    expect(await fetchRepoTrades({ ...ALL, repoTradeNums: ["26112400000001"] })).toEqual(byRepo(all, "26112400000001"));
  });

  test("сортировка стабильная: repo_trade_num, part, firm_id, operation", () => {
    for (let i = 1; i < all.length; i++) {
      const key = (r) => [r.repo_trade_num.padStart(30, "0"), r.part, r.firm_id, r.operation].join("|");
      expect(key(all[i - 1]) < key(all[i])).toBe(true);
    }
  });
});

describe("repo-trades: HTTP", () => {
  const admin = () => ({ "X-API-Key": process.env.ADMIN_API_KEY, "X-Forwarded-For": "127.0.0.1" });
  const statuses = Object.keys(STATUS_PARAM).join(",");
  const get = (qs) => request(app).get("/api/repo-trades" + qs).set(admin());

  test("без ключа — 401", async () => {
    const res = await request(app).get("/api/repo-trades?status=pending").set("X-Forwarded-For", "127.0.0.1");
    expect(res.status).toBe(401);
  });

  test.each([
    ["", "без status"],
    ["?status=settled", "неизвестный status"],
    ["?status=pending&leg=part1", "неизвестный параметр"],
    ["?status=pending&overdue=yes", "overdue не true/false"],
    ["?status=pending&date_from=abc", "date_from=abc"],
    ["?status=pending&date_to=2026-02-30", "несуществующая дата"],
    ["?status=pending&date_field=trade", "date_field не deal/settle"],
    ["?status=pending&changed_since=2026-11-27T10:00", "changed_since не в формате"],
    ["?status=pending&limit=0", "limit=0"],
    ["?status=pending&limit=5001", "limit больше 5000"],
    ["?status=pending&offset=-1", "offset отрицательный"],
    ["?status=pending&repo_trade_num=abc", "repo_trade_num не число"],
    ["?status=pending&class_code=LIST_GD", "class_code не РЕПО"],
    ["?status=pending&date_from=2026-11-30&date_to=2026-11-01", "date_from позже date_to"],
  ])("400: %s (%s)", async (qs) => {
    const res = await get(qs);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("VALIDATION_ERROR");
    expect(res.body).not.toHaveProperty("stack");
  });

  test("все записи; X-Total-Count", async () => {
    const res = await get(`?status=${statuses}`);
    expect(res.status).toBe(200);
    const expected = await fetchRepoTrades({ ...ALL, today: undefined });
    expect(res.body).toEqual(JSON.parse(JSON.stringify(expected)));
    expect(res.headers["x-total-count"]).toBe(String(expected.length));
  });

  test("limit=2 → 2 записи; limit=2&offset=2 → следующие 2", async () => {
    const a = await get(`?status=${statuses}&limit=2`);
    const b = await get(`?status=${statuses}&limit=2&offset=2`);
    const full = await get(`?status=${statuses}`);
    expect(a.body).toEqual(full.body.slice(0, 2));
    expect(b.body).toEqual(full.body.slice(2, 4));
  });

  test("overdue=false через HTTP — только is_overdue = false", async () => {
    const res = await get("?status=pending&overdue=false");
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThan(0);
    res.body.forEach((r) => expect(r.is_overdue).toBe(false));
  });

  test("date_field=settle&date_from=2026-11-30&date_to=2026-11-30 — только planned_settle_date = 2026-11-30", async () => {
    const res = await get(`?status=${statuses}&date_field=settle&date_from=2026-11-30&date_to=2026-11-30`);
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThan(0);
    res.body.forEach((r) => expect(r.planned_settle_date).toBe("2026-11-30"));
  });

  test("class_code и repo_trade_num через HTTP; ничего не найдено — пустой массив", async () => {
    const one = await get(`?status=${statuses}&class_code=${REPO_CLASSES[0]}&repo_trade_num=26112400000001`);
    expect(one.status).toBe(200);
    expect(one.body).toHaveLength(4);
    const none = await get("?status=pending&repo_trade_num=1");
    expect(none.status).toBe(200);
    expect(none.body).toEqual([]);
  });

  test("404 на несуществующий маршрут — без stack", async () => {
    const res = await request(app).get("/api/no-such-route").set(admin());
    expect(res.status).toBe(404);
    expect(res.body).not.toHaveProperty("stack");
    expect(res.body.message).toBeDefined();
  });
});

describe("/api/trades: сделки РЕПО не выдаются", () => {
  const admin = () => ({ "X-API-Key": process.env.ADMIN_API_KEY, "X-Forwarded-For": "127.0.0.1" });
  const isRepo = (r) => REPO_CLASSES.includes(r.ClassCode) || /РЕПО/i.test(r.Kind ?? "");

  test("GET /api/trades — ни одной сделки РЕПО, остальные на месте", async () => {
    const res = await request(app).get("/api/trades").set(admin());
    expect(res.status).toBe(200);
    expect(res.body.filter(isRepo)).toHaveLength(0);
    const { rows } = await pgPool.query(
      `SELECT COUNT(*)::int AS n FROM public."Trades"
        WHERE NOT ("ClassCode" = ANY($1::text[])) AND COALESCE("Kind", '') NOT ILIKE '%РЕПО%'`, [REPO_CLASSES]);
    expect(res.body).toHaveLength(rows[0].n);
  });

  test("ClassCode класса РЕПО — 400 со ссылкой на /api/repo-trades", async () => {
    const res = await request(app).get(`/api/trades?ClassCode=${REPO_CLASSES[0]}`).set(admin());
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("REPO_NOT_SUPPORTED");
    expect(res.body.message).toContain("/api/repo-trades");
  });

  test("/classes, /aggregated, /sec-codes — без РЕПО", async () => {
    const classes = await request(app).get("/api/trades/classes").set(admin());
    expect(classes.status).toBe(200);
    REPO_CLASSES.forEach((c) => expect(classes.body.data).not.toContain(c));

    const agg = await request(app).get("/api/trades/aggregated?limit=100000").set(admin());
    expect(agg.status).toBe(200);
    expect(agg.body.filter((r) => REPO_CLASSES.includes(r.ClassCode))).toHaveLength(0);

    const { rows } = await pgPool.query(
      `SELECT DISTINCT "SecCode" FROM public."Trades" WHERE "ClassCode" = ANY($1::text[])
       EXCEPT SELECT "SecCode" FROM public."Trades" WHERE NOT ("ClassCode" = ANY($1::text[]))`, [REPO_CLASSES]);
    const secs = await request(app).get("/api/trades/sec-codes").set(admin());
    expect(secs.status).toBe(200);
    rows.forEach((r) => expect(secs.body).not.toContain(r.SecCode));
  });
});
