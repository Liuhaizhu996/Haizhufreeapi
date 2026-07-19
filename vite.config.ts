import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const parsedApiPort = Number.parseInt(env.PORT || "8787", 10);
  const apiPort = Number.isInteger(parsedApiPort) && parsedApiPort > 0 && parsedApiPort <= 65_535
    ? parsedApiPort
    : 8787;

  return {
    plugins: [react()],
    build: {
      outDir: "dist/client",
      emptyOutDir: true,
    },
    server: {
      host: "127.0.0.1",
      port: 5173,
      proxy: {
        "/api": `http://127.0.0.1:${apiPort}`,
      },
    },
  };
});
