import type { Media } from '../src/shared/types.ts'

// The API supplies preview URLs but no dimensions. Never resize a mounted
// gallery when a slow preview finishes. Remember its ratio for the next visit.
const ratios = new Map<string, number>()

export function previewRatio(file: Media) {
  return ratios.get(file.previewUrl || file.url)
}

export function rememberRatio(file: Media, width: number, height: number) {
  if (!width || !height) return
  ratios.set(file.previewUrl || file.url, width / height)
  if (ratios.size > 100) ratios.delete(ratios.keys().next().value!)
}

export async function prepareGallery<T extends { media: Media[] }>(item: T) {
  const previews = item.media
    .slice(0, 4)
    .filter((file) => !previewRatio(file) && (file.kind === 'image' || (file.kind === 'video' && file.previewUrl)))
  if (!previews.length) return item
  const loaded = previews.map(
    (file) =>
      new Promise<void>((resolve) => {
        const img = new Image()
        img.onload = () => {
          rememberRatio(file, img.naturalWidth, img.naturalHeight)
          resolve()
        }
        img.onerror = () => resolve()
        img.src = file.previewUrl || file.url
      }),
  )
  await Promise.race([Promise.all(loaded), new Promise((resolve) => setTimeout(resolve, 120))])
  return item
}
