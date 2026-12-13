/** Inline SVG icons. 16px grid, currentColor, no external assets. */
import type { CSSProperties } from 'react';

interface Props {
  size?: number;
  style?: CSSProperties;
  className?: string;
}

export function Codicon({
  name,
  size = 16,
  className = '',
  title,
}: {
  name: string;
  size?: number;
  className?: string;
  title?: string;
}) {
  return (
    <span
      className={`codicon codicon-${name}${className ? ` ${className}` : ''}`}
      style={{ fontSize: size, lineHeight: 1 }}
      aria-hidden={!title}
      title={title}
    />
  );
}

const base = (size: number) => ({
  width: size,
  height: size,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.35,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
});

export const IconFiles = ({ size = 20 }: Props) => (
  <svg {...base(size)}>
    <path d="M2 2.5h5l1.5 1.5H14v9.5H2z" />
  </svg>
);

export const IconOutline = ({ size = 20 }: Props) => (
  <svg {...base(size)}>
    <path d="M3 3h13M3 8h13M3 13h13" />
    <circle cx="1.6" cy="3" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="1.6" cy="8" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="1.6" cy="13" r="0.9" fill="currentColor" stroke="none" />
  </svg>
);

export const IconSearch = ({ size = 20 }: Props) => (
  <svg {...base(size)}>
    <circle cx="7" cy="7" r="4.5" />
    <path d="M10.5 10.5 14 14" />
  </svg>
);

export const IconRun = ({ size = 14 }: Props) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor">
    <path d="M4 2.6v10.8a.6.6 0 0 0 .92.5l8.2-5.4a.6.6 0 0 0 0-1L4.92 2.1A.6.6 0 0 0 4 2.6z" />
  </svg>
);

export const IconStop = ({ size = 14 }: Props) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor">
    <rect x="3.5" y="3.5" width="9" height="9" rx="1.2" />
  </svg>
);

export const IconBug = ({ size = 14 }: Props) => (
  <svg {...base(size)}>
    <path d="M5 6a3 3 0 0 1 6 0v4a3 3 0 0 1-6 0z" />
    <path d="M5 7.5H2.5M11 7.5h2.5M5 10.5H3M11 10.5h2M6 3 4.5 1.8M10 3l1.5-1.2" />
  </svg>
);

export const IconHammer = ({ size = 14 }: Props) => (
  <svg {...base(size)}>
    <path d="M9.2 2.2 13 6l-1.6 1.6-1-1-4.9 4.9-1.7-1.7 4.9-4.9-1-1z" />
    <path d="M3.4 12.6 2 14" />
  </svg>
);

export const IconPackage = ({ size = 14 }: Props) => (
  <svg {...base(size)}>
    <path d="M8 1.8 14 5v6L8 14.2 2 11V5z" />
    <path d="M2 5l6 3.2L14 5M8 8.2V14.2" />
  </svg>
);

export const IconRefresh = ({ size = 14 }: Props) => (
  <svg {...base(size)}>
    <path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.7" />
    <path d="M13.4 2.2v3.2h-3.2" />
  </svg>
);

export const IconClose = ({ size = 12 }: Props) => (
  <svg {...base(size)}>
    <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
  </svg>
);

export const IconChevron = ({ size = 12 }: Props) => (
  <svg {...base(size)}>
    <path d="M6 3.5 10.5 8 6 12.5" />
  </svg>
);

export const IconNewFile = ({ size = 14 }: Props) => (
  <svg {...base(size)}>
    <path d="M9 1.8H4v12.4h8V4.8z" />
    <path d="M9 1.8V4.8h3M8 8v4M6 10h4" />
  </svg>
);

export const IconNewFolder = ({ size = 14 }: Props) => (
  <svg {...base(size)}>
    <path d="M1.8 3.5h4.4l1.4 1.4h6.6v7.6H1.8z" />
    <path d="M8 7.6v3.2M6.4 9.2h3.2" />
  </svg>
);

export const IconPanel = ({ size = 14 }: Props) => (
  <svg {...base(size)}>
    <rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1" />
    <path d="M1.8 9.6h12.4" />
  </svg>
);

/** Copilot-style sparkle for the AI chat toggle (VS Code's chat glyph). */
export const IconSparkle = ({ size = 14 }: Props) => (
  <svg {...base(size)}>
    <path d="M8 1.6c.5 2.9 1.7 4.1 4.6 4.6-2.9.5-4.1 1.7-4.6 4.6-.5-2.9-1.7-4.1-4.6-4.6 2.9-.5 4.1-1.7 4.6-4.6z" />
    <path d="M12.6 9.9c.25 1.45.85 2.05 2.3 2.3-1.45.25-2.05.85-2.3 2.3-.25-1.45-.85-2.05-2.3-2.3 1.45-.25 2.05-.85 2.3-2.3z" />
  </svg>
);

export const IconPlus = ({ size = 14 }: Props) => (
  <svg {...base(size)}>
    <path d="M8 3.2v9.6M3.2 8h9.6" />
  </svg>
);

export const IconCircleOff = ({ size = 14 }: Props) => (
  <svg {...base(size)}>
    <circle cx="8" cy="8" r="5.6" />
    <path d="M4.2 11.8L11.8 4.2" />
  </svg>
);

export const IconSplit = ({ size = 14 }: Props) => (
  <svg {...base(size)}>
    <rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1" />
    <path d="M8 2.8v10.4" />
  </svg>
);

