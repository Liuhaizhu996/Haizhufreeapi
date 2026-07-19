import { createApp } from "./app.js";
import { loadConfig } from "./config.js";

try {
  process.loadEnvFile();
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
    const message = error instanceof Error ? error.message : "unknown error";
    process.stderr.write(`KeyScope could not load .env: ${message}\n`);
    process.exit(1);
  }
}

const config = loadConfig();
const app = await createApp({ config });
const host = "127.0.0.1";

app.listen(config.port, host, () => {
  process.stdout.write(`KeyScope API listening on http://${host}:${config.port}\n`);
});
