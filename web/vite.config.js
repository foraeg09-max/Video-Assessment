import { defineConfig } from 'vite';
// base './' so the same build works at https://USER.github.io/REPO/ and on a custom domain.
export default defineConfig({ base: './', build: { outDir: 'dist', sourcemap: false, target: 'es2020' } });
