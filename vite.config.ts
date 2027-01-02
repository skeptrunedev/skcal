import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  plugins: [
    react(),
    cloudflare(),
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: false, // we register manually in main.tsx to add update polling
      workbox: {
        clientsClaim: true,
        skipWaiting: true,
        cleanupOutdatedCaches: true,
        // Never precache HTML: the precache route maps / to index.html even
        // when the navigation fallback is denied. An old shell can outlive
        // its hashed assets across a deploy and leave the page blank.
        // Keep hashed assets cached, but fetch the shell from the Worker,
        // which serves HTML with no-cache.
        globIgnores: ["**/*.html"],
        navigateFallback: null,
      },
      manifest: {
        name: "skcal",
        short_name: "skcal",
        description: "Calorie + body-composition tracker for developers and AI power users",
        theme_color: "#0B0B0C",
        background_color: "#0B0B0C",
        display: "standalone",
        start_url: "/",
        icons: [
          { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
        ],
      },
    }),
  ],
  build: {
    // Never emit modulepreload links for lazy view/chat chunks into the shell
    // HTML. Today/SignIn must not fetch @assistant-ui (or Train/Coach/modals)
    // until the user actually opens them.
    modulePreload: {
      resolveDependencies(_filename, deps, { hostType }) {
        if (hostType !== "html") return deps;
        return deps.filter(
          (dep) =>
            !/^(?:assistant-ui|Coach|Train|McpInstall|ApiKeys|LinkedNumbers|MealAnalyzer|check|copy)-/.test(dep.split("/").pop() ?? dep),
        );
      },
    },
    rollupOptions: {
      output: {
        manualChunks(id) {
          // Keep React in its own chunk: an explicit manual chunk pulls its
          // unassigned dependencies into itself, which previously dragged
          // React into the lazy assistant-ui chunk and made the shell import
          // it eagerly.
          if (
            id.includes("/node_modules/react/") ||
            id.includes("/node_modules/react-dom/") ||
            id.includes("/node_modules/scheduler/")
          )
            return "react";
          // Keep the chat runtime out of the shell chunk so Today/SignIn never
          // download @assistant-ui on first paint; it loads with Coach.
          if (id.includes("/node_modules/@assistant-ui/")) return "assistant-ui";
        },
      },
    },
  },
});
