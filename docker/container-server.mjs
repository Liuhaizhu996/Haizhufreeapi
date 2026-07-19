import { createApp } from "../dist/server/server/app.js";
import { loadConfig } from "../dist/server/server/config.js";

// The normal entry point deliberately binds to loopback for local execution.
// Docker publishes this listener only on the host loopback address, so the
// container adapter listens on its network interface while retaining the
// application's Host and Origin validation.
const config = loadConfig();
const app = await createApp({ config });
const host = "0.0.0.0";

const server = app.listen(config.port, host, () => {
  process.stdout.write(`KeyScope container listening on http://${host}:${config.port}\n`);
});

let shuttingDown = false;
const shutdown = (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stdout.write(`KeyScope received ${signal}; shutting down\n`);
  server.close((error) => {
    if (error) {
      process.stderr.write(`KeyScope shutdown failed: ${error.message}\n`);
      process.exitCode = 1;
    }
    process.exit();
  });
  setTimeout(() => process.exit(1), 10_000).unref();
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
