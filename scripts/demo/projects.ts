// The invented projects of the demo board, and their threads in the fake T3 Code.

export interface DemoProject {
  id: string
  title: string
  icon: string
  color: string
}

/** The user opened the first one last, so the board shows them in this order. */
export const PROJECTS: DemoProject[] = [
  { id: 'sideband', title: 'Sideband', icon: 'audio-lines', color: 'violet' },
  { id: 'tidal', title: 'Tidal Atlas', icon: 'waves', color: 'blue' },
  { id: 'loaf', title: 'Loaf Letter', icon: 'cooking-pot', color: 'red' },
  { id: 'kiln', title: 'Kiln Log', icon: 'flame', color: 'orange' },
  { id: 'switchpath', title: 'Switchpath', icon: 'route', color: 'pink' },
  { id: 'leaf', title: 'Leaf Index', icon: 'sprout', color: 'green' },
]

/** Projects with rare states, for the development. They are not in the pictures. */
export const STATE_PROJECTS: DemoProject[] = [
  { id: 'kite', title: 'Kite Shop', icon: 'shopping-cart', color: 'pink' },
  { id: 'attic', title: 'Attic Scanner', icon: 'archive', color: 'cyan' },
  { id: 'night', title: 'Night Garden', icon: 'cloud-sun', color: 'violet' },
]

/** Newest first. The first one becomes the orchestrator chat, where the stories choose one. */
export const THREADS = [
  { title: 'orchestrator', status: 'idle' },
  { title: 'Release notes for the next version', status: 'running' },
  { title: 'Why is the start screen slow?', status: 'completed' },
  { title: 'Plan the work for this month and collect all open points from the last review', status: 'waiting' },
  { title: 'Update the packages', status: 'failed' },
]
