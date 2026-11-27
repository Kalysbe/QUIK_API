// Настройки и константы эндпоинта GET /api/repo-trades (части сделок РЕПО для ЦД).
// Значения передаются в SQL параметрами — в тексте запросов они не захардкожены.
import dotenv from "dotenv";
dotenv.config();

function listFromEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw || !raw.trim()) return fallback;
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

/** Классы адресного РЕПО, по которым выдаются части сделок. */
export const REPO_CLASSES = listFromEnv("REPO_CLASSES", ["QRREPOM_BND"]);

/**
 * Коды расчётов, при которых первая часть исполняется в дату сделки без подтверждения
 * (строки первой части в UsTrades нет).
 */
export const PART1_SETTLED_ON_TRADE_DATE_CODES = listFromEnv("PART1_SETTLED_ON_TRADE_DATE_CODES", ["T0"]);

/** "Trades"."Kind" первой части адресного РЕПО. */
export const KIND_PART1 = "Адресная сделка первой части РЕПО";

/**
 * "UsTrades"."Type" — сейчас varchar с русской локализацией.
 * Если экспорт перейдёт на числовой тип: 1 = первая часть РЕПО, 2 = вторая часть РЕПО
 * (8/9 и 11/12 — то же для РЕПО с ЦК).
 */
export const TYPE_PART1 = "Первая часть сделки РЕПО";
export const TYPE_PART2 = "Вторая часть сделки РЕПО";

/* ---------- "UsTrades"."DealState" ---------- */
export const DEALSTATE_SETTLED = "Исполнена";
export const DEALSTATE_CANCELLED = "Отменена пользователем";
// 'Отказ' — отказ только одной стороны: обязательство остаётся, это ожидание, а не отмена.
export const DEALSTATE_PENDING = ["Не исполнена", "Включена в отчет", "Отказ"];

/* ---------- Статус для ЦД (cd_status) ---------- */
export const CD_STATUS = {
  PART1_SETTLED: "PART1_SETTLED",
  PENDING: "PENDING",
  PART2_SETTLED: "PART2_SETTLED",
  PART2_CANCELLED: "PART2_CANCELLED",
};

/** Значения параметра status → cd_status. */
export const STATUS_PARAM = {
  part1_settled: CD_STATUS.PART1_SETTLED,
  pending: CD_STATUS.PENDING,
  part2_settled: CD_STATUS.PART2_SETTLED,
  part2_cancelled: CD_STATUS.PART2_CANCELLED,
};

/** part1_settled_by — каким условием подтверждено исполнение первой части. */
export const PART1_SETTLED_BY = {
  T0: "T0", // (A) код расчётов T0 — исполняется в день сделки
  USTRADES: "USTRADES", // (B) последняя строка первой части в UsTrades — 'Исполнена'
  PART2_EXISTS: "PART2_EXISTS", // (C) по сделке есть вторая часть в UsTrades
};

/** Часовой пояс, в котором считается «сегодня» для is_overdue (как у cron-задач и /health). */
export const REPO_TIMEZONE = process.env.REPO_TIMEZONE || "Asia/Bishkek";

/** Постраничная выдача. */
export const DEFAULT_LIMIT = 1000;
export const MAX_LIMIT = 5000;
