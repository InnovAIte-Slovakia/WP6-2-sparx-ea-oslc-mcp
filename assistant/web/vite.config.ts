import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// In development the API runs on :8000 (uvicorn); in the image nginx proxies /api the same way.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: { '/api': { target: process.env.ASSISTANT_API ?? 'http://localhost:8000', changeOrigin: false } },
  },
})
