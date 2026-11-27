import express from "express";
import swaggerUi from "swagger-ui-express";
import swaggerSpec from "./config/swagger.js";
import instrumentsRoutes from "./routes/instrumentsRoutes.js";
import bondRoutes from "./routes/bondRoutes.js";
import firmRoutes from "./routes/firmRoutes.js";
import depoLimitRoutes from "./routes/depoLimitRoutes.js";
import moneyLimitRoutes from "./routes/moneyLimitRoutes.js";
import trdaccRoutes from "./routes/trdaccRoutes.js";
import classesRoutes from "./routes/classesRoutes.js";
import securitiesRoutes from "./routes/securitiesRoutes.js";
import tradeAccountsRoutes from "./routes/tradeAccountsRoutes.js";
import settleCodesRoutes from "./routes/settleCodesRoutes.js";
import tagsRoutes from "./routes/tagsRoutes.js";
import clientsRoutes from "./routes/clientsRoutes.js";
import schedulesRoutes from "./routes/schedulesRoutes.js";
import coreGroupsRoutes from "./routes/coreGroupsRoutes.js";
import calendarsRoutes from "./routes/calendarsRoutes.js";
import complexProductRoutes from "./routes/complexProductRoutes.js";
import brokersRoutes from "./routes/brokersRoutes.js";
import lastTradingDateTimeRoutes from "./routes/lastTradingDateTimeRoutes.js";
import priceLimitsRoutes from "./routes/priceLimitsRoutes.js";
import securityParamsRoutes from "./routes/securityParamsRoutes.js";
import tradeCreationRoutes from "./routes/tradeCreationRoutes.js";
import personsRoutes from "./routes/personsRoutes.js";
import couponsRoutes from "./routes/couponsRoutes.js";
import extraParamsRoutes from "./routes/extraParamsRoutes.js";
import auctionsRoutes from "./routes/auctionsRoutes.js";
import accruedIntRoutes from "./routes/accruedIntRoutes.js";
import faceValuesRoutes from "./routes/faceValuesRoutes.js";
import crossratesRoutes from "./routes/crossratesRoutes.js";
import currencyInfoRoutes from "./routes/currencyInfoRoutes.js";
import tradesRoutes from "./routes/tradesRoutes.js";
import usTradesRoutes from "./routes/usTradesRoutes.js";
import repoTradesRoutes from "./routes/repoTradesRoutes.js";
import ordersRoutes from "./routes/ordersRoutes.js";
import paramsRoutes from "./routes/paramsRoutes.js";
import logsRoutes from "./routes/logsRoutes.js";
import adminRoutes from "./routes/adminRoutes.js";
import apiKeyRoutes from "./routes/apiKeyRoutes.js";
import { requireAdmin } from "./middleware/depositoryAuth.js";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { requestLogger } from "./utils/logger.js";
import { ipWhitelistMiddleware } from "./middleware/ipWhitelist.js";
import { apiLoggerMiddleware } from "./middleware/apiLogger.js";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js";

const app = express();

// CORS — разрешаем запросы с любых origin (Swagger, фронтенд, другие ПК)
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Accept, X-Requested-With, X-API-Key");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

// Лимит размера тела запросов (по умолчанию 5mb, можно переопределить через переменную окружения JSON_BODY_LIMIT)
const JSON_BODY_LIMIT = "50mb";

// Парсинг JSON и urlencoded с увеличенным лимитом
app.use(express.json({ limit: JSON_BODY_LIMIT }));
app.use(express.urlencoded({ limit: JSON_BODY_LIMIT, extended: true }));

// Swagger JSON endpoint (должен быть самым первым, до любых middleware)
app.get("/api-docs.json", (req, res) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.json(swaggerSpec);
});

// Swagger UI (должен быть до middleware, устанавливающих Content-Type)
// Добавляем middleware для правильной установки Content-Type для HTML
app.use("/api-docs", (req, res, next) => {
  // Для HTML страниц Swagger UI устанавливаем правильный Content-Type
  if (req.path === "/api-docs" || req.path === "/api-docs/") {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
  }
  next();
});

app.use(
  "/api-docs",
  swaggerUi.serve,
  swaggerUi.setup(swaggerSpec, {
    customCss: `
      .swagger-ui .topbar { display: none }
    `,
    customSiteTitle: "QUIK Module API Documentation",
    swaggerOptions: {
      persistAuthorization: false,
      tryItOutEnabled: true,
    },
  })
);

// Админ-панель депозитариев (статическая страница; данные — через /api/admin с ключом администратора)
const adminPanelDir = join(dirname(fileURLToPath(import.meta.url)), "admin");
app.use("/admin", express.static(adminPanelDir, { index: "index.html" }));

