export default function ArchiveBackdrop() {
  return (
    <svg
      className="archive-backdrop"
      aria-hidden="true"
      preserveAspectRatio="none"
      viewBox="0 0 1440 240"
    >
      <defs>
        <pattern
          id="archive-grid"
          width="48"
          height="48"
          patternUnits="userSpaceOnUse"
          x="24"
          y="4"
        >
          <path
            d="M 48 0 L 0 0 0 48"
            fill="none"
            stroke="currentColor"
            strokeOpacity="0.045"
            strokeWidth="0.7"
          />
        </pattern>
      </defs>
      {/* Two diagonal frosted file planes matching Wenku8 ArchiveBackdrop */}
      <polygon
        points="605,0 1440,0 1440,197 1123,197"
        fill="var(--milk)"
        className="archive-plane-a"
      />
      <polygon
        points="864,18 1440,18 1440,240 1325,240"
        fill="var(--milk)"
        className="archive-plane-b"
      />
      <rect x="24" y="0" width="1392" height="240" fill="url(#archive-grid)" />
      {/* Left & right 6px crosshair registration marks at y=60 */}
      <g stroke="currentColor" strokeOpacity="0.18" strokeWidth="0.8">
        <path d="M 21 60 H 27 M 24 57 V 63" />
        <path d="M 1413 60 H 1419 M 1416 57 V 63" />
      </g>
    </svg>
  );
}
