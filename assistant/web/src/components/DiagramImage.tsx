import { useEffect, useState } from 'react'
import type { DiagramImage as Image } from '../api'

/** A diagram the assistant drew from the repository; click for full size. */
export default function DiagramImage({ image }: { image: Image }) {
  const [open, setOpen] = useState(false)
  const src = `data:${image.mimeType};base64,${image.data}`
  const caption = image.diagram ? `Diagram ${image.diagram}` : 'Diagram'

  useEffect(() => {
    if (!open) return
    const close = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [open])

  return (
    <figure className="diagram">
      <button className="diagram-thumb" onClick={() => setOpen(true)} title="Open full size">
        <img src={src} alt={caption} />
      </button>
      <figcaption>{caption} · schematic preview drawn from the repository</figcaption>
      {open && (
        <div className="lightbox" role="dialog" aria-label={caption} onClick={() => setOpen(false)}>
          <img src={src} alt={caption} />
        </div>
      )}
    </figure>
  )
}