export const IconTerminal = ({ size = 14 }: Props) => (
  <svg {...base(size)}>
    <rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1" />
    <path d="M4.4 6.4 6.6 8.4l-2.2 2M8.4 10.8h3.2" />
  </svg>
);

export const IconError = ({ size = 14 }: Props) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor">
    <path d="M8 1.4 15 14H1z" opacity="0.18" />
    <path
      d="M8 2.6 13.8 13H2.2z"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinejoin="round"
    />
    <path d="M8 6v3.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    <circle cx="8" cy="11.2" r="0.75" fill="currentColor" />
  </svg>
);

export const IconWarning = ({ size = 14 }: Props) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor">
    <path d="M8 1.4 15 14H1z" opacity="0.18" />
    <path
      d="M8 2.6 13.8 13H2.2z"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinejoin="round"
    />
    <path d="M8 6v3.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    <circle cx="8" cy="11.2" r="0.75" fill="currentColor" />
  </svg>
);

export const IconInfo = ({ size = 14 }: Props) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor">
    <circle cx="8" cy="8" r="6.2" strokeWidth="1.3" />
    <path d="M8 7v4" strokeWidth="1.5" strokeLinecap="round" />
    <circle cx="8" cy="4.9" r="0.8" fill="currentColor" stroke="none" />
  </svg>
);

export const IconFileCode = ({ size = 14 }: Props) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
    <path d="M9 1.8H4v12.4h8V4.8z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
    <path d="M9 1.8V4.8h3" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
    <path d="M6.4 8 5 9.4l1.4 1.4M9.6 8 11 9.4l-1.4 1.4" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

export const IconFolder = ({ size = 14, open }: Props & { open?: boolean }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2">
    {open ? (
      <path d="M1.5 4h4.3l1.3 1.3h6.4l-1.3 7.2H1.5z" strokeLinejoin="round" />
    ) : (
      <path d="M1.5 3.5h4.3l1.3 1.3h6.4v8.2H1.5z" strokeLinejoin="round" />
    )}
  </svg>
);

export const IconLogo = ({ size = 18 }: Props) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
    <path
      d="M12 2.4 20.4 7v10L12 21.6 3.6 17V7z"
      stroke="var(--accent)"
      strokeWidth="1.5"
      strokeLinejoin="round"
    />
    <path d="M12 7.2 16.4 9.6v4.8L12 16.8 7.6 14.4V9.6z" fill="var(--accent)" opacity="0.22" />
    <path d="M12 2.4v4.8M20.4 7l-4 2.6M3.6 7l4 2.6" stroke="var(--accent)" strokeWidth="1.2" />
  </svg>
);

export const IconSidebar = ({ size = 14 }: Props) => (
  <svg {...base(size)}>
    <rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1" />
    <path d="M5.8 2.8v10.4" />
  </svg>
);

export const IconMaximize = ({ size = 13 }: Props) => (
  <svg {...base(size)}>
    <path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9.2 6.8M2.5 13.5l4.3-4.3" />
  </svg>
);

export const IconRestore = ({ size = 13 }: Props) => (
  <svg {...base(size)}>
    <path d="M13.5 6.5h-4v-4M2.5 9.5h4v4M9.5 6.5 13.5 2.5M6.5 9.5l-4 4" />
  </svg>
);

export const IconSend = ({ size = 13 }: Props) => (
  <svg {...base(size)}>
    <path d="M13.8 8 2.4 2.8l2.4 5.2-2.4 5.2z" />
    <path d="M4.8 8h5.2" />
  </svg>
);

/** Account glyph — the "You" avatar in chat, matching VS Code's person icon. */
export const IconUser = ({ size = 13 }: Props) => (
  <svg {...base(size)}>
    <circle cx="8" cy="5.2" r="2.7" />
    <path d="M2.6 13.6c.9-2.4 3-3.6 5.4-3.6s4.5 1.2 5.4 3.6" />
  </svg>
);

/** Pencil — rename a conversation in place. */
export const IconPencil = ({ size = 12 }: Props) => (
  <svg {...base(size)}>
    <path d="M11.2 2.6 13.4 4.8 5.6 12.6 2.8 13.2l.6-2.8z" />
    <path d="M9.8 4 12 6.2" />
  </svg>
);

/** Trash — delete a conversation (undoable). */
export const IconTrash = ({ size = 12 }: Props) => (
  <svg {...base(size)}>
    <path d="M3.2 4.4h9.6" />
    <path d="M6.4 4.4V3.2h3.2v1.2" />
    <path d="M4.6 4.4l.6 8.4h5.6l.6-8.4" />
    <path d="M6.8 6.8v3.6M9.2 6.8v3.6" />
  </svg>
);

export const IconBigLogo = ({ size = 68 }: Props) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
    <path
      d="M12 2.4 20.4 7v10L12 21.6 3.6 17V7z"
      stroke="var(--fg-tertiary)"
      strokeWidth="0.7"
      strokeLinejoin="round"
    />
    <path d="M12 7.2 16.4 9.6v4.8L12 16.8 7.6 14.4V9.6z" fill="var(--fg-tertiary)" opacity="0.12" />
    <path
      d="M12 2.4v4.8M20.4 7l-4 2.6M3.6 7l4 2.6M12 16.8v4.8M7.6 14.4 3.6 17M16.4 14.4l4 2.6"
      stroke="var(--fg-tertiary)"
      strokeWidth="0.55"
    />
  </svg>
);
