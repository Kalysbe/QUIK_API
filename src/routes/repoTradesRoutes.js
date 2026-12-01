import express from "express";
import { getRepoTrades } from "../controllers/repoTradesController.js";
import { requireDepositoryOrAdmin } from "../middleware/depositoryAuth.js";

const router = express.Router();

/**
 * @swagger
 * tags:
 *   name: RepoTrades
 *   description: Части сделок РЕПО для Центрального депозитария (Trades + UsTrades)
 */

/**
 * @swagger
 * /api/repo-trades:
 *   get:
 *     summary: Части сделок РЕПО для ЦД со статусом cd_status
 *     tags: [RepoTrades]
 *     security:
 *       - ApiKeyAuth: []
 *     description: |
 *       Одна запись = одна часть сделки РЕПО по одной стороне; по сделке максимум 4 записи (2 стороны × 2 части).
 *       У обеих частей одинаковый набор полей. Возвращаются только классы, закреплённые за вашим депозитарием
 *       (сейчас QRREPOM_BND).
 *
 *       **Статус для ЦД (`cd_status`):**
 *       - `PART1_SETTLED` — исполнена первая часть: **провести первую часть**. Неисполненные первые части
 *         (S0: 'Не исполнена', 'Включена в отчет', 'Отказ', 'Отменена пользователем') не выдаются никогда.
 *       - `PENDING` — вторая часть: 'Не исполнена', 'Включена в отчет' или 'Отказ' (отказ одной стороны —
 *         обязательство остаётся). `is_overdue` = true — плановая дата прошла.
 *       - `PART2_SETTLED` — вторая часть 'Исполнена': **провести выкуп**. Вторую часть проводить ТОЛЬКО по этому
 *         статусу, а не по наступлению плановой даты.
 *       - `PART2_CANCELLED` — вторая часть 'Отменена пользователем': **снять обязательство без расчёта**.
 *
 *       Статус второй части считается по каждой стороне отдельно; исходное значение — в `source_deal_state`.
 *
 *       **Исполнение первой части (`part1_settled_by`):** `T0` — код расчётов T0, исполняется в день сделки;
 *       `USTRADES` — строка первой части в UsTrades 'Исполнена'; `PART2_EXISTS` — по сделке уже есть вторая часть.
 *
 *       **История UsTrades:** по каждому ключу (TradeNum, ClassCode, FirmId, Operation) берётся одна строка
 *       с максимальной `TradeDate`, более ранние игнорируются. Фильтра по текущей дате нет.
 *
 *       **Формат значений:** числа — строкой в точности как в БД (`"890243.84000000"`), без округления;
 *       дата — `YYYY-MM-DD`, дата-время — `YYYY-MM-DD HH:MM:SS` (без перевода часовых поясов); NULL → null.
 *
 *       **Поля записи** (условия сделки — цены, суммы, НКД и т.д. — из Trades; из UsTrades — статус, номер части,
 *       сторона, счета, отчёты, фактическое время):
 *
 *       | Поле | Часть 1 | Часть 2 |
 *       |---|---|---|
 *       | repo_trade_num | Trades.TradeNum | UsTrades.RepoTradeNum |
 *       | leg_num | Trades.TradeNum | UsTrades.TradeNum — номер части для исполнения |
 *       | operation, firm_id, account | Trades | UsTrades |
 *       | cp_account | Account строки контрагента в Trades | UsTrades.CPAccount |
 *       | client_code | Trades | UsTrades |
 *       | price | Trades.Price | Trades.Price2 |
 *       | accrued_int | Trades.Accruedint | Trades.Accruedint2 |
 *       | cash_amount | Trades.RepoValue | Trades.Repo2Value |
 *       | deal_date, deal_datetime | дата и время сделки (Trades) | те же |
 *       | planned_settle_date | дата сделки | дата сделки + RepoTerm календарных дней |
 *       | actual_settle_datetime | T0 — Trades.TradeDateTime; USTRADES — UsTradeSettleDateTime строки первой части; PART2_EXISTS — null | UsTradeSettleDateTime, только при PART2_SETTLED |
 *       | cancel_datetime | null | время отмены — только при PART2_CANCELLED, иначе null. Отмена срабатывает на встречном отчёте «Отказ от исполнения», поэтому берётся позднее NegReports.ReportDateTime из двух отчётов записи (ReportNum, CPReportNum). Если отчётов в NegReports нет — первая выгрузка UsTrades со статусом 'Отменена пользователем' (время 00:00:00) |
 *       | is_overdue | false | PENDING и planned_settle_date < сегодня (Asia/Bishkek) |
 *       | report_num, cp_report_num | null | UsTrades.ReportNum, CPReportNum |
 *       | source_deal_state | null | UsTrades.DealState |
 *       | part1_settled_by | T0 / USTRADES / PART2_EXISTS | null |
 *       | остальные (class_code, sec_code, settle_code, currency, qty, repo_rate, repo_term, repo_value, repo2_value, дисконты, block_securities, firm_name, cp_firm_id, cp_firm_name) | Trades | Trades |
 *
 *       Сортировка стабильная: repo_trade_num, part, firm_id, operation. Ответ — массив (пустой, если ничего нет);
 *       всего найдено (без limit/offset) — в заголовке `X-Total-Count`.
 *     parameters:
 *       - in: query
 *         name: status
 *         required: true
 *         description: |
 *           Один или несколько через запятую: `part1_settled`, `pending`, `part2_settled`, `part2_cancelled`.
 *         schema:
 *           type: string
 *           example: part1_settled,pending,part2_settled,part2_cancelled
 *       - in: query
 *         name: repo_trade_num
 *         description: Номер сделки РЕПО — все записи сделки (обе части, обе стороны). Можно несколько через запятую.
 *         schema: { type: string, example: "26112700000001" }
 *       - in: query
 *         name: date_from
 *         description: Дата с (YYYY-MM-DD, включительно); поле даты — см. date_field
 *         schema: { type: string, format: date, example: "2026-11-01" }
 *       - in: query
 *         name: date_to
 *         description: Дата по (YYYY-MM-DD, включительно)
 *         schema: { type: string, format: date, example: "2026-11-30" }
 *       - in: query
 *         name: date_field
 *         description: По какой дате фильтруют date_from/date_to — `deal` (дата сделки) или `settle` (planned_settle_date)
 *         schema: { type: string, enum: [deal, settle], default: deal }
 *       - in: query
 *         name: changed_since
 *         description: |
 *           YYYY-MM-DD или YYYY-MM-DD HH:MM:SS — записи, изменившиеся начиная с этого момента.
 *           Момент изменения: PART1_SETTLED — actual_settle_datetime (если неизвестно — время сделки);
 *           PENDING — deal_datetime; PART2_SETTLED — actual_settle_datetime;
 *           PART2_CANCELLED — cancel_datetime.
 *         schema: { type: string, example: "2026-11-27 00:00:00" }
 *       - in: query
 *         name: overdue
 *         description: true — только is_overdue = true; false — только is_overdue = false
 *         schema: { type: boolean }
 *       - in: query
 *         name: class_code
 *         description: Класс РЕПО (через запятую), только из закреплённых за вами
 *         schema: { type: string, example: QRREPOM_BND }
 *       - in: query
 *         name: sec_code
 *         description: Код бумаги (через запятую)
 *         schema: { type: string }
 *       - in: query
 *         name: firm_id
 *         description: Фирма стороны (через запятую)
 *         schema: { type: string }
 *       - in: query
 *         name: limit
 *         description: Записей на страницу (по умолчанию 1000, максимум 5000)
 *         schema: { type: integer, default: 1000, minimum: 1, maximum: 5000 }
 *       - in: query
 *         name: offset
 *         description: Сколько записей пропустить
 *         schema: { type: integer, default: 0, minimum: 0 }
 *     responses:
 *       200:
 *         description: Части сделок РЕПО
 *         headers:
 *           X-Total-Count:
 *             description: Всего записей по фильтрам (без limit/offset)
 *             schema: { type: integer }
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *                 additionalProperties: true
 *             example:
 *               - repo_trade_num: "26112700000001"
 *                 part: 2
 *                 cd_status: PENDING
 *                 leg_num: "26112700000003"
 *                 class_code: QRREPOM_BND
 *                 deal_date: "2026-11-27"
 *                 planned_settle_date: "2026-11-30"
 *                 actual_settle_datetime: null
 *                 cancel_datetime: null
 *                 is_overdue: false
 *                 operation: "Продажа"
 *                 firm_id: BAKAI2008
 *                 price: "87.77000000"
 *                 accrued_int: "22.30000000"
 *                 cash_amount: "900.04000000"
 *                 source_deal_state: "Не исполнена"
 *                 part1_settled_by: null
 *       400:
 *         description: Нет status, неизвестный статус или параметр, неверный формат даты/числа, class_code не РЕПО
 *       401:
 *         description: Не передан или неверный API-ключ
 *       403:
 *         description: class_code не закреплён за вашим депозитарием
 *       500:
 *         description: Ошибка сервера или в БД нет нужных колонок (error = SCHEMA_MISMATCH, список в missing)
 */
router.get("/", requireDepositoryOrAdmin, getRepoTrades);

export default router;
