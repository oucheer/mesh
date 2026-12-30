import { buildApp } from "./app.js";
import { env } from "./env.js";

const app = await buildApp();
await app.listen({ port: env.port, host: "127.0.0.1" });
app.log.info({ port: env.port, env: env.appEnv }, "MESH API listening");
