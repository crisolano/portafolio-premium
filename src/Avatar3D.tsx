import { useEffect, useRef, useState } from 'react'
import { ScrollTrigger } from 'gsap/ScrollTrigger'
import type { AvatarScene, Gesture } from './avatarScene'

const MODEL = '/media/avatar-3d.glb'
const POSTER = '/media/avatar-3d.webp'
/** Where the character sits in the 640×800 poster frame: share of the height, and vertical center. */
const BODY = 0.82
const BODY_CENTER = 0.536
/** Rows in the 8-bit sprite: its on-screen height / 20 is the size of one sprite pixel. */
const SPRITE_ROWS = 20
const GESTURES: Gesture[] = ['Salto', 'Asentir', 'Senalar', 'Saludo']
const LINE_MS = 2600

const clamp = (v: number) => Math.min(Math.max(v, 0), 1)
const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2)

export type AvatarText = {
  hello: string
  hint: string
  label: string
  alt: string
  /** One line per gesture, in the order of GESTURES. */
  lines: string[]
}

/**
 * 3D Cristian in the about section. He waves, breathes while idle, follows the cursor with
 * his head and does a gesture when clicked or tapped. As you scroll on he pixelates, shrinks
 * and flies to the flow line, where the 8-bit sprite (Buddy) takes over; scrolling back
 * reverses it. The poster image shows until the model loads, and is all that shows with
 * reduced motion.
 */
export default function Avatar3D({ text }: { text: AvatarText }) {
  const slot = useRef<HTMLDivElement>(null)
  const figure = useRef<HTMLElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const sceneRef = useRef<AvatarScene | null>(null)
  const turn = useRef(0)
  const lineTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const [ready, setReady] = useState(false)
  const [away, setAway] = useState(false)
  const [line, setLine] = useState<'hello' | 'hint' | number>('hello')

  useEffect(() => {
    const box = slot.current!
    const fig = figure.current!
    const buddy = document.querySelector<HTMLElement>('.buddy')
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return

    let scene: AvatarScene | null = null
    let disposed = false
    let visible = false
    let progress = 0
    let raf = 0
    let last = 0
    let wasDone = false

    const loop = (now: number) => {
      raf = 0
      if (!scene || !visible || progress >= 1 || document.hidden) return
      scene.render(Math.min((now - last) / 1000, 0.05))
      last = now
      raf = requestAnimationFrame(loop)
    }
    const run = () => {
      if (raf || !scene) return
      last = performance.now()
      raf = requestAnimationFrame(loop)
    }

    const morph = (p: number) => {
      progress = p
      const e = ease(p)
      const from = box.getBoundingClientRect()
      const sprite = buddy?.querySelector('svg')?.getBoundingClientRect()
      if (!sprite || !from.height) return
      const endScale = sprite.height / (from.height * BODY)
      const scale = 1 + (endScale - 1) * e
      const dx = (sprite.left + sprite.width / 2 - (from.left + from.width / 2)) * e
      const dy = (sprite.top + sprite.height / 2 - (from.top + from.height * BODY_CENTER)) * e
      fig.style.transformOrigin = `50% ${BODY_CENTER * 100}%`
      fig.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(${scale})`
      // The handoff: the figure fades out over the last 20% while the sprite fades in.
      fig.style.opacity = String(1 - clamp((p - 0.8) / 0.18))
      if (buddy) buddy.style.opacity = String(clamp((p - 0.84) / 0.16))
      setAway(p > 0.04)
      if (scene) {
        // Pixel size grows so that, once shrunk, each block is about one sprite pixel.
        const endBlock = sprite.height / SPRITE_ROWS / endScale
        scene.setBlock(Math.max(1, Math.round(1 + (endBlock - 1) * e ** 1.6)))
        if (p > 0.04) scene.lookAt(0, 0)
        if (!raf) scene.render(0)
      }
      const done = p >= 1
      if (done && !wasDone) window.dispatchEvent(new CustomEvent('buddy-say', { detail: 0 }))
      wasDone = done
      if (!done) run()
    }

    if (buddy) buddy.style.opacity = '0'
    const trigger = ScrollTrigger.create({
      trigger: box,
      start: 'center 58%',
      end: 'center 12%',
      onUpdate: (self) => morph(self.progress),
      onRefresh: (self) => morph(self.progress),
    })

    // Load three.js and the model only when the section is close, and render only while on screen.
    const near = new IntersectionObserver(async ([entry]) => {
      if (!entry.isIntersecting) return
      near.disconnect()
      try {
        const { createAvatarScene } = await import('./avatarScene')
        const made = await createAvatarScene(canvas.current!, MODEL)
        if (disposed) return made.dispose()
        scene = made
        sceneRef.current = made
        setReady(true)
        morph(progress)
        run()
      } catch {
        // No WebGL or the model failed: the poster stays, which is fine.
      }
    }, { rootMargin: '600px 0px' })
    near.observe(box)

    const seen = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting
      if (visible) run()
    })
    seen.observe(box)

    // The head follows the cursor (mouse and pen only; on touch he looks ahead).
    const onPointer = (e: PointerEvent) => {
      if (e.pointerType === 'touch' || !scene || progress > 0.04) return
      const r = box.getBoundingClientRect()
      const cx = r.left + r.width / 2
      const cy = r.top + r.height * 0.25
      scene.lookAt((e.clientX - cx) / (innerWidth / 2), (cy - e.clientY) / (innerHeight / 2))
    }
    addEventListener('pointermove', onPointer, { passive: true })

    const resized = new ResizeObserver(() => scene?.resize())
    resized.observe(box)
    const onVisibility = () => !document.hidden && run()
    document.addEventListener('visibilitychange', onVisibility)

    // After the greeting, the bubble invites a click.
    const hintTimer = setTimeout(() => setLine((l) => (l === 'hello' ? 'hint' : l)), 3200)

    return () => {
      disposed = true
      cancelAnimationFrame(raf)
      clearTimeout(hintTimer)
      clearTimeout(lineTimer.current)
      trigger.kill()
      near.disconnect()
      seen.disconnect()
      resized.disconnect()
      removeEventListener('pointermove', onPointer)
      document.removeEventListener('visibilitychange', onVisibility)
      scene?.dispose()
      sceneRef.current = null
      if (buddy) buddy.style.opacity = ''
    }
  }, [])

  const poke = () => {
    const scene = sceneRef.current
    if (!scene) return
    const index = turn.current % GESTURES.length
    if (!scene.play(GESTURES[index])) return
    turn.current++
    setLine(index)
    clearTimeout(lineTimer.current)
    lineTimer.current = setTimeout(() => setLine('hint'), LINE_MS)
  }

  const bubble = line === 'hello' ? text.hello : line === 'hint' ? text.hint : text.lines[line]

  return (
    <div ref={slot} className="avatar3d-slot">
      <figure ref={figure} className={ready ? 'avatar3d is-ready' : 'avatar3d'}>
        <img className="avatar3d-poster" src={POSTER} alt={text.alt} width={640} height={800} loading="lazy" decoding="async" />
        <canvas ref={canvas} className="avatar3d-canvas" aria-hidden="true" />
        {ready && (
          <button type="button" className="avatar3d-hit" onClick={poke} aria-label={text.label} tabIndex={away ? -1 : 0} />
        )}
        <p className={away ? 'avatar3d-bubble is-gone' : 'avatar3d-bubble'} aria-live="polite" key={bubble}>
          {bubble}
        </p>
      </figure>
    </div>
  )
}
