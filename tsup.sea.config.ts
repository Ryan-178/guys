import { defineConfig } from 'tsup';

/**
 * 打包成单文件用的构建配置。
 *
 * 和 `tsup.config.ts` 的区别：
 * - CJS —— Node SEA 的 main 只吃 CommonJS；
 * - 全部依赖内联（`noExternal`）—— 单文件里没有 node_modules 可读；
 * - 不生成 sourcemap —— 嵌进二进制里只会白占体积。
 */
export default defineConfig({
  entry: { guys: 'src/index.ts' },
  format: ['cjs'],
  target: 'node20',
  platform: 'node',
  outDir: 'build/sea',
  clean: true,
  sourcemap: false,
  splitting: false,
  noExternal: [/.*/],
  outExtension: () => ({ js: '.cjs' }),
});
