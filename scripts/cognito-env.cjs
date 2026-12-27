// Keep the local staff setup separate from the AWS tunnel and browser tests.
process.loadEnvFile(".env.cognito.local");
const env = process.env;
if (env.AUTH_MODE !== "cognito" || env.APP_BASE_URL !== "http://localhost:3230" ||
    env.DATA_PACK !== "synthetic" || env.STORAGE_BACKEND !== "local" ||
    env.DATABASE_URL !== "file:./storage/development/orderflow.db" ||
    env.NOTIFIER !== "outbox" || env.QUEUE_URL || env.TICK_URL) {
  throw new Error("Check the local Cognito settings in .env.cognito.local and shell overrides.");
}
