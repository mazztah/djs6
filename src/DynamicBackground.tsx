import { useEffect, useRef } from 'react'

/**
 * Dynamischer Hintergrund: bunte Farbflächen, die sich organisch vermischen
 * und auf die Maus (bzw. den Finger) reagieren.
 *
 * - WebGL-Fragment-Shader (Domain-Warping) in niedriger Auflösung, per CSS hochskaliert
 * - zeitbasiert (delta time) -> gleiche Geschwindigkeit bei 30/60/144 Hz
 * - alles wird weich geglättet (Maus, Geschwindigkeit, Theme-Wechsel) -> keine Sprünge
 * - pausiert in inaktiven Tabs, passt die Auflösung automatisch an, wenn der Rechner zu langsam ist
 * - übersteht Context-Loss, React StrictMode und prefers-reduced-motion
 */

type Theme = 'leather' | 'dark' | 'light'
type RGB = [number, number, number]

const hex = (h: number): RGB => [((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255]

// Basisfarbe = --bg des jeweiligen Themes, strength = wie stark die Farben durchscheinen
const LOOK: Record<Theme, { base: RGB; strength: number }> = {
  leather: { base: hex(0x0b0906), strength: 0.4 },
  dark: { base: hex(0x0a0b0f), strength: 0.4 },
  light: { base: hex(0xeef0f4), strength: 0.3 },
}

const VERT = `
attribute vec2 aPos;
void main(){ gl_Position = vec4(aPos, 0.0, 1.0); }
`

const FRAG = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform vec2  uRes;
uniform float uTime;
uniform vec2  uMouse;
uniform vec2  uVel;
uniform float uEnergy;
uniform vec3  uBase;
uniform float uStrength;

float hash(vec2 p){
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p){
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm(vec2 p){
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 3; i++){
    v += a * noise(p);
    p = p * 2.03 + vec2(17.3, 9.1);
    a *= 0.5;
  }
  return v / 0.875;
}

void main(){
  float asp = uRes.x / uRes.y;
  vec2 p = (gl_FragCoord.xy / uRes - 0.5) * vec2(asp, 1.0);
  float t = uTime * 0.05;

  // Maus: Farben werden um den Zeiger gewirbelt und in Bewegungsrichtung mitgezogen
  vec2 d = p - uMouse;
  float fall = exp(-dot(d, d) * 7.0);
  vec2 swirl = vec2(-d.y, d.x) * fall * (0.8 + 1.6 * uEnergy);
  vec2 q = (p - uVel * fall * 0.5 + swirl * 0.6) * 1.6;

  // Domain-Warping -> organisch ineinanderfließende Formen
  vec2 w  = vec2(fbm(q + vec2(0.0, t)),       fbm(q + vec2(5.2, 1.3) - vec2(t, 0.0)));
  vec2 w2 = vec2(fbm(q + 2.2 * w + vec2(1.7, 9.2) + t * 0.7),
                 fbm(q + 2.2 * w + vec2(8.3, 2.8) - t * 0.6));
  float f = fbm(q + 2.6 * w2);

  // Farbverlauf: fließender Regenbogen, der sich mit dem Muster mischt
  float h = f * 1.2 + w2.x * 0.9 + w.y * 0.4 + t * 0.8;
  vec3 col = 0.5 + 0.5 * cos(6.28318 * (h + vec3(0.0, 0.33, 0.67)));

  // leuchtender Hof um den Mauszeiger (stärker bei schneller Bewegung)
  vec3 glow = 0.5 + 0.5 * cos(6.28318 * (t * 2.0 + vec3(0.0, 0.33, 0.67)));
  col += glow * fall * 0.22 * uEnergy;
  col *= clamp(0.55 + 0.9 * f, 0.4, 1.1);

  vec3 outc = mix(uBase, col, uStrength);
  // winziges Dithering gegen Farbbanding
  outc += (hash(gl_FragCoord.xy + fract(uTime) * 91.7) - 0.5) / 255.0;
  gl_FragColor = vec4(clamp(outc, 0.0, 1.0), 1.0);
}
`

const FALLBACK_BG =
  'radial-gradient(60% 50% at 20% 20%, rgba(255,61,129,.35), transparent 70%),' +
  'radial-gradient(55% 50% at 80% 30%, rgba(43,217,255,.30), transparent 70%),' +
  'radial-gradient(60% 55% at 50% 85%, rgba(179,107,255,.30), transparent 70%)'

export default function DynamicBackground({ theme }: { theme: Theme }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const themeRef = useRef<Theme>(theme)

  useEffect(() => {
    themeRef.current = theme
  }, [theme])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    let gl: WebGLRenderingContext | null = null
    let prog: WebGLProgram | null = null
    let buf: WebGLBuffer | null = null
    let U: Record<string, WebGLUniformLocation | null> = {}

    let disposed = false
    let running = false
    let raf = 0
    let last = 0

    const reduceMq = window.matchMedia('(prefers-reduced-motion: reduce)')
    let reduced = reduceMq.matches

    // --- Zustand ---
    let scale = 0.5 // Render-Auflösung relativ zur CSS-Größe (wird bei Bedarf automatisch kleiner)
    const MIN_SCALE = 0.22
    const MAX_PIXELS = 600000
    let cw = 1
    let ch = 1
    let t = 0 // Shader-Zeit
    let energy = 0
    let follow = 0 // 0 = autonomer Drift, 1 = folgt dem Zeiger
    let lastMove = -1e9
    const ptr = { x: 0, y: 0, has: false }
    const mouse = { x: 0, y: 0 }
    const vel = { x: 0, y: 0 }
    const look = { base: [...LOOK[themeRef.current].base] as RGB, strength: LOOK[themeRef.current].strength }
    let ema = 1 / 60
    let acc = 0

    const compile = (type: number, src: string): WebGLShader | null => {
      if (!gl) return null
      const s = gl.createShader(type)
      if (!s) return null
      gl.shaderSource(s, src)
      gl.compileShader(s)
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        console.warn('Hintergrund-Shader:', gl.getShaderInfoLog(s))
        gl.deleteShader(s)
        return null
      }
      return s
    }

    const init = (): boolean => {
      gl = canvas.getContext('webgl', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'low-power',
        preserveDrawingBuffer: false,
      }) as WebGLRenderingContext | null
      if (!gl) return false
      const vs = compile(gl.VERTEX_SHADER, VERT)
      const fs = compile(gl.FRAGMENT_SHADER, FRAG)
      if (!vs || !fs) return false
      prog = gl.createProgram()
      if (!prog) return false
      gl.attachShader(prog, vs)
      gl.attachShader(prog, fs)
      gl.linkProgram(prog)
      gl.deleteShader(vs)
      gl.deleteShader(fs)
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        console.warn('Hintergrund-Programm:', gl.getProgramInfoLog(prog))
        return false
      }
      gl.useProgram(prog)
      buf = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      // ein einziges großes Dreieck deckt den ganzen Bildschirm ab
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
      const loc = gl.getAttribLocation(prog, 'aPos')
      gl.enableVertexAttribArray(loc)
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
      U = {}
      for (const n of ['uRes', 'uTime', 'uMouse', 'uVel', 'uEnergy', 'uBase', 'uStrength']) {
        U[n] = gl.getUniformLocation(prog, n)
      }
      canvas.style.background = ''
      resize(true)
      return true
    }

    const resize = (force = false) => {
      if (!gl) return
      cw = canvas.clientWidth || window.innerWidth
      ch = canvas.clientHeight || window.innerHeight
      const s = Math.min(scale, Math.sqrt(MAX_PIXELS / Math.max(1, cw * ch)))
      const w = Math.max(2, Math.round(cw * s))
      const h = Math.max(2, Math.round(ch * s))
      if (force || canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
        gl.viewport(0, 0, w, h)
      }
    }

    const update = (dt: number, now: number) => {
      const asp = cw / Math.max(1, ch)
      const motion = reduced ? 0.12 : 1

      // Folgen / Drift weich überblenden
      const idle = reduced || !ptr.has || now - lastMove > 2500
      follow += ((idle ? 0 : 1) - follow) * (1 - Math.exp(-dt * 1.5))

      const dx = Math.sin(t * 0.9) * 0.32 * asp
      const dy = Math.cos(t * 0.7) * 0.28
      const px = (ptr.x / cw - 0.5) * asp
      const py = 0.5 - ptr.y / ch
      const tx = dx * (1 - follow) + px * follow
      const ty = dy * (1 - follow) + py * follow

      // Position (Feder) + Geschwindigkeit (geglättet)
      const k = 1 - Math.exp(-dt * 7)
      const nx = mouse.x + (tx - mouse.x) * k
      const ny = mouse.y + (ty - mouse.y) * k
      const kv = 1 - Math.exp(-dt * 5)
      vel.x += ((nx - mouse.x) / dt - vel.x) * kv
      vel.y += ((ny - mouse.y) / dt - vel.y) * kv
      const sp = Math.hypot(vel.x, vel.y)
      if (sp > 2.5) {
        vel.x *= 2.5 / sp
        vel.y *= 2.5 / sp
      }
      mouse.x = nx
      mouse.y = ny

      // Energie: steigt schnell bei Bewegung, klingt langsam ab
      const targetE = Math.min(1, Math.hypot(vel.x, vel.y) * 0.9) * motion
      energy += (targetE - energy) * (1 - Math.exp(-dt * (targetE > energy ? 8 : 1.2)))

      t += dt * (0.7 + 1.6 * energy) * motion

      // Theme-Wechsel weich überblenden
      const L = LOOK[themeRef.current]
      const kt = 1 - Math.exp(-dt * 3)
      for (let i = 0; i < 3; i++) look.base[i] += (L.base[i] - look.base[i]) * kt
      look.strength += (L.strength - look.strength) * kt
    }

    const draw = () => {
      if (!gl || !prog || gl.isContextLost()) return
      gl.uniform2f(U.uRes, canvas.width, canvas.height)
      gl.uniform1f(U.uTime, t)
      gl.uniform2f(U.uMouse, mouse.x, mouse.y)
      gl.uniform2f(U.uVel, vel.x, vel.y)
      gl.uniform1f(U.uEnergy, energy)
      gl.uniform3f(U.uBase, look.base[0], look.base[1], look.base[2])
      gl.uniform1f(U.uStrength, look.strength)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    }

    const frame = (now: number) => {
      raf = 0
      if (disposed || !running) return
      const raw = (now - last) / 1000
      last = now
      const dt = raw > 0 ? Math.min(raw, 0.05) : 1 / 60
      update(dt, now)
      draw()

      // Auto-Qualität: wenn der Rechner dauerhaft zu langsam ist, Auflösung senken
      if (raw > 0 && raw < 0.2) {
        ema += (raw - ema) * 0.05
        acc += raw
        if (acc > 2) {
          acc = 0
          if (ema > 0.036 && scale > MIN_SCALE) {
            scale = Math.max(MIN_SCALE, scale * 0.8)
            resize()
          }
        }
      }
      raf = requestAnimationFrame(frame)
    }

    const start = () => {
      if (running || disposed || !gl) return
      running = true
      last = performance.now()
      raf = requestAnimationFrame(frame)
    }
    const stop = () => {
      running = false
      if (raf) cancelAnimationFrame(raf)
      raf = 0
    }

    // --- Events ---
    const onMove = (e: PointerEvent) => {
      ptr.x = e.clientX
      ptr.y = e.clientY
      ptr.has = true
      lastMove = performance.now()
    }
    const onVis = () => (document.hidden ? stop() : start())
    const onLost = (e: Event) => {
      e.preventDefault()
      stop()
    }
    const onRestored = () => {
      if (disposed) return
      if (init()) start()
    }
    const onReduce = () => {
      reduced = reduceMq.matches
    }
    const onWinResize = () => resize()

    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('resize', onWinResize)
    document.addEventListener('visibilitychange', onVis)
    canvas.addEventListener('webglcontextlost', onLost)
    canvas.addEventListener('webglcontextrestored', onRestored)
    reduceMq.addEventListener?.('change', onReduce)

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => resize())
      ro.observe(canvas)
    }

    if (init()) {
      if (!document.hidden) start()
    } else {
      canvas.style.background = FALLBACK_BG // ohne WebGL: ruhiger statischer Farbverlauf
    }

    return () => {
      disposed = true
      stop()
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('resize', onWinResize)
      document.removeEventListener('visibilitychange', onVis)
      canvas.removeEventListener('webglcontextlost', onLost)
      canvas.removeEventListener('webglcontextrestored', onRestored)
      reduceMq.removeEventListener?.('change', onReduce)
      ro?.disconnect()
      // Context bewusst NICHT per loseContext() beenden: React StrictMode mountet im Dev
      // dasselbe <canvas> erneut, ein "verlorener" Context wäre dann unbrauchbar.
      if (gl) {
        if (prog) gl.deleteProgram(prog)
        if (buf) gl.deleteBuffer(buf)
      }
    }
  }, [])

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      style={{
        position: 'fixed',
        inset: 0,
        width: '100%',
        height: '100%',
        zIndex: -1,
        pointerEvents: 'none',
        display: 'block',
        borderRadius: 0,
        maxWidth: 'none',
      }}
    />
  )
}
