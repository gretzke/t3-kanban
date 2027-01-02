const paths: Record<string, string> = {
  'audio-lines': 'M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4',
  waves: 'M2 7q3-4 7 0t7 0q3-3 6-1M2 13q3-4 7 0t7 0q3-3 6-1M2 19q3-4 7 0t7 0q3-3 6-1',
  flame: 'M13 2q-1 5 4 9l2-4q7 15-7 15Q-2 21 7 7l1 5q5-6 5-10Z M12 14q-6 7 0 8 6-1 0-8Z',
  route: 'M8 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0h10a3.5 3.5 0 1 1 0 7H6a3.5 3.5 0 1 0 0 7h10a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  device: 'M7 2h10q2 0 2 2v16q0 2-2 2H7q-2 0-2-2V4q0-2 2-2ZM11 18h2',
  detach: 'M5 3v4h7M13 4h7v6h-7zM13 15h7v6h-7zM3 15l6 6m0-6-6 6',
  'sub-project': 'M12 3 2 8l10 5 10-5z M2 12l10 5 10-5 M2 16l10 5 10-5',
  parts: 'M5 3v12q0 3 3 3h4M5 7h7M13 4h7v6h-7zM13 15h7v6h-7z',
  next: 'm9 5 7 7-7 7',
  prev: 'm15 5-7 7 7 7',
  review: 'M10 3q2-2 4 0l7 7q2 2 0 4l-7 7q-2 2-4 0l-7-7q-2-2 0-4z M14 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  more: 'M5 12h.2M12 12h.2M19 12h.2M5 12a.6.6 0 1 0 .1 0M12 12a.6.6 0 1 0 .1 0M19 12a.6.6 0 1 0 .1 0',
  star: 'm12 2 3.2 6.6 7.3 1-5.3 5.2 1.3 7.2-6.5-3.4-6.5 3.4 1.3-7.2-5.3-5.2 7.3-1Z',
  pause: 'M9 8v8m6-8v8M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0',
  reply: 'M9 4 2 11l7 7M3 11h10q8 0 8 8',
  list: 'M4 5h.1M4 12h.1M4 19h.1M9 5h12M9 12h12M9 19h12',
  agent: 'M6 4h12q4 0 4 4v8q0 4-4 4H6q-4 0-4-4V8q0-4 4-4 M8 10v4m8-4v4',
  person: 'M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21q0-7 8-7t8 7',
  document: 'M6 2h8l5 5v15H5V2z M14 2v6h5 M9 12h6 M9 16h6',
  image: 'M3 3h18v18H3z M9 8a1 1 0 1 1-2 0 1 1 0 1 1 2 0 M3 18l5-5 3 3 5-6 5 6',
  archive: 'M3 4h18v5H3z M5 9v11h14V9 M10 13h4',
  settings:
    'M10.5 2h3l.5 2.2 2.1.9L18 4l2 2-1.1 1.9.9 2.1 2.2.5v3l-2.2.5-.9 2.1L20 18l-2 2-1.9-1.1-2.1.9-.5 2.2h-3l-.5-2.2-2.1-.9L6 20l-2-2 1.1-1.9-.9-2.1-2.2-.5v-3l2.2-.5.9-2.1L4 6l2-2 1.9 1.1 2.1-.9Z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0 M15 15l6 6',
  board: 'M3 3h7v10H3z M14 3h7v6h-7z M3 17h7v4H3z M14 13h7v8h-7z',
  questions: 'M9 9a3 3 0 1 1 4 2.8q-1 .4-1 1.7 M12 16.5h.01 M21 11.5a9 9 0 0 1-12 8.6L3 21l1.2-5A9 9 0 1 1 21 11.5Z',
  bell: 'M5 10a7 7 0 0 1 14 0c0 4 2 5 2 7H3c0-2 2-3 2-7 M10 20q2 2 4 0',
  plus: 'M5 12h14 M12 5v14',
  close: 'M6 6l12 12M6 18 18 6',
  'priority-urgent': 'm6 11 6-5 6 5M6 18l6-5 6 5',
  'priority-high': 'M12 20V4m-7 7 7-7 7 7',
  'priority-low': 'M12 4v16m-7-7 7 7 7-7',
  down: 'm6 9 6 6 6-6',
  back: 'M20 12H4m7-7-7 7 7 7',
  filter:
    'M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0M18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0',
  tag: 'M3 3h9l10 10-9 9L3 12ZM8 8h.1',
  check: 'm4 12 5 5L20 6',
  move: 'M3 7h17l-4-4M20 17H3l4 4',
  'add-chat': 'M20 11V4H3v13h4v4l5-4h1 M19 14v8m-4-4h8',
  comment: 'M3 5h18v13H9l-5 3V5Z',
  link: 'M7 17 18 6 M8 6h10v10',
  trash: 'M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7m4-7v7',
  edit: 'M4 16 17 3l4 4L8 20l-5 1Z M14 6l4 4',
  attach: 'M21 11 12 20A6 6 0 0 1 3.5 11.5l9-9a4 4 0 0 1 5.7 5.7l-9 9a2 2 0 0 1-2.8-2.8L15 6',
  send: 'M12 20V4m-7 7 7-7 7 7',
  'shopping-cart': 'M2 4h3l3 11h10l3-8H6 M10 19a1 1 0 1 1-2 0 1 1 0 1 1 2 0 M19 19a1 1 0 1 1-2 0 1 1 0 1 1 2 0',
  leaf: 'M20 3C16 7 9 3 5 9a7 7 0 0 0 10 10C21 15 21 9 20 3Z M3 21l11-11',
  sprout: 'M4 21h16 M12 21Q13 10 5 9 M12 15Q3 16 3 8q9-2 9 7Z M12 11Q12 2 21 3q0 8-9 8',
  'cooking-pot': 'M2 10h20M4 10l2 10h12l2-10M4 7l14-4M9 3l1 2',
  'cloud-sun': 'M11 9a4 4 0 1 1 6 5 M15 2v1m6 1-1 1m3 5h-1M7 5l1 1M6 20a4 4 0 0 1 0-8 5 5 0 0 1 9 2 3 3 0 1 1 0 6Z',
  folder: 'M2 5h8l2 3h10v12H2Z',
  clock: 'M12 6v6l4 2M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0',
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

export function Mark({ size }: { size: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 64 64">
      <rect width="64" height="64" rx="15" fill="var(--accent)" />
      <g fill="none" stroke="var(--paper)" stroke-linecap="round" stroke-width="8">
        <path d="M16 17v30" />
        <path d="M32 17v19" stroke-opacity="0.92" />
        <path d="M48 17v7 M32 48h4q12 0 12-12" />
      </g>
    </svg>
  )
}
