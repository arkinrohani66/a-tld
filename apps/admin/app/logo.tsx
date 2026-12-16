/**
 * The platform logo.
 *
 * The artwork is a square navy tile: the metal letters TLD with a truck, a
 * location pin and an arrow, captioned «ترابری لجستیک دیجیتال». It is drawn
 * here as an inline SVG component so the panel needs no binary asset and the
 * mark stays crisp at any size. The palette mirrors the artwork: navy glass,
 * cyan for the route, warm amber for the moving parts.
 */

export interface TldLogoProps {
  size?: number;
  /** The caption under the letters; hidden below 64px because it turns unreadable. */
  withCaption?: boolean;
}

export function TldLogo({ size = 96, withCaption = true }: TldLogoProps) {
  const caption = withCaption && size >= 64;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 96 96"
      role="img"
      aria-label="TLD — ترابری لجستیک دیجیتال"
      style={{ display: 'block' }}
    >
      <defs>
        <linearGradient id="tld-tile" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#243247" />
          <stop offset="1" stopColor="#0e1725" />
        </linearGradient>
        <linearGradient id="tld-t" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#e8eef5" />
          <stop offset="1" stopColor="#8fa2b8" />
        </linearGradient>
        <linearGradient id="tld-l" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#7fe3f7" />
          <stop offset="1" stopColor="#2b9fd9" />
        </linearGradient>
        <linearGradient id="tld-d" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffd9a0" />
          <stop offset="1" stopColor="#e08c3a" />
        </linearGradient>
      </defs>

      {/* The rounded navy tile, with a thin metal rim. */}
      <rect x="2" y="2" width="92" height="92" rx="18" fill="url(#tld-tile)" stroke="#8ea3ba" strokeWidth="1.5" />

      {/* The truck, top right: one box trailer and a cab. */}
      <g fill="#c7d3e0">
        <rect x="46" y="13" width="24" height="9" rx="1.5" />
        <path d="M70 16h6l4 4v3H70z" />
        <circle cx="51" cy="24" r="1.8" />
        <circle cx="58" cy="24" r="1.8" />
        <circle cx="74" cy="24" r="1.8" />
      </g>

      {/* Speed lines before the truck. */}
      <g stroke="#e08c3a" strokeWidth="1.6" strokeLinecap="round">
        <line x1="28" y1="15" x2="43" y2="15" />
        <line x1="33" y1="19" x2="43" y2="19" />
      </g>

      {/* T L D */}
      <text x="13" y="62" fontSize="34" fontWeight="800" fill="url(#tld-t)" fontFamily="Arial, sans-serif">T</text>
      <text x="39" y="62" fontSize="34" fontWeight="800" fill="url(#tld-l)" fontFamily="Arial, sans-serif">L</text>
      <text x="60" y="62" fontSize="34" fontWeight="800" fill="url(#tld-d)" fontFamily="Arial, sans-serif">D</text>

      {/* The pin and the route sweep. */}
      <path d="M17 58c-3 3-5 6-5 9a5 5 0 0 0 10 0c0-3-2-6-5-9z" fill="#c7d3e0" />
      <circle cx="17" cy="67" r="1.8" fill="#1b2838" />
      <path d="M10 76c14 8 30 8 44 2" fill="none" stroke="#8fa2b8" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M54 78l10-3-6 8z" fill="#e08c3a" />

      {caption ? (
        <text x="48" y="92" fontSize="6.2" fill="#c7d3e0" textAnchor="middle" fontFamily="Vazirmatn, Tahoma, sans-serif">
          ترابری لجستیک دیجیتال
        </text>
      ) : null}
    </svg>
  );
}
