/**
 * Monaco 编辑器主题（运行时 canvas/DOM 主题）。
 *
 * 为什么是裸 Hex：Monaco 的 `defineTheme` 只接受具体颜色字符串，
 * 传入 `var(--x)` 不会被解析。属于设计文档 §10.3 的「受控例外」，
 * 集中在本文件维护，业务视图不得内联色值。
 *
 * 取值对齐设计系统暗色表面：
 *   editor.background          ≈ surface-1  #0e1621 的编辑器专用加深版本
 *   editor.foreground          ≈ text-primary
 *   editorLineNumber           ≈ text-muted
 *   editorCursor / activeLine  ≈ action
 */
export const MONACO_THEME_NAME = 'lwt-dark';

export const MONACO_THEME_COLORS = {
  'editor.background': '#0a1220',
  'editor.foreground': '#e2e8f0',
  'editorLineNumber.foreground': '#475569',
  'editorLineNumber.activeForeground': '#38bdf8',
  'editor.selectionBackground': '#155e75',
  'editor.lineHighlightBackground': '#0f172a',
  'editorCursor.foreground': '#38bdf8',
  'editorIndentGuide.background1': '#1e293b',
};

/** 注册主题到 Monaco 实例（幂等，可重复调用）。 */
export function defineMonacoTheme(monaco) {
  monaco.editor.defineTheme(MONACO_THEME_NAME, {
    base: 'vs-dark',
    inherit: true,
    rules: [],
    colors: MONACO_THEME_COLORS,
  });
}
