// src/controllers/repoTradesController.js
import { resolveOwner } from "../services/depositoryAccess.js";
import { sendForbidden } from "../services/availableValues.js";
import { fetchRepoTradesPage, RepoTradesSchemaError } from "../services/repoTradesService.js";
import { REPO_CLASSES, STATUS_PARAM, DEFAULT_LIMIT, MAX_LIMIT } from "../config/repoTrades.js";

class BadRequest extends Error {}

const ALLOWED_PARAMS = [
  "status", "repo_trade_num", "date_from", "date_to", "date_field", "changed_since",
  "overdue", "class_code", "sec_code", "firm_id", "limit", "offset",
];

/** "a,b" и ?x=a&x=b → ["a","b"]; пусто → null */
function listParam(value) {
  if (value == null) return null;
  const items = [].concat(value).flatMap((v) => String(v).split(",")).map((s) => s.trim()).filter(Boolean);
  return items.length ? [...new Set(items)] : null;
}

/** Одно значение параметра (повтор ?x=1&x=2 — ошибка). */
function singleParam(query, name) {
  const v = query[name];
  if (v == null) return null;
  if (Array.isArray(v)) throw new BadRequest(`Параметр ${name} передан несколько раз`);
  const s = String(v).trim();
  return s === "" ? null : s;
}

/** Календарная дата YYYY-MM-DD, которая реально существует (2026-02-30 — ошибка). */
function isValidDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

function dateParam(query, name) {
  const s = singleParam(query, name);
  if (s == null) return null;
  if (!isValidDate(s)) throw new BadRequest(`${name}: ожидается дата в формате YYYY-MM-DD, получено "${s}"`);
  return s;
}

function dateTimeParam(query, name) {
  const s = singleParam(query, name);
  if (s == null) return null;
  const m = /^(\d{4}-\d{2}-\d{2})(?: (\d{2}):(\d{2}):(\d{2}))?$/.exec(s);
  const timeOk = !m?.[2] || (+m[2] < 24 && +m[3] < 60 && +m[4] < 60);
  if (!m || !isValidDate(m[1]) || !timeOk) {
    throw new BadRequest(`${name}: ожидается YYYY-MM-DD или YYYY-MM-DD HH:MM:SS, получено "${s}"`);
  }
  return s;
}

function intParam(query, name, { min, max, fallback }) {
  const s = singleParam(query, name);
  if (s == null) return fallback;
  if (!/^\d+$/.test(s)) throw new BadRequest(`${name}: ожидается целое число, получено "${s}"`);
  const n = Number(s);
  if (n < min || n > max) throw new BadRequest(`${name}: допустимо от ${min} до ${max}, получено ${n}`);
  return n;
}

/** Разбор и проверка параметров запроса. Любой неизвестный или неверный параметр — 400. */
function parseQuery(query) {
  const unknownParams = Object.keys(query).filter((k) => !ALLOWED_PARAMS.includes(k));
  if (unknownParams.length) {
    throw new BadRequest(`Неизвестные параметры: ${unknownParams.join(", ")}. Допустимые: ${ALLOWED_PARAMS.join(", ")}`);
  }

  const allowed = Object.keys(STATUS_PARAM);
  const statuses = listParam(query.status);
  if (!statuses) {
    throw new BadRequest(`Обязательный параметр status не передан. Допустимые значения: ${allowed.join(", ")}`);
  }
  const unknown = statuses.filter((s) => !allowed.includes(s));
  if (unknown.length) {
    throw new BadRequest(`Неизвестные значения status: ${unknown.join(", ")}. Допустимые: ${allowed.join(", ")}`);
  }

  const overdue = singleParam(query, "overdue");
  if (overdue != null && !["true", "false"].includes(overdue)) {
    throw new BadRequest(`overdue должен быть true или false: получено "${overdue}"`);
  }

  const dateField = singleParam(query, "date_field") ?? "deal";
  if (!["deal", "settle"].includes(dateField)) {
    throw new BadRequest(`date_field должен быть deal или settle: получено "${dateField}"`);
  }

  const repoTradeNums = listParam(query.repo_trade_num);
  const badNums = (repoTradeNums ?? []).filter((n) => !/^\d{1,30}$/.test(n));
  if (badNums.length) throw new BadRequest(`repo_trade_num: ожидается номер сделки (цифры), получено "${badNums.join(", ")}"`);

  const dateFrom = dateParam(query, "date_from");
  const dateTo = dateParam(query, "date_to");
  if (dateFrom && dateTo && dateFrom > dateTo) throw new BadRequest("date_from позже date_to");

  return {
    cdStatuses: statuses.map((s) => STATUS_PARAM[s]),
    repoTradeNums,
    classCodes: listParam(query.class_code),
    secCodes: listParam(query.sec_code),
    firmIds: listParam(query.firm_id),
    dateFrom,
    dateTo,
    dateField,
    changedSince: dateTimeParam(query, "changed_since"),
    overdue: overdue == null ? null : overdue === "true",
    limit: intParam(query, "limit", { min: 1, max: MAX_LIMIT, fallback: DEFAULT_LIMIT }),
    offset: intParam(query, "offset", { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 }),
  };
}

/** Классы РЕПО, доступные вызывающему: администратор — все, депозитарий — закреплённые за ним. */
function allowedRepoClasses(access) {
  if (access.isAdmin) return REPO_CLASSES;
  return REPO_CLASSES.filter(
    (cls) => resolveOwner(access.rules, "trade_class", cls) === access.depository.id
  );
}

/**
 * GET /api/repo-trades
 * Части (ноги) сделок РЕПО для ЦД в едином формате; статус для ЦД — cd_status.
 * Ответ — JSON-массив (страница); всего найдено — в заголовке X-Total-Count.
 */
export async function getRepoTrades(req, res, next) {
  try {
    let params;
    try {
      params = parseQuery(req.query);
    } catch (err) {
      if (err instanceof BadRequest) {
        return res.status(400).json({ success: false, message: err.message, error: "VALIDATION_ERROR" });
      }
      throw err;
    }

    let classes = allowedRepoClasses(req.access);
    if (params.classCodes) {
      const notRepo = params.classCodes.filter((c) => !REPO_CLASSES.includes(c));
      if (notRepo.length) {
        return res.status(400).json({
          success: false,
          message: `class_code: ${notRepo.join(", ")} — не класс РЕПО. Допустимые: ${REPO_CLASSES.join(", ")}`,
          error: "VALIDATION_ERROR",
        });
      }
      const foreign = params.classCodes.filter((c) => !classes.includes(c));
      if (foreign.length) return sendForbidden(res, req.access, "trade_class", foreign);
      classes = params.classCodes;
    }

    const { records, total } = await fetchRepoTradesPage({ ...params, classes });
    res.set("X-Total-Count", String(total));
    res.json(records);
  } catch (err) {
    if (err instanceof RepoTradesSchemaError) {
      return res.status(500).json({
        success: false,
        message: err.message,
        error: "SCHEMA_MISMATCH",
        missing: err.missing,
      });
    }
    next(err);
  }
}
