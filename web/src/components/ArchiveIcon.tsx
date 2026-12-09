import type { SVGProps } from "react";

export type ArchiveSymbol =
  | "archive"
  | "dashboard"
  | "export"
  | "explorer"
  | "insights"
  | "moon"
  | "sun"
  | "download";

interface ArchiveIconProps extends SVGProps<SVGSVGElement> {
  name: ArchiveSymbol;
  size?: number;
}

export function ArchiveIcon({
  name,
  size = 20,
  ...rest
}: ArchiveIconProps) {
  // Wenku8 ICON_SYSTEM.md: 1.72 default on 24x24, 1.9 below 18px
  const strokeWidth = size < 18 ? 1.9 : 1.72;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      {name === "archive" && (
        <>
          <path d="M4 7.5 6 4h12l2 3.5" fill="currentColor" fillOpacity=".18" />
          <path d="M4 7.5h16v11l-2 1.5H6l-2-1.5v-11Z" fill="currentColor" fillOpacity=".10" />
          <path d="M9.5 12h5" />
        </>
      )}
      {name === "dashboard" && (
        <>
          <path d="M4 4h7v7H4z" fill="currentColor" fillOpacity=".14" />
          <path d="M13 4h7v5h-7z" />
          <path d="M13 11h7v9h-7z" fill="currentColor" fillOpacity=".14" />
          <path d="M4 13h7v7H4z" />
        </>
      )}
      {name === "export" && (
        <>
          <path d="M5 14v5l1.5 1h11l1.5-1v-5" fill="currentColor" fillOpacity=".12" />
          <path d="M12 15V4" />
          <path d="M8 8l4-4 4 4" />
        </>
      )}
      {name === "explorer" && (
        <>
          {/* Wenku8 folded-sheet folder: protruding paper edge + ink plane */}
          <path d="M4 6.5h6l2 2h8v10l-1.5 1.5h-13L4 18.5v-12Z" fill="currentColor" fillOpacity=".13" />
          <path d="M7.5 6.5V4.5h9l1.5 2" />
        </>
      )}
      {name === "insights" && (
        <>
          <path d="M4 19.5h16" />
          <path d="M6 19.5V12h3.5v7.5" fill="currentColor" fillOpacity=".14" />
          <path d="M10.75 19.5V7h3.5v12.5" fill="currentColor" fillOpacity=".22" />
          <path d="M15.5 19.5V10H19v9.5" />
        </>
      )}
      {name === "moon" && (
        <path
          d="M19 14.5A7.5 7.5 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5Z"
          fill="currentColor"
          fillOpacity=".15"
        />
      )}
      {name === "sun" && (
        <>
          <circle cx="12" cy="12" r="4" fill="currentColor" fillOpacity=".16" />
          <path d="M12 3v2M12 19v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M3 12h2M19 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </>
      )}
      {name === "download" && (
        <>
          <path d="M12 4v11" />
          <path d="M8 11l4 4 4-4" />
          <path d="M5 19h14" />
        </>
      )}
    </svg>
  );
}
