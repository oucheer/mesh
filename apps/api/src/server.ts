import { buildApp } from "./app.js";
import { env } from "./env.js";
import { processExportJobs } from "./services/export-jobs.js";
import { runRetention } from "./services/retention.js";
import { processDueWebhookDeliveries } from "./services/webhook.js";

const app = await buildApp();
await app.listen({ port: env.port, host: "127.0.0.1" });
app.log.info({ port: env.port, env: env.appEnv }, "MESH API listening");

// 进程内维护任务：导出队列恢复、Webhook 到期重试、数据保留清理（单进程部署，见 ADR-007）。
void processExportJobs().catch(() => undefined);
void processDueWebhookDeliveries().catch(() => undefined);
const webhookTimer = setInterval(() => {
  void processDueWebhookDeliveries().catch(() => undefined);
}, 15_000);
webhookTimer.unref();
const retentionTimer = setInterval(() => {
  void runRetention().catch(() => undefined);
}, 6 * 60 * 60 * 1000);
retentionTimer.unref();
const startupRetention = setTimeout(() => {
  void runRetention().catch(() => undefined);
}, 30_000);
startupRetention.unref();
