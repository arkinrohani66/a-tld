/**
 * A heavy tractor-trailer, drawn as line art in the logo's own style
 * (turquoise strokes, rounded joins, a navy cab) so the illustration and the
 * mark read as one family.
 *
 * Pure SVG: crisp at any size, no image asset, no load cost.
 */

export interface HeavyTruckProps {
  width?: number;
}

export function HeavyTruck({ width = 560 }: HeavyTruckProps) {
  return (
    <svg
      width={width}
      viewBox="0 0 560 240"
      role="img"
      aria-label="تصویر کامیون سنگین کشنده با نیم‌تریلر"
      style={{ display: 'block', maxWidth: '100%', height: 'auto' }}
    >
      <defs>
        <linearGradient id="ht-cab" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#16405c" />
          <stop offset="1" stopColor="#0c2233" />
        </linearGradient>
        <linearGradient id="ht-trailer" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#f4f8fb" />
          <stop offset="1" stopColor="#cfe0ea" />
        </linearGradient>
        <linearGradient id="ht-glass" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#7fe3f7" stopOpacity="0.85" />
          <stop offset="1" stopColor="#2b9fd9" stopOpacity="0.5" />
        </linearGradient>
      </defs>

      {/* Ground line and shadow. */}
      <ellipse cx="280" cy="212" rx="255" ry="10" fill="#0c2233" opacity="0.12" />
      <line x1="20" y1="208" x2="540" y2="208" stroke="#2b9fd9" strokeWidth="3" strokeLinecap="round" />

      {/* The trailer: a long box with rib lines. */}
      <rect x="40" y="70" width="330" height="100" rx="6" fill="url(#ht-trailer)" stroke="#1a93b6" strokeWidth="5" />
      {[100, 140, 180, 220, 260, 300, 340].map((x) => (
        <line key={x} x1={x} y1="82" x2={x} y2="158" stroke="#9cc2d4" strokeWidth="2" />
      ))}

      {/* Landing gear of the trailer. */}
      <line x1="320" y1="170" x2="320" y2="196" stroke="#1a93b6" strokeWidth="5" strokeLinecap="round" />
      <line x1="340" y1="170" x2="340" y2="196" stroke="#1a93b6" strokeWidth="5" strokeLinecap="round" />

      {/* Trailer wheels. */}
      {[120, 160, 300, 340].map((cx) => (
        <g key={cx}>
          <circle cx={cx} cy="192" r="17" fill="#0c2233" />
          <circle cx={cx} cy="192" r="7" fill="#7fe3f7" />
        </g>
      ))}

      {/* The cab: hood, window, bumper, lights. */}
      <path
        d="M370 170 L370 108 Q370 96 382 96 L416 96 Q430 96 438 108 L462 138 L486 146 Q496 150 496 162 L496 170 Z"
        fill="url(#ht-cab)"
        stroke="#1a93b6"
        strokeWidth="5"
        strokeLinejoin="round"
      />
      <path d="M404 106 L430 106 L446 132 L404 132 Z" fill="url(#ht-glass)" />
      <line x1="386" y1="170" x2="386" y2="150" stroke="#1a93b6" strokeWidth="4" />
      <line x1="470" y1="170" x2="470" y2="156" stroke="#1a93b6" strokeWidth="4" />
      <rect x="458" y="150" width="26" height="10" rx="3" fill="#ffd9a0" stroke="#e08c3a" strokeWidth="3" />
      <rect x="370" y="160" width="126" height="12" rx="4" fill="#0c2233" stroke="#1a93b6" strokeWidth="3" />

      {/* Cab wheels. */}
      {[400, 460].map((cx) => (
        <g key={cx}>
          <circle cx={cx} cy="192" r="17" fill="#0c2233" />
          <circle cx={cx} cy="192" r="7" fill="#7fe3f7" />
        </g>
      ))}

      {/* Speed lines, as in the logo. */}
      <g stroke="#2b9fd9" strokeWidth="4" strokeLinecap="round" opacity="0.65">
        <line x1="8" y1="96" x2="30" y2="96" />
        <line x1="8" y1="112" x2="24" y2="112" />
      </g>
    </svg>
  );
}
