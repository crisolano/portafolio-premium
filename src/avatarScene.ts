import {
  AnimationMixer,
  DirectionalLight,
  Euler,
  HemisphereLight,
  LoopOnce,
  LoopRepeat,
  MathUtils,
  NoToneMapping,
  PerspectiveCamera,
  Quaternion,
  Scene,
  SRGBColorSpace,
  WebGLRenderer,
  type AnimationAction,
  type Object3D,
} from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'

// The camera matches the Blender camera that rendered the poster image, so the swap from
// poster to live canvas does not jump: 24° vertical field of view, 5.2 m away, 0.95 m high.
const FOV = 24
const CAM_Z = 5.2
const CAM_Y = 0.95
/** The poster is frame 24 of the wave, so the live wave starts there. */
const POSTER_TIME = 23 / 24
const FADE = 0.25

/** Clips made in Blender (modelo-3d/avatar-cristian.blend). Reposo loops; the rest play once. */
export type Gesture = 'Saludo' | 'Salto' | 'Asentir' | 'Senalar'

export type AvatarScene = {
  /** Size of one rendered pixel in CSS pixels. 1 is full resolution; larger looks 8-bit. */
  setBlock: (block: number) => void
  /** Where the head should look, from -1 to 1 on each axis (right and up are positive). */
  lookAt: (x: number, y: number) => void
  /** Plays a gesture, then eases back to the resting loop. Ignored while another one plays. */
  play: (gesture: Gesture) => boolean
  render: (dt: number) => void
  resize: () => void
  dispose: () => void
}

export async function createAvatarScene(canvas: HTMLCanvasElement, url: string): Promise<AvatarScene> {
  const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' })
  renderer.outputColorSpace = SRGBColorSpace
  renderer.toneMapping = NoToneMapping
  renderer.setClearColor(0x000000, 0)

  const scene = new Scene()
  const camera = new PerspectiveCamera(FOV, 4 / 5, 0.1, 50)
  camera.position.set(0, CAM_Y, CAM_Z)
  camera.lookAt(0, CAM_Y, 0)

  // Tuned to match the Blender poster: a bright soft sky, a warm key and a frontal fill, so
  // the figure does not darken when the live canvas replaces the poster.
  scene.add(new HemisphereLight(0xffffff, 0xc9ccd2, 2.6))
  const key = new DirectionalLight(0xfff3e4, 2.2)
  key.position.set(2.2, 3, 2.6)
  const fill = new DirectionalLight(0xffffff, 1.1)
  fill.position.set(-1.2, 1.4, 3.5)
  const rim = new DirectionalLight(0xffffff, 1.2)
  rim.position.set(-1.5, 2.6, -2.8)
  scene.add(key, fill, rim)

  const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync(url)
  scene.add(gltf.scene)

  const mixer = new AnimationMixer(gltf.scene)
  const actions = Object.fromEntries(gltf.animations.map((clip) => [clip.name, mixer.clipAction(clip)])) as Record<
    Gesture | 'Reposo',
    AnimationAction
  >
  const rest = actions.Reposo
  rest.setLoop(LoopRepeat, Infinity).play()
  for (const name of ['Saludo', 'Salto', 'Asentir', 'Senalar'] as const) {
    actions[name].setLoop(LoopOnce, 1)
    actions[name].clampWhenFinished = true
  }

  let current: AnimationAction | null = null
  const play = (gesture: Gesture, at = 0) => {
    if (current) return false
    const next = actions[gesture]
    next.reset().play()
    next.time = at
    rest.crossFadeTo(next, at ? 0.01 : FADE, false)
    current = next
    return true
  }
  mixer.addEventListener('finished', (e) => {
    if (e.action !== current) return
    rest.reset().play()
    current.crossFadeTo(rest, FADE + 0.1, false)
    current = null
  })
  // Start mid-wave, exactly where the poster image is.
  play('Saludo', POSTER_TIME)

  // Head follow: applied on top of whatever the clips set this frame.
  const head = gltf.scene.getObjectByName('head') as Object3D | undefined
  const target = { x: 0, y: 0 }
  const look = { x: 0, y: 0 }
  const turn = new Quaternion()
  const euler = new Euler()
  // three only writes a bone when its animated value changes, so the turn is undone before
  // each update; otherwise it would pile up frame after frame while a clip holds still.
  const base = new Quaternion().copy(head?.quaternion ?? new Quaternion())
  const parent = new Quaternion()

  let block = 1
  let size = ''
  const resize = () => {
    const w = canvas.clientWidth
    const h = canvas.clientHeight
    if (!w || !h) return
    const dpr = block === 1 ? Math.min(devicePixelRatio, 1.75) : 1
    const bw = Math.max(6, Math.round((w * dpr) / block))
    const bh = Math.max(8, Math.round((h * dpr) / block))
    const next = `${bw}x${bh}`
    if (next === size) return
    size = next
    renderer.setPixelRatio(1)
    renderer.setSize(bw, bh, false)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
  }
  resize()

  return {
    setBlock: (next) => {
      if (next === block) return
      block = next
      resize()
    },
    lookAt: (x, y) => {
      target.x = MathUtils.clamp(x, -1, 1)
      target.y = MathUtils.clamp(y, -1, 1)
    },
    play: (gesture) => play(gesture),
    render: (dt) => {
      if (head) head.quaternion.copy(base)
      mixer.update(dt)
      if (head) {
        base.copy(head.quaternion)
        const k = 1 - Math.exp(-dt * 6)
        look.x += (target.x - look.x) * k
        look.y += (target.y - look.y) * k
        // The figure faces +Z. Yaw on the world Y axis, pitch on world X, both around the
        // neck, then expressed in the head's parent space: local = parent⁻¹ · turn · parent · local.
        turn.setFromEuler(euler.set(-look.y * 0.22, look.x * 0.42, 0, 'YXZ'))
        head.parent!.updateWorldMatrix(true, false)
        head.parent!.getWorldQuaternion(parent)
        head.quaternion.premultiply(parent).premultiply(turn).premultiply(parent.invert())
      }
      renderer.render(scene, camera)
    },
    resize,
    dispose: () => {
      mixer.stopAllAction()
      renderer.dispose()
    },
  }
}
