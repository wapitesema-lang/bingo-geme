import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';
import {VitePWA} from 'vite-plugin-pwa';

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: [
          'apple-touch-icon.png',
          'icon.svg',
          'pwa-192x192.png',
          'pwa-512x512.png',
          'pwa-maskable-512x512.png',
          'manager.webmanifest',
          'manager-icon.svg',
          'manager-apple-touch-icon.png',
          'manager-192x192.png',
          'manager-512x512.png',
          'manager-maskable-512x512.png',
          'cards.webmanifest',
          'cards-icon.svg',
          'cards-apple-touch-icon.png',
          'cards-192x192.png',
          'cards-512x512.png',
        ],
        manifest: {
          id: '/',
          name: 'SKY1 Bingo',
          short_name: 'SKY1',
          description: 'SKY1 Bingo game caller and cartela management desktop application.',
          theme_color: '#0b0d13',
          background_color: '#0b0d13',
          display: 'standalone',
          start_url: '/',
          scope: '/',
          icons: [
            {
              src: '/pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          skipWaiting: true,
          clientsClaim: true,
          cleanupOutdatedCaches: true,
          maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
          globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2,webmanifest}'],
          navigateFallbackDenylist: [/^\/api\//, /^\/manager/, /^\/m(\/|$)/, /^\/cards/],
          runtimeCaching: [
            {
              urlPattern: ({ url }) =>
                url.pathname === '/cards' || url.pathname.startsWith('/cards/'),
              handler: 'NetworkFirst',
              options: {
                cacheName: 'cards-shell-cache',
                matchOptions: {
                  ignoreSearch: true,
                },
                expiration: {
                  maxEntries: 5,
                  maxAgeSeconds: 60 * 60 * 24 * 7,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: ({ url }) => url.pathname.startsWith('/api/public/cards/'),
              handler: 'NetworkFirst',
              options: {
                cacheName: 'cards-data-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 14,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: ({ url }) =>
                url.pathname === '/manager' ||
                url.pathname.startsWith('/manager/') ||
                url.pathname === '/m' ||
                url.pathname.startsWith('/m/'),
              handler: 'NetworkFirst',
              options: {
                cacheName: 'manager-shell-cache',
                expiration: {
                  maxEntries: 5,
                  maxAgeSeconds: 60 * 60 * 24 * 7,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'google-fonts-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'gstatic-fonts-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
          ],
        },
        devOptions: {
          enabled: false,
          type: 'module',
        },
      }),
      {
        name: 'sky1-manager-html-manifest',
        transformIndexHtml: {
          order: 'post',
          handler(html, ctx) {
            const urlPath = ctx.originalUrl || ctx.path || '';
            if (urlPath.startsWith('/cards')) {
              let updatedCards = html
                .replace(/<title>.*?<\/title>/i, '<title>Sky1 cards</title>')
                .replace(/href="\/manifest\.webmanifest"/gi, 'href="/cards.webmanifest"')
                .replace(/href="\/apple-touch-icon\.png"/gi, 'href="/cards-apple-touch-icon.png"')
                .replace(/href="\/icon\.svg"/gi, 'href="/cards-icon.svg"')
                .replace(
                  /<meta name="apple-mobile-web-app-title" content="[^"]*"\s*\/?>/i,
                  '<meta name="apple-mobile-web-app-title" content="Sky1 cards" />'
                )
                .replace(
                  /<meta name="theme-color" content="[^"]*"\s*\/?>/i,
                  '<meta name="theme-color" content="#1c1c1c" />'
                )
                .replace(
                  /<meta property="og:title" content="[^"]*"\s*\/?>/i,
                  '<meta property="og:title" content="Sky1 cards" />'
                );
              if (!updatedCards.includes('/cards.webmanifest')) {
                updatedCards = updatedCards.replace(
                  /<\/head>/i,
                  '  <link rel="manifest" href="/cards.webmanifest" />\n  </head>'
                );
              }
              return updatedCards;
            }
            const isManagerPath =
              urlPath.startsWith('/manager') ||
              urlPath === '/m' ||
              urlPath.startsWith('/m/') ||
              urlPath.startsWith('/m?');
            if (!isManagerPath) {
              return html;
            }
            let updated = html
              .replace(/<title>.*?<\/title>/i, '<title>SKY1 Manager</title>')
              .replace(/href="\/manifest\.webmanifest"/gi, 'href="/manager.webmanifest"')
              .replace(/href="\/apple-touch-icon\.png"/gi, 'href="/manager-apple-touch-icon.png"')
              .replace(/href="\/icon\.svg"/gi, 'href="/manager-icon.svg"')
              .replace(
                /<meta name="apple-mobile-web-app-title" content="[^"]*"\s*\/?>/i,
                '<meta name="apple-mobile-web-app-title" content="SKY1 Manager" />'
              )
              .replace(
                /<meta name="theme-color" content="[^"]*"\s*\/?>/i,
                '<meta name="theme-color" content="#2563eb" />'
              )
              .replace(
                /<meta property="og:title" content="[^"]*"\s*\/?>/i,
                '<meta property="og:title" content="SKY1 Manager" />'
              );
            if (!updated.includes('/manager.webmanifest')) {
              updated = updated.replace(
                /<\/head>/i,
                '  <link rel="manifest" href="/manager.webmanifest" />\n  </head>'
              );
            }
            return updated;
          },
        },
      },
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    build: {
      sourcemap: false,
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
