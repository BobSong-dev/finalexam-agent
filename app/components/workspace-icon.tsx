const icons = {
  overview: (
    <>
      <rect x="3" y="3" width="7" height="7" rx="2" />
      <rect x="14" y="3" width="7" height="7" rx="2" />
      <rect x="3" y="14" width="7" height="7" rx="2" />
      <rect x="14" y="14" width="7" height="7" rx="2" />
    </>
  ),
  calendar: (
    <>
      <rect x="3" y="5" width="18" height="16" rx="3" />
      <path d="M7 3v4m10-4v4M3 10h18m-13 5 2 2 5-4" />
    </>
  ),
  practice: (
    <path d="M14 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-8M9 12l9-9a2.1 2.1 0 0 1 3 3l-9 9-4 1 1-4Zm7-7 3 3" />
  ),
  folder: (
    <path d="M3 18V6a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v2M3 18l2-7h17l-2 7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
  ),
  people: (
    <>
      <circle cx="9" cy="8" r="4" />
      <path d="M2 21v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2m0-17a4 4 0 0 1 0 8m2 3a5 5 0 0 1 4 5v1" />
    </>
  ),
  ai: (
    <path d="M10 3C9 10 8 11 2 12c6 1 7 2 8 9 1-7 2-8 8-9-6-1-7-2-8-9Zm9-1v6m-3-3h6m-3 11v5m-2.5-2.5h5" />
  ),
  refresh: <path d="M20 10a8 8 0 0 0-14-4L3 9m0-6v6h6m-5 5a8 8 0 0 0 14 4l3-3m0 6v-6h-6" />,
  archive: (
    <>
      <rect x="3" y="4" width="18" height="6" rx="1.5" />
      <path d="M5 10v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8m-9 4h4" />
    </>
  ),
  arrow: <path d="M3 12h17m-7-7 7 7-7 7" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l4 2" />
    </>
  ),
  check: <path d="m4 12 5 5L20 6" />,
};
export default function WorkspaceIcon({
  name,
  size = 20,
}: {
  name: keyof typeof icons;
  size?: number;
}) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {icons[name]}
    </svg>
  );
}
