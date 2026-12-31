import { loadEnv } from 'vite'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react-swc'
import path from 'node:path'
import { buildFrontendCsp } from './csp'

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiUrl = env.VITE_API_URL || process.env.VITE_API_URL

  return {
    plugins: [
      react(),
      {
        name: 'fincheck-production-csp-meta',
        apply: 'build',
        transformIndexHtml() {
          return [
            {
              tag: 'meta',
              attrs: {
                'http-equiv': 'Content-Security-Policy',
                content: buildFrontendCsp({ isDev: false, apiUrl, forMeta: true }),
              },
              injectTo: 'head-prepend',
            },
          ]
        },
      },
    ],
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
      exclude: ['**/node_modules/**', '**/dist/**', 'e2e/**'],
    },
    server: {
      open: false,
      port: 3000,
      headers: {
        'Content-Security-Policy': buildFrontendCsp({ isDev: true, apiUrl, forMeta: false }),
      },
    },
    preview: {
      headers: {
        'Content-Security-Policy': buildFrontendCsp({ isDev: false, apiUrl, forMeta: false }),
      },
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, 'src'),
        '@app': path.resolve(__dirname, 'src', 'app'),
        '@pages': path.resolve(__dirname, 'src', 'pages'),
        '@components': path.resolve(__dirname, 'src', 'components'),
      },
    },
  }
})
