import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  base: "./",
  define: {
    __REPOSITORY__: JSON.stringify(process.env.GITHUB_REPOSITORY ?? ""),
  },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 2000,
  },
  worker: {
    format: "es",
  },
  server: {
    fs: {
      allow: [".."],
    },
  },
});
