import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Plugin } from "vite";

export function excalidrawFonts(): Plugin {
  const require = createRequire(import.meta.url);
  const directory = join(dirname(require.resolve("@excalidraw/excalidraw")), "fonts");
  const fonts = new Map(readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => {
      const file = join(entry.parentPath, entry.name);
      return [`excalidraw/fonts/${file.slice(directory.length + 1).replaceAll("\\", "/")}`, file];
    }));
  return {
    name: "paperclip-excalidraw-fonts",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url?.split("?")[0]?.replace(/^\//, "");
        const file = url && fonts.get(url);
        if (!file) return next();
        if (file.endsWith(".woff2")) res.setHeader("Content-Type", "font/woff2");
        res.end(readFileSync(file));
      });
    },
    generateBundle() {
      for (const [fileName, file] of fonts) {
        this.emitFile({ type: "asset", fileName, source: readFileSync(file) });
      }
    },
  };
}
