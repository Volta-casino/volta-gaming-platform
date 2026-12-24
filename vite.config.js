import { defineConfig } from 'vite';

export default defineConfig({
  server: { host: true, allowedHosts: true },
  build: { rolldownOptions: { input: { lobby: 'index.html', operations: 'admin/index.html' } } },
});
