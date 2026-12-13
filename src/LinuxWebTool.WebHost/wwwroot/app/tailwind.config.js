// Tailwind（本地 vendor/tailwind.js）配置：内网零外网依赖。
// 颜色一律映射到 design-system 的语义令牌（rgb 三元组 + <alpha-value>），
// 业务代码只允许使用下列语义名，禁止直接使用 Tailwind 默认调色板。
// 命名：bg-surface-* / text-fg-* / border-line-* / bg-action / text-success ...
window.tailwind = window.tailwind || {};
window.tailwind.config = {
  theme: {
    extend: {
      colors: {
        surface: {
          0: 'rgb(var(--surface-0-rgb) / <alpha-value>)',
          1: 'rgb(var(--surface-1-rgb) / <alpha-value>)',
          2: 'rgb(var(--surface-2-rgb) / <alpha-value>)',
          3: 'rgb(var(--surface-3-rgb) / <alpha-value>)',
          4: 'rgb(var(--surface-4-rgb) / <alpha-value>)',
          sunken: 'rgb(var(--sunken-rgb) / <alpha-value>)',
        },
        line: {
          subtle: 'rgb(var(--border-subtle-rgb) / <alpha-value>)',
          DEFAULT: 'rgb(var(--border-default-rgb) / <alpha-value>)',
          default: 'rgb(var(--border-default-rgb) / <alpha-value>)',
          strong: 'rgb(var(--border-strong-rgb) / <alpha-value>)',
          control: 'rgb(var(--border-control-rgb) / <alpha-value>)',
        },
        fg: {
          primary: 'rgb(var(--text-primary-rgb) / <alpha-value>)',
          secondary: 'rgb(var(--text-secondary-rgb) / <alpha-value>)',
          muted: 'rgb(var(--text-muted-rgb) / <alpha-value>)',
          disabled: 'rgb(var(--text-disabled-rgb) / <alpha-value>)',
          inverse: 'rgb(var(--text-inverse-rgb) / <alpha-value>)',
        },
        action: { DEFAULT: 'rgb(var(--action-rgb) / <alpha-value>)',
          hover: 'rgb(var(--action-hover-rgb) / <alpha-value>)',
          active: 'rgb(var(--action-active-rgb) / <alpha-value>)',
          soft: 'rgb(var(--action-soft-rgb) / <alpha-value>)',
          focus: 'rgb(var(--action-focus-rgb) / <alpha-value>)',
          on: 'rgb(var(--on-action-rgb) / <alpha-value>)',
        },
        accent: { DEFAULT: 'rgb(var(--accent-rgb) / <alpha-value>)',
          soft: 'rgb(var(--accent-soft-rgb) / <alpha-value>)',
        },
        success: { DEFAULT: 'rgb(var(--success-rgb) / <alpha-value>)',
          solid: 'rgb(var(--success-solid-rgb) / <alpha-value>)',
          surface: 'rgb(var(--success-surface-rgb) / <alpha-value>)',
        },
        warning: { DEFAULT: 'rgb(var(--warning-rgb) / <alpha-value>)',
          solid: 'rgb(var(--warning-solid-rgb) / <alpha-value>)',
          surface: 'rgb(var(--warning-surface-rgb) / <alpha-value>)',
        },
        danger: { DEFAULT: 'rgb(var(--danger-rgb) / <alpha-value>)',
          solid: 'rgb(var(--danger-solid-rgb) / <alpha-value>)',
          surface: 'rgb(var(--danger-surface-rgb) / <alpha-value>)',
        },
        info: { DEFAULT: 'rgb(var(--info-rgb) / <alpha-value>)',
          solid: 'rgb(var(--info-solid-rgb) / <alpha-value>)',
          surface: 'rgb(var(--info-surface-rgb) / <alpha-value>)',
        },
        // 模态/抽屉遮罩：必须随主题变化（暗色近纯黑，亮色为冷灰压暗），
        // 因此只能读 --overlay-scrim*，禁止 bg-black/*。
        scrim: { DEFAULT: 'var(--overlay-scrim)',
          strong: 'var(--overlay-scrim-strong)',
        },
      },
      fontFamily: {
        display: ['"Segoe UI"', 'Inter', 'system-ui', 'sans-serif'],
        sans: ['"Segoe UI"', '"PingFang SC"', '"Microsoft YaHei"', 'system-ui', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'Consolas', '"Courier New"', 'monospace'],
      },
    },
  },
};
