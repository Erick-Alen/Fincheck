import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Use TypeScript's decorator metadata transform for the Nest application.
  esbuild: false,
  plugins: [
    {
      name: 'nest-test-typescript',
      enforce: 'pre',
      transform(source, id) {
        if (!id.endsWith('.ts') || id.includes('/node_modules/')) {
          return;
        }
        const { outputText, sourceMapText } = ts.transpileModule(source, {
          fileName: id,
          compilerOptions: {
            target: ts.ScriptTarget.ES2021,
            module: ts.ModuleKind.ESNext,
            experimentalDecorators: true,
            emitDecoratorMetadata: true,
            sourceMap: true,
          },
        });
        return { code: outputText, map: sourceMapText };
      },
    },
  ],
  resolve: {
    alias: { src: fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.spec.ts'],
    // The expense-chat rollback test installs a temporary constraint in the shared schema.
    fileParallelism: false,
  },
});