// Установка заголовков (исключая Swagger UI и статические файлы)
app.use((req, res, next) => {
  // Не устанавливаем Content-Type для Swagger UI и статических файлов
  if (!req.path.startsWith("/api-docs") && !req.path.startsWith("/swagger-ui") && !req.path.startsWith("/admin")) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
  }
  next();
});

// Логирование запросов в файловый лог
app.use(requestLogger);

/**
 * @swagger
 * /health:
 *   get:
 *     summary: Health check endpoint
 *     tags: [Health]
 *     description: Проверка работоспособности сервера. Доступен без ключа и без проверки IP. Также доступен как /api/health
 *     responses:
 *       200:
 *         description: Сервер работает
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: ok
 *                 timestamp:
 *                   type: string
 *                   description: Время сервера (DD-MM-YYYY HH:mm:ss, Asia/Bishkek)
 *                   example: "17-11-2026 13:28:56"
 *                 timezone:
 *                   type: string
 *                   example: Asia/Bishkek
 *                 uptime:
 *                   type: string
 *                   description: Время работы с последнего запуска
 *                   example: "4 д 22 ч 52 мин 49 с"
 *                 uptime_seconds:
 *                   type: integer
 *                   example: 427969
 */
const HEALTH_TIMEZONE = "Asia/Bishkek";

function formatServerTime(date) {
  // en-GB даёт DD/MM/YYYY, HH:mm:ss — приводим к принятому в API DD-MM-YYYY
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: HEALTH_TIMEZONE,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value])
  );
  return `${parts.day}-${parts.month}-${parts.year} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function formatUptime(totalSeconds) {
  const s = Math.floor(totalSeconds);
  const units = [
    [Math.floor(s / 86400), "д"],
    [Math.floor((s % 86400) / 3600), "ч"],
    [Math.floor((s % 3600) / 60), "мин"],
    [s % 60, "с"],
  ];
  const first = units.findIndex(([v]) => v > 0);
  return first === -1 ? "0 с" : units.slice(first).map(([v, u]) => `${v} ${u}`).join(" ");
}

app.get(["/health", "/api/health"], (req, res) => {
  const body = {
    status: "ok",
    timestamp: formatServerTime(new Date()),
    timezone: HEALTH_TIMEZONE,
    uptime: formatUptime(process.uptime()),
    uptime_seconds: Math.floor(process.uptime()),
  };
  // С отступами — чтобы в браузере читалось без автоформатирования
  res.type("application/json").send(JSON.stringify(body, null, 2));
});


// Проверка IP адреса (только локальная сеть) - применяется ко всем остальным маршрутам
app.use(ipWhitelistMiddleware);

// Централизованное логирование всех API-вызовов в PostgreSQL
app.use(apiLoggerMiddleware);

// Маршруты
app.use("/api/instruments", instrumentsRoutes);
app.use("/api/instruments", instrumentsRoutes); // Alias for convenience
app.use("/api/bonds", bondRoutes);
app.use("/api/firms", firmRoutes);
app.use("/api/depolimits", depoLimitRoutes);
app.use("/api/moneylimits", moneyLimitRoutes);
app.use("/api/trdaccs", trdaccRoutes);
app.use("/api/classes", classesRoutes);
app.use("/api/securities", securitiesRoutes);
app.use("/api/trade-accounts", tradeAccountsRoutes);
app.use("/api/settle-codes", settleCodesRoutes);
app.use("/api/tags", tagsRoutes);
app.use("/api/clients", clientsRoutes);
app.use("/api/schedules", schedulesRoutes);
app.use("/api/core-groups", coreGroupsRoutes);
app.use("/api/calendars", calendarsRoutes);
app.use("/api/complex-product", complexProductRoutes);
app.use("/api/brokers", brokersRoutes);
app.use("/api/last-trading-date-time", lastTradingDateTimeRoutes);
app.use("/api/price-limits", priceLimitsRoutes);
app.use("/api/security-params", securityParamsRoutes);
app.use("/api/trade-creation", tradeCreationRoutes);
app.use("/api/persons", personsRoutes);
app.use("/api/coupons", couponsRoutes);
app.use("/api/extra-params", extraParamsRoutes);
app.use("/api/auctions", auctionsRoutes);
app.use("/api/accrued-int", accruedIntRoutes);
app.use("/api/face-values", faceValuesRoutes);
app.use("/api/crossrates", crossratesRoutes);
app.use("/api/currency-info", currencyInfoRoutes);
app.use("/api/trades", tradesRoutes);
app.use("/api/us-trades", usTradesRoutes);
app.use("/api/repo-trades", repoTradesRoutes);
app.use("/api/orders", ordersRoutes);
app.use("/api/params", paramsRoutes);
// Логи содержат тела запросов/ответов всех депозитариев — только для администратора
app.use("/api/logs", requireAdmin, logsRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/api-key", apiKeyRoutes);

// Обработка 404
app.use(notFoundHandler);

// Централизованная обработка ошибок (должен быть последним)
app.use(errorHandler);

export default app;
