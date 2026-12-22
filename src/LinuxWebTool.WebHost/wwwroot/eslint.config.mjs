// 前端 ESLint 平面配置（配合 frontend-gate.cjs 的架构规则，负责语言质量）
import js from '@eslint/js';
import globals from 'globals';

export default [
  {
    files: ['app/**/*.js'],
    ignores: ['app/vendor/**'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.browser },
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-var': 'error',
      'prefer-const': 'warn',
      eqeqeq: ['error', 'smart'],
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      'no-restricted-properties': [
        'error',
        ...['get', 'post', 'put', 'delete', 'patch'].map((property) => ({
          object: 'http',
          property,
          message: `禁止 axios 风格调用 http.${property}（api/client.js 的 http 是函数导出）；请改用 http(url, { method, body }) 或 httpGet/httpPost，返回值为 { ok, data, status, message } 信封。`,
        })),
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.property.name='replace'][arguments.0.value='T'][arguments.1.value=' ']",
          message: "禁止直接对 ISO/UTC 时间字符串做 .replace('T', ' ')，请复用 app/utils/format.js 的 formatTime()。",
        },
      ],
    },
  },
];
