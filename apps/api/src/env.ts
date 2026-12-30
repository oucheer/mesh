import { AppError } from "./errors.js";

const appEnv = process.env.APP_ENV ?? "development";

const jwtSecret =
  process.env.JWT_SECRET ??
  (appEnv === "development" ? "dev-only-secret-do-not-use-in-production" : undefined);

if (!jwtSecret) {
  throw new Error("JWT_SECRET must be set outside development.");
}

if (appEnv !== "development" && appEnv !== "production") {
  throw new Error(`Unsupported APP_ENV: ${appEnv}`);
}

export const env = {
  appEnv,
  isProduction: appEnv === "production",
  isDevelopment: appEnv === "development",
  port: Number(process.env.PORT ?? 8787),
  databaseUrl: process.env.DATABASE_URL ?? "file:./prisma/dev.db",
  jwtSecret,
  webOrigin: process.env.WEB_ORIGIN ?? "http://localhost:5173",
} as const;

export function assertDevOnly() {
  if (!env.isDevelopment) {
    throw new AppError(404, "VALIDATION_ERROR", "Not found");
  }
}
