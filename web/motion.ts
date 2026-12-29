export const motion = { duration: 200, easing: 'cubic-bezier(0.2, 0, 0, 1)' }

export function enter(element: HTMLElement, from: Keyframe) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return
  for (const animation of element.getAnimations()) {
    if (animation.id === 'enter') animation.cancel()
  }
  element.animate([from, { opacity: 1 }], { ...motion, id: 'enter' })
}
