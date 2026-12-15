import { defineConfig } from 'vite';

export default defineConfig({
  build: { rolldownOptions: { input: { lobby: 'index.html', operations: 'admin/index.html' } } },
});
