const paths: Record<string, string> = {
  document: 'M6 2h8l5 5v15H5V2z M14 2v6h5 M9 12h6 M9 16h6',
  commit: 'M2 12h5m10 0h5 M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0',
  image: 'M3 3h18v18H3z M9 8a1 1 0 1 1-2 0 1 1 0 1 1 2 0 M3 18l5-5 3 3 5-6 5 6',
  archive: 'M3 4h18v5H3z M5 9v11h14V9 M10 13h4',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0 M15 15l6 6',
  board: 'M3 4h18v16H3z M9 4v16 M15 4v16',
  questions: 'M9 9a3 3 0 1 1 4 2.8q-1 .4-1 1.7 M12 16.5h.01 M21 11.5a9 9 0 0 1-12 8.6L3 21l1.2-5A9 9 0 1 1 21 11.5Z',
  bell: 'M5 10a7 7 0 0 1 14 0c0 4 2 5 2 7H3c0-2 2-3 2-7 M10 20q2 2 4 0',
  plus: 'M5 12h14 M12 5v14',
  close: 'M6 6l12 12M6 18 18 6',
  down: 'm6 9 6 6 6-6',
  back: 'M20 12H4m7-7-7 7 7 7',
  filter:
    'M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0M18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0',
  tag: 'M3 3h9l10 10-9 9L3 12ZM8 8h.1',
  check: 'm4 12 5 5L20 6',
  move: 'M3 7h17l-4-4M20 17H3l4 4',
  comment: 'M3 5h18v13H9l-5 3V5Z',
  link: 'M7 17 18 6 M8 6h10v10',
  trash: 'M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7m4-7v7',
  edit: 'M4 16 17 3l4 4L8 20l-5 1Z M14 6l4 4',
  attach: 'M21 11 12 20A6 6 0 0 1 3.5 11.5l9-9a4 4 0 0 1 5.7 5.7l-9 9a2 2 0 0 1-2.8-2.8L15 6',
  send: 'M12 20V4m-7 7 7-7 7 7',
  'shopping-cart': 'M2 4h3l3 11h10l3-8H6 M10 19a1 1 0 1 1-2 0 1 1 0 1 1 2 0 M19 19a1 1 0 1 1-2 0 1 1 0 1 1 2 0',
  sprout: 'M4 21h16 M12 21Q13 10 5 9 M12 15Q3 16 3 8q9-2 9 7Z M12 11Q12 2 21 3q0 8-9 8',
  'cooking-pot': 'M2 10h20M4 10l2 10h12l2-10M4 7l14-4M9 3l1 2',
  'cloud-sun': 'M11 9a4 4 0 1 1 6 5 M15 2v1m6 1-1 1m3 5h-1M7 5l1 1M6 20a4 4 0 0 1 0-8 5 5 0 0 1 9 2 3 3 0 1 1 0 6Z',
  folder: 'M2 5h8l2 3h10v12H2Z',
  failed: 'M12 7v6m0 4h.1M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0',
  play: 'M6 4v16l13-8Z',
}
export function hasIcon(name: string) {
  return Object.hasOwn(paths, name)
}

export function Icon({ name, size = 20 }: { name: string; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.85"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d={hasIcon(name) ? paths[name] : paths.folder} />
    </svg>
  )
}
