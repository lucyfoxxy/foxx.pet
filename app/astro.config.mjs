// astro.config.mjs
import { defineConfig } from 'astro/config';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';
import goatcounterInline from './integrations/goatcounter-inline.js';

export default defineConfig({
  server: { host: "127.0.0.1", port: 4321, allowedHosts: ["dev.foxx.pet"] },
  vite: {
    server: {
      allowedHosts: ["dev.foxx.pet"],
      hmr: { 
        host: 'dev.foxx.pet', 
        protocol: 'wss', 
        clientPort: 443, 
        usePolling: true,  
        interval: 150,
        awaitWriteFinish: {    // verhindert halbfertige Reads
          stabilityThreshold: 250, // warte 250 ms nach letztem Write-Event
          pollInterval: 50
        }               
      }
    },
    build: {
      assetsInlineLimit: 0
    },             
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
        '@StaticPages': fileURLToPath(new URL('./src/components/StaticPages', import.meta.url)),
        '@Styles': fileURLToPath(new URL('./src/styles', import.meta.url)),
        '@Content': fileURLToPath(new URL('./src/content', import.meta.url)),
        '@Assets': fileURLToPath(new URL('./src/assets', import.meta.url)),
        '@Scripts': fileURLToPath(new URL('./src/scripts', import.meta.url)),
        '@Templates': fileURLToPath(new URL('./src/components/Templates', import.meta.url)),
        '@Views': fileURLToPath(new URL('./src/components/Views', import.meta.url)),
        '@utils': fileURLToPath(new URL('./src/components/utils', import.meta.url)),
        '@Frontend': fileURLToPath(new URL('./src/components/frontend.ts', import.meta.url)),
      }
    }
  },
  /*integrations: [
    goatcounterInline({
      endpoint: process.env.GOATCOUNTER_ENDPOINT || "https://stats.foxx.pet/count",
      enabled: process.env.GOATCOUNTER_ENABLED || false,
      fallbackPath: process.env.GOATCOUNTER_FALLBACK || "/var/www/shared/goatcounter/count.js",
    }),
  ],*/
});
