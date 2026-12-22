// The lab bench behind the sign-in form, to play with while signing in. A six-axis arm follows the pointer over the
// bench, and its gripper closes while the left button is held: on a test tube of the rack, it carries the tube. Over the
// beaker a tube that is held tips, and what it holds runs into the beaker. Two reagents in the beaker turn into
// something of another colour; the three of them brew, brighter and brighter, and go up in a mushroom cloud, after
// which the bench is laid out again.
//
// What is here behaves as it would on a bench. A tube that is let go of falls: back into the rack when it is over an
// empty place and near it, into the beaker when it is over the beaker, and otherwise onto the bench or the floor,
// where it breaks when it fell far, and lies down, rolls off the edge and breaks on the floor when it did not. What a
// tube held runs out of it wherever its mouth is lower than its liquid, so it is spilt by pouring beside the beaker or
// by leaving while pouring. A beaker that is full runs over. A tube that broke, sank or was emptied is replaced in the
// rack a moment later, so that nothing done here is the end of the experiment.
//
// Everything moves in the plane of the rack and the beaker (z = 0, x to the right, y up, the bench's top at y = 0),
// which is where the pointer is taken to be; the arm reaches into it from behind.

import * as THREE from '/vendor/three.min.js'

const { PI } = Math
const clamp = (value, low, high) => Math.min(high, Math.max(low, value))
/** From 0 at `from` to 1 at `to`, eased at both ends; `from` may be the greater. */
const smooth = (from, to, value) => { const t = clamp((value - from) / (to - from), 0, 1); return t * t * (3 - 2 * t) }
/** How much of the way to go in this frame, to get there at a rate that does not depend on the frames. */
const toward = (rate, dt) => 1 - Math.exp(-rate * dt)
const rand = (low, high) => low + Math.random() * (high - low)
const wrap = (angle) => Math.atan2(Math.sin(angle), Math.cos(angle))
/** Arrives a little beyond 1 and settles: how a thing pops in. */
const back = (t) => 1 + 2.7 * (t - 1) ** 3 + 1.7 * (t - 1) ** 2
const bits = (mask) => (mask & 1) + (mask >> 1 & 1) + (mask >> 2 & 1)

const G = 24, FLOOR = -3.2
const TABLE = { x0: 1.0, x1: 5.5, z0: -1.15, z1: 1.0 }
/** The arm: where it stands, the height of its shoulder, and the lengths of its upper arm, its forearm and its hand. */
const ARM = { x: -0.05, z: -1.4, shoulder: 0.95, upper: 3.2, fore: 3.0, tool: 1.0 }
/** A tube, and how much of its length is liquid when it is full. */
const TUBE = { length: 1.5, radius: 0.13, full: 0.82 }
const RACK = { slots: [1.85, 2.55, 3.25], x0: 1.45, x1: 3.65, socket: 0.14, ring: 0.8 }
/** The beaker; `dose` is how high one tube fills it. */
const BEAKER = { x: 4.55, radius: 0.55, height: 1.15, floor: 0.05, dose: 0.27 }
const GAP = { open: 0.52, finger: 0.09 }
const REAGENTS = [0x2f6bff, 0xffc61a, 0xff3d6e].map((hex) => new THREE.Color(hex))
/** What the reagents turn into together, by which of them are there (one bit each). */
const MIXES = { 3: new THREE.Color(0x19c463), 5: new THREE.Color(0x8b46ff), 6: new THREE.Color(0xff7a1a), 7: new THREE.Color(0x4b2a5e) }
/** How much of a tube of a reagent makes it count in the beaker, how long the three brew, and how fast a tube breaks. */
const COUNTS = 0.3, BREW = 3.4, BREAKS = 6.5
/** How far a tube that is held tips over the beaker. */
const POUR = 2.0
const HOME = { x: 2.9, y: 3.2 }
/** How the bench is looked at: how wide the view is, and from how far above, in degrees. And how dark the shadows on the page are. */
const VIEW = { wide: 34, down: 13 }, SHADOW = 0.22, ROOM = 0.6
const WHITE = new THREE.Color(1, 1, 1), Y = new THREE.Vector3(0, 1, 0), X = new THREE.Vector3(1, 0, 0), Z = new THREE.Vector3(0, 0, 1)

/** Where a point of the bench's plane is in the window: for whoever drives the page from outside. */
export let at = () => [0, 0]

const part = (parent, geometry, material, x = 0, y = 0, z = 0) => {
  const mesh = new THREE.Mesh(geometry, material)
  mesh.position.set(x, y, z)
  mesh.castShadow = mesh.receiveShadow = true
  parent.add(mesh)
  return mesh
}
const group = (parent, x = 0, y = 0, z = 0) => {
  const made = new THREE.Group()
  made.position.set(x, y, z)
  parent.add(made)
  return made
}

// What things are made of here: outlines turned about an axis, and blocks with their edges taken off. An outline is
// `[radius, height]` pairs from the bottom up.
/** Part of a circle, as points of an outline. */
const arc = (x, y, radius, from, to, steps = 5) => Array.from({ length: steps + 1 }, (_, i) => [x + radius * Math.cos(from + (to - from) * i / steps), y + radius * Math.sin(from + (to - from) * i / steps)])
/** A drum that stands on `y`, its rims rounded. */
const drum = (radius, height, edge = 0.03, y = 0) => [[0, y], ...arc(radius - edge, y + edge, edge, -PI / 2, 0), ...arc(radius - edge, y + height - edge, edge, 0, PI / 2), [0, y + height]]
/** A quarter circle from the axis outwards and up: the round bottom of a tube. */
const bowl = (radius, y = 0) => arc(0, y + radius, radius, -PI / 2, 0, 8)
/** The outline turned about the upright axis; its seam is at the back. */
const turned = (outline, around = 48) => new THREE.LatheGeometry(outline.map(([radius, y]) => new THREE.Vector2(radius, y)), around, PI)
/** A drum whose axis goes from the back to the front, between `from` and `to` on it: a joint that bends in the plane. */
const across = (radius, from, to, edge = 0.03) => turned(drum(radius, to - from, edge, from)).rotateX(PI / 2)
/** What is made standing in the plane, laid flat. */
const lying = (geometry) => geometry.rotateX(PI / 2)
const extruded = (shape, depth, edge, curve = 8) => new THREE.ExtrudeGeometry(shape, { depth: depth - 2 * edge, bevelThickness: edge, bevelSize: edge, bevelSegments: 3, curveSegments: curve }).translate(0, 0, edge - depth / 2)
/** A block, `width` by `height` as it is seen and `depth` deep, its corners rounded and its edges taken off, with round holes through it (`[x, y, radius]`). */
function block(width, height, depth, corner = 0.03, holes = []) {
  const edge = Math.min(corner, depth / 2, 0.02), w = width / 2 - edge, h = height / 2 - edge, r = Math.max(corner - edge, 0.002)
  const shape = new THREE.Shape().moveTo(-w + r, -h).lineTo(w - r, -h).absarc(w - r, -h + r, r, -PI / 2, 0).lineTo(w, h - r).absarc(w - r, h - r, r, 0, PI / 2)
    .lineTo(-w + r, h).absarc(-w + r, h - r, r, PI / 2, PI).lineTo(-w, -h + r).absarc(-w + r, -h + r, r, PI, 1.5 * PI)
  for (const [x, y, radius] of holes) shape.holes.push(new THREE.Path().absarc(x, y, radius + edge, 0, 2 * PI, true))
  return extruded(shape, depth, edge, holes.length ? 24 : 8)
}
/** A plate with one end round, about which something turns: a cheek of the fork that holds the wrist. */
function cheek(width, length, depth) {
  const edge = 0.015, r = width / 2 - edge
  return extruded(new THREE.Shape().moveTo(-r, -length).lineTo(r, -length).lineTo(r, 0).absarc(0, 0, r, 0, PI).lineTo(-r, -length), depth, edge, 16)
}

/** A picture drawn here rather than fetched: what the things of the bench are printed and grained with. */
function drawn(width, height, draw) {
  const canvas = Object.assign(document.createElement('canvas'), { width, height })
  draw(canvas.getContext('2d'), width, height)
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.anisotropy = 8
  return texture
}
/** White that fades from the middle out, by `[where, how much]`: a glow, or the shade under a thing. */
const faded = (...stops) => drawn(128, 128, (paint) => {
  const fade = paint.createRadialGradient(64, 64, 0, 64, 64, 64)
  for (const [where, much] of stops) fade.addColorStop(where, `rgba(255,255,255,${much})`)
  paint.fillStyle = fade
  paint.fillRect(0, 0, 128, 128)
})
/** Beech, its grain along the picture. */
const beech = () => {
  const wood = drawn(512, 256, (paint, width, height) => {
    paint.fillStyle = '#d3bc99'
    paint.fillRect(0, 0, width, height)
    for (let i = 0; i < 110; i++) {
      const y = rand(0, height), wave = rand(0.5, 4), phase = rand(0, 7), turns = Math.ceil(rand(0, 3))
      paint.strokeStyle = `rgba(${Math.random() < 0.6 ? '110,78,44' : '246,232,206'},${rand(0.08, 0.3)})`
      paint.lineWidth = rand(0.6, 2.6)
      paint.beginPath()
      for (let x = 0; x <= width; x += 16) paint.lineTo(x, y + Math.sin(x / width * 2 * PI * turns + phase) * wave)
      paint.stroke()
    }
    for (let i = 0; i < 500; i++) {
      paint.fillStyle = `rgba(110,74,38,${rand(0.08, 0.25)})`
      paint.fillRect(rand(0, width), rand(0, height), rand(3, 9), 1)
    }
  })
  wood.wrapS = wood.wrapT = THREE.RepeatWrapping
  wood.repeat.set(0.8, 1.7)
  return wood
}
/** What is printed on the beaker: a scale, a mark at each tube's worth, and the patch to write on. */
const scale = () => drawn(512, 512, (paint, width, height) => {
  const y = (up) => height * (1 - up / BEAKER.height)
  paint.fillStyle = paint.strokeStyle = 'rgba(255,255,255,.92)'
  paint.font = '600 34px "Helvetica Neue", Arial, sans-serif'
  paint.textBaseline = 'middle'
  for (let i = 1; i <= 14; i++) {
    const whole = i % 4 === 0
    paint.fillRect(70, y(BEAKER.floor + BEAKER.dose * i / 4) - (whole ? 3 : 2), whole ? 96 : i % 2 ? 40 : 62, whole ? 6 : 4)
    if (whole) paint.fillText(`${i * 25}`, 180, y(BEAKER.floor + BEAKER.dose * i / 4))
  }
  paint.fillText('ml', 70, y(BEAKER.height - 0.11))
  paint.fillStyle = 'rgba(255,255,255,.8)'
  paint.beginPath()
  paint.roundRect(300, y(0.78), 170, y(0.4) - y(0.78), 14)
  paint.fill()
  paint.font = '600 26px "Helvetica Neue", Arial, sans-serif'
  paint.fillText('BORO 3.3', 302, y(0.86))
})
/** The name on the arm, to be read from its shoulder to its elbow. */
const named = () => drawn(128, 1024, (paint, width, height) => {
  paint.translate(width / 2, height / 2)
  paint.rotate(-PI / 2)
  paint.fillStyle = '#2f6bff'
  paint.beginPath()
  paint.roundRect(-330, -22, 44, 44, 10)
  paint.fill()
  paint.fillStyle = '#30343b'
  paint.font = '700 62px "Helvetica Neue", Arial, sans-serif'
  paint.textBaseline = 'middle'
  paint.letterSpacing = '8px'
  paint.fillText('SCIENCELAB', -262, 4)
})
/** Smoke is not even: how much of a puff is there, from place to place on it. */
const wisps = () => {
  const uneven = drawn(256, 256, (paint, width, height) => {
    [4, 8, 16, 32].forEach((cells, i) => {
      const small = Object.assign(document.createElement('canvas'), { width: cells, height: cells }), dots = small.getContext('2d'), grey = dots.createImageData(cells, cells)
      for (let k = 0; k < grey.data.length; k += 4) grey.data.set([0, 0, 0, 255].fill(Math.random() * 255, 0, 3), k)
      dots.putImageData(grey, 0, 0)
      paint.globalAlpha = 1 / (i + 1)
      paint.drawImage(small, 0, 0, width, height)
    })
    paint.globalAlpha = 0.45
    paint.fillStyle = '#fff'
    paint.fillRect(0, 0, width, height)
  })
  uneven.colorSpace = THREE.NoColorSpace
  return uneven
}
/** What the blast leaves on the bench: soot, thickest in the middle, in streaks outwards. */
const soot = () => drawn(256, 256, (paint) => {
  const fade = paint.createRadialGradient(128, 128, 8, 128, 128, 128)
  for (const [where, much] of [[0, 0.95], [0.4, 0.82], [0.7, 0.4], [1, 0]]) fade.addColorStop(where, `rgba(26,22,20,${much})`)
  paint.fillStyle = fade
  paint.fillRect(0, 0, 256, 256)
  for (let i = 0; i < 90; i++) {
    const around = rand(0, 2 * PI), out = rand(70, 126)
    paint.strokeStyle = `rgba(24,20,18,${rand(0.03, 0.09)})`
    paint.lineWidth = rand(4, 12)
    paint.beginPath()
    paint.moveTo(128 + 30 * Math.cos(around), 128 + 30 * Math.sin(around))
    paint.lineTo(128 + out * Math.cos(around), 128 + out * Math.sin(around))
    paint.stroke()
  }
})

/**
 * What the shiny things mirror, which is not seen itself: a studio. The floor is as light as the page, the walls are
 * dim, so that what is round shows it, and the lamps are a wide one overhead, a tall one at each side, which draw a line of light
 * down what is round, a soft one at the right in front, and strips behind.
 */
function surroundings(renderer) {
  const room = new THREE.Scene(), dome = new THREE.SphereGeometry(40, 32, 24), tint = []
  for (let i = 0; i < dome.attributes.position.count; i++) {
    const up = dome.attributes.position.getY(i) / 40, light = 1.0 + (0.3 - 1.0) * smooth(-0.25, 0.02, up) + 0.3 * smooth(0.3, 1, up)
    tint.push(light, light, light * 1.03)
  }
  dome.setAttribute('color', new THREE.Float32BufferAttribute(tint, 3))
  room.add(new THREE.Mesh(dome, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide })))
  const lamp = (width, height, x, y, z, power) => {
    const panel = new THREE.Mesh(new THREE.PlaneGeometry(width, height), new THREE.MeshBasicMaterial({ color: new THREE.Color().setScalar(power), side: THREE.DoubleSide }))
    panel.position.set(x, y, z)
    panel.lookAt(0, 0, 0)
    room.add(panel)
  }
  lamp(20, 12, -2, 18, 4, 9)
  lamp(5, 22, -22, 6, 8, 14)
  lamp(3, 20, 21, 7, 9, 9)
  lamp(12, 12, 18, 8, 14, 3.2)
  lamp(24, 3, 4, 10, -24, 6)
  lamp(3, 14, 14, 4, -18, 5)
  const maker = new THREE.PMREMGenerator(renderer)
  const texture = maker.fromScene(room, 0.02).texture
  maker.dispose()
  return texture
}

/** Glass: clear where it is looked through, and seen where it is looked along and where a lamp is mirrored in it. */
function glassy(more) {
  const glass = new THREE.MeshPhysicalMaterial({ color: 0xe6f1f8, transparent: true, opacity: 0.02, roughness: 0.015, envMapIntensity: 2.4, side: THREE.DoubleSide, depthWrite: false, ...more })
  glass.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>',
      `float along = pow(1.0 - saturate(abs(dot(normal, normalize(vViewPosition)))), 3.5), shine = min(0.75, 0.5 * dot(totalSpecular, vec3(0.33)));
      outgoingLight = mix(outgoingLight * (1.0 - 0.6 * along), totalSpecular, shine);
      diffuseColor.a = saturate(diffuseColor.a + 0.6 * along + shine + dot(totalEmissiveRadiance, vec3(0.33)));
      #include <opaque_fragment>`)
  }
  glass.customProgramCacheKey = () => 'glass'
  return glass
}
/** A liquid with light in it: it is deeper in colour where it is looked along, and glows where it is looked into. */
function watery(more) {
  const fluid = new THREE.MeshPhysicalMaterial({ roughness: 0.12, clearcoat: 0.6, clearcoatRoughness: 0.1, ...more })
  fluid.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>
      float into = saturate(abs(dot(normal, normalize(vViewPosition))));
      totalEmissiveRadiance *= 0.25 + 0.75 * pow(into, 1.6);
      diffuseColor.rgb *= 0.62 + 0.38 * into;`)
  }
  fluid.customProgramCacheKey = () => 'watery'
  return fluid
}

/** A material whose instances each glow in a colour of their own, over what the lights make of them; `soft` ones are thinner towards their outline, as smoke is, and each as thin as it says. */
function glowing(material, soft) {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\nattribute vec4 glow;\nvarying vec4 vGlow;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlow = glow;')
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec4 vGlow;').replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vGlow.rgb;')
    if (soft) shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', 'diffuseColor.a *= vGlow.a * pow(saturate(abs(dot(normal, normalize(vViewPosition)))), 1.5);\n#include <opaque_fragment>')
  }
  material.customProgramCacheKey = () => `glow ${!!soft}`
  return material
}

/**
 * Many small things of one shape, drawn at once: drops, splinters, puffs. Each is where it is (`p`), as large as it is
 * (`s`), turned as it is (`q`), in its colour and its glow, as thin as it is (`thin`, of the `soft`), and moves itself in `step`, which says false when it is gone.
 * Those that are `soft` are seen through at their edges, so they are drawn from the farthest of `soft`, the camera, to the nearest.
 */
function swarm(scene, geometry, material, most, { shadow = false, soft } = {}) {
  geometry.setAttribute('glow', new THREE.InstancedBufferAttribute(new Float32Array(most * 4), 4))
  const mesh = new THREE.InstancedMesh(geometry, glowing(material, soft), most)
  mesh.frustumCulled = false
  mesh.castShadow = shadow
  mesh.setColorAt(0, WHITE)
  mesh.count = 0
  scene.add(mesh)
  const items = [], matrix = new THREE.Matrix4(), size = new THREE.Vector3(), still = new THREE.Quaternion(), glow = geometry.attributes.glow
  return {
    spawn(item) {
      if (items.length >= most) items.shift()
      items.push(item)
      return item
    },
    update(dt) {
      let count = 0
      for (const item of items) if (item.step(dt) !== false) items[count++] = item
      items.length = count
      if (soft) items.sort((one, other) => other.p.distanceToSquared(soft.position) - one.p.distanceToSquared(soft.position))
      items.forEach((item, i) => {
        if (typeof item.s === 'number') size.setScalar(item.s)
        else size.copy(item.s)
        mesh.setMatrixAt(i, matrix.compose(item.p, item.q ?? still, size))
        mesh.setColorAt(i, item.color)
        glow.setXYZW(i, item.glow?.r ?? 0, item.glow?.g ?? 0, item.glow?.b ?? 0, item.thin ?? 1)
      })
      mesh.count = count
      mesh.instanceMatrix.needsUpdate = mesh.instanceColor.needsUpdate = glow.needsUpdate = true
    },
  }
}

/** The colour a thing glows in by how hot it is, from 1 down to 0: white, yellow, orange, red, and out. */
const SMOKE = [new THREE.Color(0x9a938c), new THREE.Color(0x4a4441)]
const HEAT = [new THREE.Color(0.9, 0.08, 0.01), new THREE.Color(1, 0.42, 0.04), new THREE.Color(1, 0.9, 0.62)]
function heated(glow, heat) {
  if (heat > 0.6) glow.lerpColors(HEAT[1], HEAT[2], (heat - 0.6) / 0.4)
  else glow.lerpColors(HEAT[0], HEAT[1], clamp((heat - 0.2) / 0.4, 0, 1))
  return glow.multiplyScalar(3.2 * clamp(heat, 0, 1) ** 1.3)
}

/** Sets the bench up in `host`, behind `form`, which the blast shakes. */
export function start(host, form) {
  const make = (tag, name) => host.appendChild(Object.assign(document.createElement(tag), { className: name }))
  const dusk = make('div', 'lab-dusk')
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
  const canvas = host.appendChild(renderer.domElement)
  const hint = make('p', 'lab-hint'), flash = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'lab-flash' }))
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
  renderer.shadowMap.enabled = true
  renderer.toneMapping = THREE.NeutralToneMapping
  renderer.localClippingEnabled = true
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(VIEW.wide, 1, 1, 200)
  scene.environment = surroundings(renderer)
  scene.environmentIntensity = ROOM
  renderer.shadowMap.type = THREE.VSMShadowMap

  // A lamp at the upper left in front, which throws the shadows; a weak one at the right, which opens them; and one
  // behind, which draws the edges of things.
  const sky = new THREE.HemisphereLight(0xffffff, 0xe9e5df, 0.3), sun = new THREE.DirectionalLight(0xfff4e6, 3)
  const fill = new THREE.DirectionalLight(0xdbe7ff, 0.5), rim = new THREE.DirectionalLight(0xffffff, 1.4)
  sun.position.set(-5, 15, 11)
  sun.target.position.set(3, 0, 0)
  sun.castShadow = true
  sun.shadow.mapSize.set(2048, 2048)
  Object.assign(sun.shadow.camera, { left: -10, right: 10, top: 13, bottom: -8, near: 1, far: 45 })
  sun.shadow.bias = -0.0003
  sun.shadow.normalBias = 0.025
  sun.shadow.radius = 7
  sun.shadow.blurSamples = 16
  fill.position.set(12, 3, 10)
  rim.position.set(7, 8, -12)
  scene.add(sky, sun, sun.target, fill, rim)
  /** The lamps, and how bright each is when nothing is brewing. */
  const lamps = [sky, sun, fill, rim].map((light) => [light, light.intensity])

  const solid = (color, roughness, metalness = 0, more) => new THREE.MeshStandardMaterial({ color, roughness, metalness, ...more })
  const mat = {
    shell: new THREE.MeshPhysicalMaterial({ color: 0xe3e5e9, roughness: 0.46, clearcoat: 0.7, clearcoatRoughness: 0.08 }),
    graphite: solid(0x2b2e35, 0.46, 0.55), steel: solid(0xc6cad1, 0.22, 1), rubber: solid(0x141416, 0.92),
    top: new THREE.MeshPhysicalMaterial({ color: 0xf2f0ec, roughness: 0.4, clearcoat: 0.3, clearcoatRoughness: 0.35 }), frame: solid(0x383c43, 0.52, 0.4),
    wood: solid(0xffffff, 0.68, 0, { map: beech() }), seat: solid(0x7d5f3c, 0.85),
    led: new THREE.MeshStandardMaterial({ color: 0x111113, emissive: 0x7dd3fc, emissiveIntensity: 2 }),
  }
  const unshaded = (mesh) => { mesh.castShadow = mesh.receiveShadow = false; return mesh }
  /** The shade a thing that stands on something leaves around its foot, where no lamp reaches. */
  const shade = faded([0, 1], [0.45, 0.6], [1, 0])
  const shaded = (parent, x, y, z, width, depth, opacity) => {
    const mesh = unshaded(part(parent, new THREE.PlaneGeometry(width, depth).rotateX(-PI / 2), new THREE.MeshBasicMaterial({ map: shade, color: 0, transparent: true, opacity, depthWrite: false }), x, y, z))
    mesh.renderOrder = -1
    return mesh
  }
  const bolt = new THREE.CylinderGeometry(1, 1, 0.5, 6)
  /** Bolt heads in a circle about the upright axis. */
  const bolted = (parent, count, radius, y, size) => {
    for (let i = 0; i < count; i++) part(parent, bolt, mat.steel, radius * Math.cos(i / count * 2 * PI), y + size / 4, radius * Math.sin(i / count * 2 * PI)).scale.setScalar(size)
  }

  // The floor is the page itself: it only takes the shadows.
  const floor = part(scene, new THREE.PlaneGeometry(80, 50).rotateX(-PI / 2), new THREE.ShadowMaterial({ opacity: SHADOW }), 0, FLOOR)
  floor.castShadow = false

  // The bench: a top on a frame of dark tube, on feet. And the rack on it: a board the tubes stand on, and one with a
  // hole for each that holds them upright.
  const width = TABLE.x1 - TABLE.x0, depth = TABLE.z1 - TABLE.z0, middle = (TABLE.x0 + TABLE.x1) / 2, centre = (TABLE.z0 + TABLE.z1) / 2
  const legs = { x: [TABLE.x0 + 0.18, TABLE.x1 - 0.18], z: [TABLE.z0 + 0.17, TABLE.z1 - 0.17], top: -0.1, foot: FLOOR + 0.07 }
  part(scene, lying(block(width, depth, 0.1, 0.07)), mat.top, middle, -0.05, centre)
  for (const z of legs.z) part(scene, block(width - 0.36, 0.11, 0.06, 0.012), mat.frame, middle, -0.155, z)
  for (const x of legs.x) part(scene, block(0.06, 0.11, depth - 0.34, 0.012), mat.frame, x, -0.155, centre)
  for (const x of legs.x) {
    part(scene, block(0.06, 0.08, depth - 0.44, 0.012), mat.frame, x, FLOOR + 0.62, centre)
    for (const z of legs.z) {
      part(scene, lying(block(0.1, 0.1, legs.top - legs.foot, 0.022)), mat.frame, x, (legs.top + legs.foot) / 2, z)
      part(scene, new THREE.CylinderGeometry(0.022, 0.022, 0.05, 12), mat.steel, x, FLOOR + 0.05, z)
      part(scene, turned(drum(0.08, 0.03, 0.012), 24), mat.rubber, x, FLOOR, z)
      shaded(scene, x, FLOOR + 0.004, z, 0.6, 0.6, 0.4)
    }
  }
  part(scene, block(width - 0.46, 0.08, 0.06, 0.012), mat.frame, middle, FLOOR + 0.62, legs.z[0])
  const rackWidth = RACK.x1 - RACK.x0, rackMiddle = (RACK.x0 + RACK.x1) / 2
  part(scene, lying(block(rackWidth, 0.56, RACK.socket, 0.04)), mat.wood, rackMiddle, RACK.socket / 2, 0)
  part(scene, lying(block(rackWidth, 0.5, 0.07, 0.04, RACK.slots.map((x) => [x - rackMiddle, 0, 0.17]))), mat.wood, rackMiddle, RACK.ring - 0.035, 0)
  for (const x of [RACK.x0 + 0.04, RACK.x1 - 0.04]) part(scene, block(0.08, RACK.ring - 0.07 - RACK.socket, 0.46, 0.02), mat.wood, x, (RACK.socket + RACK.ring - 0.07) / 2, 0)
  for (const x of RACK.slots) part(scene, new THREE.CircleGeometry(0.135, 32).rotateX(-PI / 2), mat.seat, x, RACK.socket + 0.002, 0).castShadow = false
  shaded(scene, rackMiddle, 0.004, 0, rackWidth + 0.4, 1.0, 0.32)

  // The arm, from the floor up: a plate bolted down and a column on it; the turret that turns on the column; the
  // shoulder, whose upper arm goes up beside it, nearer the person; the elbow, whose forearm comes back to the middle;
  // the forearm that rolls; the fork in which the wrist bends; and the hand that turns, with a gripper of two fingers.
  // Each joint that bends is a drum across the arm, with a lid on its end.
  const name = named()
  /** The lid of a joint's drum, which faces along the joint's axis: a rim, bolts, and the arm's light in its middle. */
  function lid(parent, radius, y, z, facing = 1) {
    const made = group(parent, 0, y, z)
    made.rotation.x = facing * PI / 2
    part(made, turned(drum(radius, 0.05, 0.022)), mat.graphite)
    part(made, new THREE.TorusGeometry(radius * 0.64, 0.014, 8, 48).rotateX(PI / 2), mat.steel, 0, 0.05)
    part(made, new THREE.TorusGeometry(radius * 0.36, 0.013, 8, 40).rotateX(PI / 2), mat.led, 0, 0.052)
    bolted(made, 6, radius * 0.85, 0.05, 0.026)
  }
  const side = 0.73
  const foot = group(scene, ARM.x, 0, ARM.z)
  part(foot, turned(drum(1.12, 0.09, 0.03), 64), mat.graphite, 0, FLOOR)
  bolted(foot, 6, 0.95, FLOOR + 0.09, 0.07)
  part(foot, turned([[0, FLOOR + 0.09], [0.72, FLOOR + 0.09], [0.72, FLOOR + 0.13], ...Array.from({ length: 12 }, (_, i) => [0.44 + 0.26 * (1 - i / 11) ** 3, FLOOR + 0.14 + 0.7 * i / 11]),
    [0.43, -0.66], [0.47, -0.56], [0.52, -0.5], [0.52, -0.36], [0, -0.36]], 64), mat.shell)
  part(foot, turned(drum(0.6, 0.1, 0.02, -0.36), 64), mat.steel)
  bolted(foot, 8, 0.545, -0.26, 0.05)
  part(foot, turned(drum(0.47, 0.08, 0.01, -0.26)), mat.graphite)
  shaded(scene, ARM.x, FLOOR + 0.003, ARM.z, 3.6, 3.6, 0.5)
  const turret = group(foot, 0, -0.18), high = ARM.shoulder + 0.18
  part(turret, turned([[0, 0], ...arc(0.47, 0.03, 0.03, -PI / 2, 0), [0.5, 0.42], [0.48, 0.56], [0.44, 0.7], [0.43, high], [0, high]], 64), mat.shell)
  part(turret, across(0.46, -0.46, 0.44), mat.shell, 0, high)
  part(turret, across(0.435, 0.43, 0.49, 0.005), mat.graphite, 0, high)
  lid(turret, 0.37, high, -0.46, -1)
  const shoulder = group(turret, 0, high)
  part(shoulder, across(0.46, 0.48, 0.98), mat.shell)
  lid(shoulder, 0.37, 0, 0.98)
  part(shoulder, turned([[0, 0.2], [0.275, 0.2], [0.275, 0.5], [0.245, 0.95], [0.215, ARM.upper - 0.45], [0.215, ARM.upper - 0.2], [0, ARM.upper - 0.2]]), mat.shell, 0, 0, side)
  unshaded(part(shoulder, new THREE.CylinderGeometry(0.2215, 0.2465, 1.7, 24, 1, true, -0.58, 1.16), new THREE.MeshStandardMaterial({ map: name, transparent: true, roughness: 0.6, depthWrite: false }), 0, 1.85, side))
  part(shoulder, across(0.34, 0.5, 0.96), mat.shell, 0, ARM.upper)
  lid(shoulder, 0.27, ARM.upper, 0.96)
  const elbow = group(shoulder, 0, ARM.upper)
  part(elbow, across(0.315, 0.45, 0.51, 0.005), mat.graphite)
  part(elbow, across(0.34, -0.3, 0.46), mat.shell)
  lid(elbow, 0.27, 0, -0.3, -1)
  const near = ARM.fore * 0.42, far = ARM.fore - near
  part(elbow, turned([[0, 0.1], [0.225, 0.1], [0.225, 0.42], [0.195, 0.8], [0.19, near - 0.02], [0, near - 0.02]]), mat.shell)
  part(elbow, turned(drum(0.182, 0.05, 0.005, near - 0.025)), mat.graphite)
  const roll = group(elbow, 0, near)
  part(roll, turned([[0, 0.02], [0.19, 0.02], [0.186, 0.3], [0.165, far - 0.7], [0.165, far - 0.36], [0, far - 0.36]]), mat.shell)
  part(roll, block(0.34, 0.16, 0.52, 0.04), mat.shell, 0, far - 0.36)
  for (const z of [-0.215, 0.215]) {
    part(roll, cheek(0.34, 0.36, 0.09), mat.shell, 0, far, z)
    part(roll, across(0.1, 0, 0.035, 0.012), mat.steel, 0, far, z + Math.sign(z) * 0.045).rotation.x = z < 0 ? PI : 0
  }
  const bend = group(roll, 0, far)
  part(bend, across(0.155, -0.168, 0.168, 0.01), mat.graphite)
  part(bend, turned(drum(0.135, 0.3, 0.02)), mat.shell)
  const hand = group(bend)
  part(hand, turned(drum(0.125, 0.03, 0.004, 0.295)), mat.graphite)
  part(hand, turned(drum(0.15, 0.055, 0.012, 0.32)), mat.steel)
  part(hand, turned(drum(0.156, 0.03, 0.008, 0.375), 40), mat.led)
  part(hand, lying(block(1.0, 0.32, 0.19, 0.06)), mat.graphite, 0, 0.5)
  part(hand, lying(block(0.92, 0.075, 0.02, 0.01)), mat.steel, 0, 0.6)
  part(hand, lying(block(0.5, 0.03, 0.014, 0.006)), mat.led, 0, 0.6, -0.115)
  for (const x of [-0.42, 0.42]) part(hand, bolt, mat.steel, x, 0.6, 0.105).scale.setScalar(0.028)
  const fingers = [-1, 1].map((inner) => {
    const finger = group(hand)
    part(finger, lying(block(0.13, 0.15, 0.08, 0.02)), mat.steel, 0, 0.64)
    part(finger, lying(block(GAP.finger, 0.17, 0.62, 0.02)), mat.steel, 0, 0.9)
    part(finger, lying(block(0.03, 0.15, 0.34, 0.01)), mat.rubber, -inner * 0.05, ARM.tool)
    return finger
  })

  /**
   * Puts the arm's hand at a point of the plane, its fingers towards the person, turned by `turn` about the line from
   * the hand to them: the turret turns to the point, the shoulder and the elbow reach it, and the three joints of the
   * wrist make up for where the forearm points.
   */
  const pose = { a: 0, forearm: new THREE.Quaternion(), tool: new THREE.Quaternion(), rest: new THREE.Quaternion(), axis: new THREE.Vector3() }
  function reach(x, y, turn, opening) {
    const dx = x - ARM.x, dz = -ARM.tool - ARM.z, along = Math.hypot(dx, dz), up = y - ARM.shoulder
    const span = clamp(Math.hypot(along, up), 0.6, ARM.upper + ARM.fore - 0.01)
    const raised = Math.atan2(up, along) + Math.acos(clamp((ARM.upper ** 2 + span ** 2 - ARM.fore ** 2) / (2 * ARM.upper * span), -1, 1))
    const lowered = raised - PI + Math.acos(clamp((ARM.upper ** 2 + ARM.fore ** 2 - span ** 2) / (2 * ARM.upper * ARM.fore), -1, 1))
    turret.rotation.y = Math.atan2(-dz, dx)
    shoulder.rotation.z = raised - PI / 2
    elbow.rotation.z = lowered - raised
    // The wrist: what turns the forearm's direction into the hand's is a roll, a bend and a roll.
    pose.forearm.setFromAxisAngle(Y, turret.rotation.y).multiply(pose.rest.setFromAxisAngle(Z, lowered - PI / 2))
    pose.tool.setFromAxisAngle(Z, turn).multiply(pose.rest.setFromAxisAngle(X, PI / 2))
    const wrist = pose.forearm.clone().invert().multiply(pose.tool), axis = pose.axis.copy(Y).applyQuaternion(wrist)
    let b = Math.acos(clamp(axis.y, -1, 1)), a = Math.abs(b) > 1e-3 ? Math.atan2(axis.z, -axis.x) : pose.a
    // Of the two ways to get there, the one nearer to where the forearm is turned now.
    if (Math.abs(wrap(a - pose.a)) > PI / 2) [a, b] = [a + PI, -b]
    pose.a = a
    const rest = new THREE.Quaternion().setFromAxisAngle(Y, a).multiply(pose.rest.setFromAxisAngle(Z, b)).invert().multiply(wrist)
    const turn6 = pose.axis.copy(X).applyQuaternion(rest)
    roll.rotation.y = a
    bend.rotation.z = b
    hand.rotation.y = Math.atan2(-turn6.z, turn6.x)
    fingers[0].position.x = -(opening + GAP.finger) / 2
    fingers[1].position.x = (opening + GAP.finger) / 2
  }

  // The beaker: glass with a wall, a rim and a lip to pour from; what is printed on it; what is in it; and the light of
  // what is in it when that glows.
  const beaker = {
    group: group(scene, BEAKER.x, 0, 0), amounts: [0, 0, 0], shown: 0, mask: 0, state: 'calm', clock: 0, pop: 1, fizz: 0, over: 0, bubbles: 0, spit: 0, sunk: 0,
    color: new THREE.Color(0xffffff), target: new THREE.Color(), fluid: watery({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 0.12 }),
    surface: () => BEAKER.floor + beaker.shown,
    /** A reagent comes into the beaker. */
    take(kind, volume) { if (kind >= 0) beaker.amounts[kind] += volume },
  }
  const inside = BEAKER.radius - 0.035
  {
    const R = BEAKER.radius, H = BEAKER.height
    const glass = turned([[0, 0], ...arc(R - 0.07, 0.07, 0.07, -PI / 2, 0), [R, H - 0.08], [R + 0.03, H - 0.015], [R + 0.032, H], [R + 0.008, H - 0.004], [R - 0.03, H - 0.08],
      ...arc(R - 0.09, BEAKER.floor + 0.06, 0.06, 0, -PI / 2), [0, BEAKER.floor]], 72)
    // The lip: the rim is drawn out at one side.
    const rim = glass.attributes.position
    for (let i = 0; i < rim.count; i++) {
      const x = rim.getX(i), y = rim.getY(i), z = rim.getZ(i), r = Math.hypot(x, z), out = 0.1 * smooth(H - 0.2, H, y) ** 2 * Math.exp(-(((Math.atan2(z, x) - 0.3) / 0.3) ** 2))
      if (r > 0) rim.setXYZ(i, x * (1 + out / r), y - 0.2 * out, z * (1 + out / r))
    }
    unshaded(part(beaker.group, glass, glassy()))
    unshaded(part(beaker.group, new THREE.CylinderGeometry(R + 0.004, R + 0.004, H, 40, 1, true, -1.3, 1.8), new THREE.MeshStandardMaterial({ map: scale(), transparent: true, roughness: 0.7, depthWrite: false }), 0, H / 2))
    shaded(beaker.group, 0, 0.004, 0, 1.7, 1.7, 0.32)
  }
  beaker.liquid = part(beaker.group, new THREE.CylinderGeometry(inside, inside, 1, 48).translate(0, 0.5, 0), beaker.fluid, 0, BEAKER.floor)
  const halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: faded([0, 1], [0.25, 0.5], [1, 0]), blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, transparent: true, opacity: 0 }))
  const lamp = new THREE.PointLight(0xffffff, 0, 0, 2), fire = new THREE.PointLight(0xff8a2a, 0, 0, 2)
  scene.add(halo, lamp, fire)
  // What the blast leaves on the bench, and the ring that runs out from it.
  const flat = (more) => new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false, ...more })
  const scorch = unshaded(part(scene, new THREE.PlaneGeometry(1.9, 1.9).rotateX(-PI / 2), flat({ map: soot() }), BEAKER.x, 0.006, 0))
  const wave = unshaded(part(scene, new THREE.RingGeometry(0.9, 1, 64).rotateX(-PI / 2), flat({ color: 0xffffff }), BEAKER.x, 0.05, 0))

  const drops = swarm(scene, new THREE.SphereGeometry(1, 12, 10), new THREE.MeshPhysicalMaterial({ roughness: 0.12, clearcoat: 0.6 }), 600)
  const shards = swarm(scene, new THREE.TetrahedronGeometry(1), new THREE.MeshPhysicalMaterial({ color: 0xd8e8f6, transparent: true, opacity: 0.5, roughness: 0.04, envMapIntensity: 2 }), 160)
  const puffs = swarm(scene, new THREE.IcosahedronGeometry(1, 3), new THREE.MeshStandardMaterial({ roughness: 1, transparent: true, depthWrite: false, alphaMap: wisps() }), 420, { shadow: true, soft: camera })

  // What was spilt lies where it fell, and dries.
  const puddles = Array.from({ length: 16 }, () => {
    // No two of them have one outline.
    const round = new THREE.CircleGeometry(1, 48), rim = round.attributes.position, lobes = [rand(0, 7), rand(0, 7)]
    for (let i = 1; i < rim.count; i++) {
      const around = Math.atan2(rim.getY(i), rim.getX(i)), out = 1 + 0.12 * Math.sin(3 * around + lobes[0]) + 0.07 * Math.sin(5 * around + lobes[1])
      rim.setXY(i, rim.getX(i) * out, rim.getY(i) * out)
    }
    const mesh = part(scene, round.rotateX(-PI / 2), new THREE.MeshPhysicalMaterial({ roughness: 0.2, clearcoat: 0.5, clearcoatRoughness: 0.08, transparent: true, opacity: 0, depthWrite: false }))
    mesh.castShadow = false
    mesh.visible = false
    return { mesh, volume: 0, age: 99, radius: 0 }
  })
  const onTable = (x, z) => x > TABLE.x0 && x < TABLE.x1 && z > TABLE.z0 && z < TABLE.z1
  function spill(x, y, z, color, volume) {
    if (volume <= 0) return
    const level = y + 0.012
    let puddle = puddles.find((each) => each.mesh.visible && each.mesh.position.y === level && Math.hypot(each.mesh.position.x - x, each.mesh.position.z - z) < Math.max(0.3, each.radius * 1.2))
    if (puddle) puddle.mesh.material.color.lerp(color, volume / (puddle.volume + volume))
    else {
      puddle = puddles.reduce((oldest, each) => (!each.mesh.visible || each.age > oldest.age ? each : oldest))
      puddle.mesh.position.set(x, level, z)
      puddle.mesh.material.color.copy(color)
      puddle.mesh.visible = true
      puddle.volume = puddle.radius = 0
    }
    puddle.volume += volume
    puddle.age = 0
  }

  /** A drop of a reagent, or of nothing that counts (`kind` -1): it falls, and lands in the beaker, on the bench or on the floor. */
  function drop(x, y, z, vx, vy, vz, color, kind, volume, glow) {
    const p = new THREE.Vector3(x, y, z), v = new THREE.Vector3(vx, vy, vz)
    let within = beaker.state !== 'gone' && y < BEAKER.height && Math.hypot(x - BEAKER.x, z) < inside
    const size = rand(0.03, 0.046)
    // It is drawn out along its way: what runs is a thread, and what flies a streak.
    drops.spawn({ p, q: new THREE.Quaternion(), s: new THREE.Vector3(), color, glow, step(dt) {
      const before = p.y
      v.y -= G * dt
      p.addScaledVector(v, dt)
      const speed = v.length()
      this.s.set(size / (1 + 0.05 * speed), size * (1 + 0.22 * speed), size / (1 + 0.05 * speed))
      if (speed > 0) this.q.setFromUnitVectors(Y, spotted.copy(v).divideScalar(speed))
      if (beaker.state !== 'gone') {
        if (before >= BEAKER.height && p.y < BEAKER.height) within = Math.hypot(p.x - BEAKER.x, p.z) < inside
        if (within && p.y <= Math.max(beaker.surface(), BEAKER.floor + 0.02)) return (beaker.take(kind, volume), false)
      }
      if (before > 0 && p.y <= 0 && onTable(p.x, p.z)) return (spill(p.x, 0, p.z, color, volume), false)
      if (p.y <= FLOOR) return (spill(p.x, FLOOR, p.z, color, volume), false)
    } })
  }
  /** Glass that broke: splinters that fly, fall, bounce once and lie. */
  function splinter(x, y, z, count, force, vx = 0, vy = 0) {
    for (let i = 0; i < count; i++) {
      const p = new THREE.Vector3(x + rand(-0.1, 0.1), y + rand(-0.1, 0.1), z + rand(-0.1, 0.1))
      const v = new THREE.Vector3(vx * 0.4 + rand(-1, 1) * force, vy * 0.2 + rand(0.3, 1.2) * force, rand(-1, 1) * force)
      const q = new THREE.Quaternion().random(), spin = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3().randomDirection(), rand(0.1, 0.4))
      const size = new THREE.Vector3(rand(0.05, 0.13), rand(0.02, 0.05), rand(0.05, 0.12)), s = size.clone()
      let age = 0, lying = false
      shards.spawn({ p, q, s, color: WHITE, step(dt) {
        age += dt
        if (age > 4) return false
        s.copy(size).multiplyScalar(smooth(4, 3, age))
        if (lying) return
        v.y -= G * dt
        p.addScaledVector(v, dt)
        q.multiply(spin)
        const ground = onTable(p.x, p.z) && p.y > -0.3 ? 0 : FLOOR
        if (p.y < ground + 0.03 && v.y < 0) {
          p.y = ground + 0.03
          if (Math.abs(v.y) < 2.5) lying = true
          v.set(v.x * 0.5, -v.y * 0.3, v.z * 0.5)
        }
      } })
    }
  }

  // The tubes: the three of the rack, and any that sank into the beaker.
  const tubes = [], slots = [undefined, undefined, undefined], pending = []
  // Glass with a wall and a rim turned out, and the liquid that fills its bore.
  const wall = 0.022, bore = TUBE.radius - 0.028
  const tubeGlass = turned([...bowl(TUBE.radius), [TUBE.radius, TUBE.length - 0.06], [TUBE.radius + 0.028, TUBE.length - 0.008], [TUBE.radius + 0.024, TUBE.length], [TUBE.radius - wall + 0.006, TUBE.length - 0.012],
    [TUBE.radius - wall, TUBE.length - 0.06], ...bowl(TUBE.radius - wall, wall).reverse()], 32)
  const tubeLiquid = turned([...bowl(bore, 0.028), [bore, TUBE.length - 0.02], [0, TUBE.length - 0.02]], 28)
  function addTube(kind, slot) {
    // The liquid fills the tube's whole bore, and is cut off at its level: the level stays flat however the tube is held.
    const level = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0), color = REAGENTS[kind]
    const fluid = watery({ color, emissive: color, emissiveIntensity: 0.15, side: THREE.DoubleSide, clippingPlanes: [level] })
    const glass = glassy({ emissive: 0x60a5fa, emissiveIntensity: 0 })
    const body = group(scene, RACK.slots[slot], RACK.socket, 0), liquid = part(body, tubeLiquid, fluid)
    part(body, tubeGlass, glass).castShadow = false
    const tube = { kind, body, liquid, fluid, glass, plane: level, level: TUBE.full, state: 'rack', slot, pos: body.position, angle: 0, vel: new THREE.Vector3(), spin: 0,
      grip: 0, pop: 0, wait: 1.2, filling: false, low: 9, clock: 0 }
    slots[slot] = tube
    tubes.push(tube)
    return tube
  }
  function removeTube(tube) {
    scene.remove(tube.body)
    tube.fluid.dispose()
    tube.glass.dispose()
    tubes.splice(tubes.indexOf(tube), 1)
    if (tube.slot >= 0) slots[tube.slot] = undefined
  }
  /** A tube of the reagent comes back to the rack after a while: there is always one to take. */
  const restock = (kind, wait = 2.2) => pending.push({ kind, wait })
  /** The tube breaks where it is: its glass flies, and what it held splashes. */
  function shatter(tube) {
    const sin = Math.sin(tube.angle), cos = Math.cos(tube.angle), x = tube.pos.x - sin * TUBE.length / 2, y = tube.pos.y + cos * TUBE.length / 2
    splinter(x, y, tube.pos.z, 13, 2.6, tube.vel.x, tube.vel.y)
    const count = Math.round(6 + 22 * tube.level)
    for (let i = 0; i < count && tube.level > 0; i++) drop(x + rand(-0.15, 0.15), y + rand(-0.3, 0.3), tube.pos.z + rand(-0.1, 0.1),
      tube.vel.x * 0.3 + rand(-2.6, 2.6), rand(0.5, 4.5), rand(-2.2, 2.2), REAGENTS[tube.kind], tube.kind, tube.level / TUBE.full / count)
    removeTube(tube)
    restock(tube.kind)
  }
  /** The tube stands in the rack. */
  function seat(tube, slot) {
    Object.assign(tube, { state: 'rack', slot, wait: 1.2, spin: 0 })
    tube.vel.set(0, 0, 0)
    slots[slot] = tube
  }
  /** The tube fell into the beaker: what it held is in the beaker at once, and the tube leans in it. */
  function sink(tube) {
    beaker.take(tube.kind, tube.level / TUBE.full)
    for (let i = 0; i < 14; i++) drop(BEAKER.x + rand(-0.3, 0.3), beaker.surface() + 0.05, rand(-0.3, 0.3), rand(-1.5, 1.5), rand(2, 5), rand(-1.2, 1.2), REAGENTS[tube.kind], -1, 0)
    const side = beaker.sunk % 2 ? -1 : 1
    Object.assign(tube, { state: 'sunk', level: 0, rest: { x: side * 0.24, z: (beaker.sunk % 3 - 1) * 0.14, angle: side * 0.52 } })
    beaker.sunk++
    restock(tube.kind)
  }

  /** What stands under a stretch of the bench, by its height. An upright tube that is over an empty place of the rack goes down into it. */
  function under(x0, x1, upright) {
    let top = x1 > TABLE.x0 && x0 < TABLE.x1 ? 0 : FLOOR
    if (beaker.state !== 'gone' && x1 > BEAKER.x - BEAKER.radius - 0.04 && x0 < BEAKER.x + BEAKER.radius + 0.04) top = BEAKER.height
    if (x1 > RACK.x0 && x0 < RACK.x1) top = Math.max(top, upright && RACK.slots.some((x, i) => !slots[i] && Math.abs((x0 + x1) / 2 - x) < 0.07) ? RACK.socket : RACK.ring + 0.03)
    for (const tube of tubes) if (tube.state === 'rack' && x1 > tube.pos.x - TUBE.radius && x0 < tube.pos.x + TUBE.radius) top = Math.max(top, tube.pos.y + TUBE.length + 0.04)
    return top
  }

  // The hand: where it is and how it moves, what it holds, and what the person does.
  const pointer = { x: 0, y: 0, seen: false, moved: -99, form: false, down: false }
  const tcp = { x: HOME.x, y: HOME.y, vx: 0, vy: 0 }, kick = new THREE.Vector2()
  let tilt = 0, sway = 0, opening = GAP.open, held, reachable, stun = 0, clock = 0, blasted = false, grabbed = false, shake = 0
  /** How low the hand may be at a place: its fingers, or the tube it holds, clear what stands there. */
  function lowest(x) {
    if (!held) return Math.max(under(x - GAP.open / 2 - GAP.finger, x - GAP.open / 2, false), under(x + GAP.open / 2, x + GAP.open / 2 + GAP.finger, false)) + 0.1
    const sin = Math.sin(tilt), cos = Math.cos(tilt), above = TUBE.length - held.grip
    const ends = [held.grip * sin, -above * sin], low = Math.min(-held.grip * cos, above * cos) - TUBE.radius * Math.abs(sin)
    return under(x + Math.min(...ends) - TUBE.radius, x + Math.max(...ends) + TUBE.radius, Math.abs(tilt) < 0.35) - low + 0.02
  }
  const ray = new THREE.Raycaster(), plane = new THREE.Plane(Z, 0), spotted = new THREE.Vector3(), ndc = new THREE.Vector2()
  function steer(dt) {
    stun = Math.max(0, stun - dt)
    kick.multiplyScalar(Math.exp(-3 * dt))
    // Nobody at the bench: the arm waits over the rack.
    let tx = HOME.x + Math.sin(clock * 0.6) * 0.5 + kick.x, ty = HOME.y + Math.sin(clock * 0.95) * 0.22 + kick.y
    if (stun <= 0 && (held || (pointer.seen && !pointer.form && clock - pointer.moved < 14))) {
      ray.setFromCamera(ndc.set(pointer.x / innerWidth * 2 - 1, 1 - pointer.y / innerHeight * 2), camera)
      if (ray.ray.intersectPlane(plane, spotted)) [tx, ty] = [spotted.x, spotted.y]
    }
    // Near a tube to take, or a place to put one back, the hand lines itself up.
    if (!held && !pointer.down) for (const tube of tubes) if (tube.state === 'rack' && Math.abs(tx - tube.pos.x) < 0.3 && ty < tube.pos.y + TUBE.length + 0.5) tx = tube.pos.x
    if (held && Math.abs(tilt) < 0.35) RACK.slots.forEach((x, i) => { if (!slots[i] && Math.abs(tx - x) < 0.28 && ty - held.grip < RACK.ring + 0.6) tx = x })
    tx = clamp(tx, 1.2, 6.5)
    ty = clamp(ty, FLOOR + 0.6, 5.5)
    // As far as the arm is long.
    const most = Math.sqrt((ARM.upper + ARM.fore - 0.06) ** 2 - (ARM.tool + ARM.z) ** 2), out = Math.hypot(tx - ARM.x, ty - ARM.shoulder)
    if (out > most) [tx, ty] = [ARM.x + (tx - ARM.x) * most / out, ARM.shoulder + (ty - ARM.shoulder) * most / out]

    // Sideways first: what is in the way is gone over, not through.
    const follow = toward(12, dt), before = { ...tcp }
    const x = tcp.x + clamp((tx - tcp.x) * follow, -16 * dt, 16 * dt), need = lowest(x)
    let lifting = false
    if (tcp.y >= need - 1e-3) tcp.x = x
    else if (need - tcp.y < 0.12) [tcp.x, tcp.y] = [x, need]
    else lifting = Math.abs(tx - tcp.x) > 0.02
    tcp.y = Math.max(lifting ? tcp.y + 9 * dt : tcp.y + clamp((ty - tcp.y) * follow, -16 * dt, 16 * dt), lowest(tcp.x))
    tcp.vx += ((tcp.x - before.x) / dt - tcp.vx) * 0.4
    tcp.vy += ((tcp.y - before.y) / dt - tcp.vy) * 0.4

    // Over the beaker, and clear of its rim, a tube tips; and it swings a little behind the hand that carries it.
    let goal = 0
    if (held && beaker.state !== 'gone' && (tcp.y - held.grip > BEAKER.height - 0.03 || Math.abs(tilt) > 0.3))
      goal = -POUR * smooth(0.62, 0.26, Math.abs(tcp.x + (TUBE.length - held.grip) * 0.87 - BEAKER.x))
    sway += (clamp(-tcp.vx * 0.035, -0.3, 0.3) - sway) * toward(8, dt)
    tilt += ((held ? goal + sway : 0) - tilt) * toward(7, dt)
    opening += ((held ? TUBE.radius * 2 : pointer.down && stun <= 0 ? 0.14 : GAP.open) - opening) * toward(30, dt)
    reachable = held || stun > 0 ? undefined : tubes.find((tube) => tube.state === 'rack' && tube.pop >= 1 && Math.abs(tcp.x - tube.pos.x) < 0.13 && tcp.y < tube.pos.y + TUBE.length + 0.08)
    reach(tcp.x, tcp.y, tilt, opening)
  }
  function press() {
    pointer.down = true
    if (!reachable || held || stun > 0) return
    held = reachable
    slots[held.slot] = undefined
    Object.assign(held, { state: 'held', slot: -1, grip: clamp(tcp.y - held.pos.y, TUBE.length * 0.5, TUBE.length * 0.9), filling: false })
    grabbed = true
  }
  function release() {
    pointer.down = false
    if (!held) return
    const tube = held, slot = RACK.slots.findIndex((x, i) => !slots[i] && Math.abs(tube.pos.x - x) < 0.1)
    held = undefined
    // Near enough over an empty place of the rack, it is put back; anywhere else it is dropped, with the speed the hand had.
    if (slot >= 0 && Math.abs(tilt) < 0.4 && tube.pos.y < RACK.ring + 0.5) return seat(tube, slot)
    tube.state = 'falling'
    tube.vel.clampLength(0, 18)
    tube.spin = rand(-1.5, 1.5) - tcp.vx * 0.3
  }

  /** What a tube holds runs out of it while its mouth is lower than its liquid: faster the lower. */
  function pour(tube, dt) {
    if (tube.level <= 0) return
    const sin = Math.sin(tube.angle), cos = Math.cos(tube.angle), head = TUBE.radius * Math.abs(sin) - (1 - tube.level) * TUBE.length * cos
    if (head <= 0) return
    const out = Math.min(tube.level, Math.min(head * 5, 0.55) * dt), lip = sin > 0 ? -1 : 1, speed = 0.4 + 2 * Math.min(head, 0.5)
    tube.level -= out
    for (let i = 0; i < 4; i++) drop(tube.pos.x - sin * TUBE.length + lip * cos * TUBE.radius + rand(-0.015, 0.015), tube.pos.y + cos * TUBE.length + lip * sin * TUBE.radius, tube.pos.z + rand(-0.015, 0.015),
      tube.vel.x * 0.6 - sin * speed, tube.vel.y * 0.6 + cos * speed, tube.vel.z, REAGENTS[tube.kind], tube.kind, out / TUBE.full / 4)
  }
  /** A tube in the air: it falls, turning, until it meets something. */
  function fall(tube, dt) {
    tube.vel.y -= G * dt
    tube.pos.addScaledVector(tube.vel, dt)
    tube.angle += tube.spin * dt
    const sin = Math.sin(tube.angle), cos = Math.cos(tube.angle), mouthDown = cos < 0
    const low = Math.min(tube.pos.y, tube.pos.y + cos * TUBE.length) - TUBE.radius * Math.abs(sin), lowX = mouthDown ? tube.pos.x - sin * TUBE.length : tube.pos.x
    const midX = tube.pos.x - sin * TUBE.length / 2, was = tube.low, speed = Math.abs(tube.vel.y) + 0.3 * Math.hypot(tube.vel.x, tube.vel.z)
    tube.low = low
    if (beaker.state !== 'gone' && tube.vel.y < 0 && Math.abs(tube.pos.z) < BEAKER.radius && low < BEAKER.height) {
      const off = Math.abs(lowX - BEAKER.x)
      if (off < inside - TUBE.radius && low < BEAKER.height - 0.15) return sink(tube)
      if (off >= inside - TUBE.radius && off < BEAKER.radius + TUBE.radius && low > BEAKER.height - 0.4) return shatter(tube)
    }
    if (Math.abs(tube.pos.z) < 0.35 && lowX > RACK.x0 && lowX < RACK.x1 && low < RACK.ring + 0.03 && low > 0) {
      const slot = RACK.slots.findIndex((x, i) => !slots[i] && Math.abs(tube.pos.x - x) < 0.12)
      return slot >= 0 && Math.abs(wrap(tube.angle)) < 0.35 && speed < BREAKS * 1.2 ? seat(tube, slot) : shatter(tube)
    }
    if (was >= 0 && low < 0 && onTable(midX, tube.pos.z)) {
      if (speed > BREAKS) return shatter(tube)
      // It did not fall far: it lies down, and a tube that lies on a bench rolls.
      Object.assign(tube, { state: 'rolling', clock: 0, side: wrap(tube.angle) > 0 ? 1 : -1 })
      tube.vel.set(0, 0, 0)
    }
    if (low <= FLOOR) return shatter(tube)
    if (Math.abs(tube.pos.x) > 40) removeTube(tube), restock(tube.kind)
  }
  function tend(dt) {
    for (const tube of [...tubes]) {
      if (tube.state === 'rack') {
        tube.pos.lerp(spotted.set(RACK.slots[tube.slot], RACK.socket, 0), toward(20, dt))
        tube.angle = wrap(tube.angle) * (1 - toward(20, dt))
        tube.pop = Math.min(1, tube.pop + dt / 0.4)
        // An empty tube that was put back is filled again.
        if (tube.level < 0.04 && !tube.filling && (tube.wait -= dt) <= 0) tube.filling = true
        if (tube.filling && (tube.level = Math.min(TUBE.full, tube.level + 1.1 * dt)) >= TUBE.full) Object.assign(tube, { filling: false, wait: 1.2 })
      } else if (tube.state === 'held') {
        const x = tcp.x + tube.grip * Math.sin(tilt), y = tcp.y - tube.grip * Math.cos(tilt)
        tube.vel.lerp(spotted.set((x - tube.pos.x) / dt, (y - tube.pos.y) / dt, 0), 0.35)
        tube.pos.set(x, y, 0)
        tube.angle = tilt
      } else if (tube.state === 'falling') fall(tube, dt)
      else if (tube.state === 'rolling') {
        tube.clock += dt
        tube.angle += (tube.side * PI / 2 - tube.angle) * toward(14, dt)
        tube.pos.y += (TUBE.radius - tube.pos.y) * toward(14, dt)
        if (tube.clock > 0.35) tube.pos.z += (tube.vel.z = Math.min(2.4, tube.vel.z + 4 * dt)) * dt
        const midX = tube.pos.x - Math.sin(tube.angle) * TUBE.length / 2
        if (!onTable(midX, tube.pos.z)) Object.assign(tube, { state: 'falling', spin: rand(-3, 3), low: 9 })
      } else if (tube.state === 'sunk') {
        tube.pos.lerp(spotted.set(beaker.group.position.x + tube.rest.x, BEAKER.floor + 0.03, tube.rest.z), toward(14, dt))
        tube.angle += (tube.rest.angle - wrap(tube.angle)) * toward(14, dt)
      }
      if (!tubes.includes(tube)) continue
      if (tube.state !== 'rack') pour(tube, dt)
      tube.body.rotation.z = tube.angle
      tube.body.scale.setScalar(back(tube.pop))
      tube.liquid.visible = tube.level > 0.005
      tube.plane.constant = tube.pos.y + Math.cos(tube.angle) * (0.03 + tube.level * TUBE.length)
      tube.glass.emissiveIntensity += ((tube === reachable ? 0.22 : 0) - tube.glass.emissiveIntensity) * toward(14, dt)
    }
    // Tubes come back to the rack, while there is a beaker to pour into.
    for (const each of [...pending]) {
      if (beaker.state === 'gone' || (each.wait -= dt) > 0) continue
      const slot = !slots[each.kind] ? each.kind : slots.findIndex((tube) => !tube)
      if (slot < 0) continue
      pending.splice(pending.indexOf(each), 1)
      addTube(each.kind, slot)
    }
  }

  /** The three reagents are in: the blast, the cloud, and what it does to the bench. */
  function mushroom(scale) {
    const cap = (t) => ({ y: 0.5 + 6 * scale * (1 - Math.exp(-t / 1.15)) + 0.12 * t, major: (0.45 + 1.75 * (1 - Math.exp(-t / 0.9))) * scale, minor: (0.42 + 0.72 * (1 - Math.exp(-t / 1.0))) * scale })
    const turned = (t) => 7 * (1 - Math.exp(-t / 1.2)) + 0.45 * t
    const puff = (size, life, place) => {
      const p = new THREE.Vector3(), glow = new THREE.Color(), drift = rand(0.2, 1.1)
      let age = 0
      const item = puffs.spawn({ p, s: 0, q: new THREE.Quaternion().random(), glow, color: new THREE.Color().lerpColors(SMOKE[0], SMOKE[1], Math.random()), step(dt) {
        if ((age += dt) > life) return false
        heated(glow, place(p, age))
        // At its end a puff drifts up and away, wider and thinner, until nothing of it is left.
        const gone = smooth(life - 1.6, life, age)
        p.x += gone * drift
        p.y += gone * 0.9
        item.thin = (1 - gone) ** 1.3
        item.s = size * scale * (0.55 + 0.45 * (1 - Math.exp(-age / 1.1))) * back(Math.min(1, age / 0.3)) * (1 + 0.5 * gone)
      } })
    }
    // The cap: a ring of smoke that rolls, up through its middle and down its outside, as it rises and widens.
    for (let i = 0; i < 120; i++) {
      const around = rand(0, 2 * PI), from = rand(0, 2 * PI), off = rand(-0.12, 0.12)
      puff(rand(0.5, 0.9), rand(5.4, 6.3), (p, t) => {
        const { y, major, minor } = cap(t), angle = from - turned(t), out = major + minor * Math.cos(angle) + off
        p.set(BEAKER.x + out * Math.cos(around), y + minor * 0.8 * Math.sin(angle), out * Math.sin(around))
        return Math.exp(-t / 1.4) * (0.6 + 0.4 * Math.max(0, -Math.cos(angle)))
      })
    }
    // Its crown, the stem under it, and the dust that runs out over the bench.
    for (let i = 0; i < 54; i++) {
      const around = rand(0, 2 * PI), out = Math.sqrt(Math.random())
      puff(rand(0.7, 1.0), rand(5.4, 6.2), (p, t) => {
        const { y, major, minor } = cap(t)
        p.set(BEAKER.x + out * major * 0.95 * Math.cos(around), y + minor * (0.3 + 0.6 * (1 - out * out)), out * major * 0.95 * Math.sin(around))
        return Math.exp(-t / 1.0) * 0.85
      })
    }
    for (let i = 0; i < 76; i++) {
      const around = rand(0, 2 * PI), from = Math.random(), off = rand(0, 0.16)
      puff(rand(0.38, 0.62), rand(5.2, 5.9), (p, t) => {
        const { y, minor } = cap(t), up = (from + 0.22 * t) % 1, out = (0.16 + 0.34 * (2 * up - 1) ** 2 + off) * scale
        p.set(BEAKER.x + out * Math.cos(around), 0.2 + up * (y - minor * 0.5 - 0.2), out * Math.sin(around))
        return Math.exp(-t / 1.8) * (1 - 0.4 * up)
      })
    }
    for (let i = 0; i < 64; i++) {
      const around = rand(0, 2 * PI), far = rand(0.7, 1.2), rise = rand(0.1, 0.5)
      puff(rand(0.3, 0.52), rand(2.2, 3.1), (p, t) => {
        const out = (0.3 + 3.2 * far * (1 - Math.exp(-t / 0.45))) * scale
        p.set(BEAKER.x + out * Math.cos(around), 0.14 + rise * t, out * Math.sin(around))
        return Math.exp(-t / 0.35)
      })
    }
  }
  function blast() {
    blasted = true
    const total = beaker.amounts.reduce((sum, each) => sum + each, 0)
    Object.assign(beaker, { state: 'gone', clock: 0, shown: 0, mask: 0, sunk: 0, fizz: 0, over: 0 })
    beaker.amounts.fill(0)
    beaker.group.visible = false
    // Whatever stood on the bench is thrown off it, and the arm is thrown back.
    for (const tube of [...tubes]) {
      if (tube.state === 'sunk') { removeTube(tube); continue }
      if (tube.state === 'falling') continue
      if (tube.slot >= 0) slots[tube.slot] = undefined
      Object.assign(tube, { state: 'falling', slot: -1, spin: rand(-9, 9), low: 9, filling: false })
      tube.vel.set((Math.sign(tube.pos.x - BEAKER.x) || -1) * rand(2.5, 6), rand(7, 11), rand(-1, 3))
    }
    held = undefined
    splinter(BEAKER.x, 0.6, 0, 34, 7)
    for (let i = 0; i < 40; i++) drop(BEAKER.x + rand(-0.3, 0.3), rand(0.3, 1), rand(-0.3, 0.3), rand(-7, 7), rand(4, 15), rand(-6, 6), HEAT[2], -1, 0, heated(new THREE.Color(), rand(0.5, 1)))
    mushroom(clamp(0.86 + total * 0.05, 0.9, 1.1))
    scorch.material.opacity = 0.62
    wave.material.opacity = 0.8
    wave.scale.setScalar(0.4)
    shake = 0.45
    stun = 1.5
    kick.set(-1.7, 1.3)
    flash.animate([{ opacity: 0.95 }, { opacity: 0.8, offset: 0.12 }, { opacity: 0 }], { duration: 650, easing: 'ease-out' })
    form.animate(Array.from({ length: 9 }, (_, i) => ({ transform: i === 8 ? 'none' : `translate(${rand(-1, 1) * (16 - 2 * i)}px, ${rand(-1, 1) * (12 - 1.5 * i)}px) rotate(${rand(-1, 1) * (1.6 - 0.2 * i)}deg)` })), { duration: 700, easing: 'ease-out' })
  }

  /** The beaker: how full it is, what colour, and what the reagents in it do to each other. */
  const spare = new THREE.Color()
  function brew(dt) {
    const { amounts, fluid, color, target } = beaker, room = (BEAKER.height - 0.12 - BEAKER.floor) / BEAKER.dose
    let total = amounts[0] + amounts[1] + amounts[2], darkness = 0, glare = 0
    if (beaker.state === 'gone') {
      // After the blast: the fire dies down, the smoke clears, and the bench is laid out again.
      beaker.clock += dt
      fire.intensity = 700 * Math.exp(-beaker.clock / 0.5) + 90 * Math.exp(-beaker.clock / 1.8)
      fire.position.set(BEAKER.x, 1 + 3.5 * (1 - Math.exp(-beaker.clock / 1.2)), 1.5)
      wave.scale.setScalar(0.4 + 9 * (1 - Math.exp(-beaker.clock / 0.25)))
      wave.material.opacity = 0.8 * Math.exp(-beaker.clock / 0.2)
      darkness = 0.82 * smooth(4.8, 3.2, beaker.clock)
      if (beaker.clock > 5.6) {
        Object.assign(beaker, { state: 'calm', pop: 0 })
        beaker.group.visible = true
        fire.intensity = 0
        pending.forEach((each, i) => { each.wait = Math.min(each.wait, 0.2 + 0.18 * i) })
      }
    } else {
      // More than the beaker holds runs over its rim.
      if (total > room) {
        beaker.over += total - room
        amounts.forEach((each, i) => { amounts[i] = each * room / total })
        total = room
      }
      for (; beaker.over > 0.02; beaker.over -= 0.02) {
        const around = rand(0, 2 * PI), out = BEAKER.radius + 0.05
        drop(BEAKER.x + out * Math.cos(around), BEAKER.height, out * Math.sin(around), Math.cos(around) * 0.5, 0.4, Math.sin(around) * 0.5, color.clone(), -1, 0.02)
      }
      beaker.shown += (total * BEAKER.dose - beaker.shown) * toward(8, dt)
      const mask = amounts.reduce((sum, each, i) => sum | (each >= COUNTS ? 1 << i : 0), 0)
      if (mask !== beaker.mask && bits(mask) > 1) beaker.fizz = 1
      beaker.mask = mask
      beaker.fizz = Math.max(0, beaker.fizz - dt / 1.6)
      // One reagent keeps its colour, two turn into something else, and what is there too little to count only tints.
      if (mask) target.copy(MIXES[mask] ?? REAGENTS[Math.log2(mask)])
      else if (total > 0) target.setScalar(0).add(spare.copy(REAGENTS[0]).multiplyScalar(amounts[0] / total)).add(spare.copy(REAGENTS[1]).multiplyScalar(amounts[1] / total)).add(spare.copy(REAGENTS[2]).multiplyScalar(amounts[2] / total))
      let trace = 0
      amounts.forEach((each, i) => { if (mask && each > 0 && each < COUNTS) { target.lerp(REAGENTS[i], 0.4 * each / COUNTS); trace = Math.max(trace, each / COUNTS) } })
      let bubbling = bits(mask) > 1 ? 5 + 70 * beaker.fizz + 40 * trace : 0, spitting = 0, tremble = 0.012 * beaker.fizz
      if (mask === 7 && beaker.state === 'calm') Object.assign(beaker, { state: 'brewing', clock: 0 })
      if (beaker.state === 'brewing') {
        // The three of them: darker at first, then hotter and brighter, shaking, until it goes.
        const heat = Math.min(1, (beaker.clock += dt) / BREW)
        if (heat < 0.45) target.lerpColors(MIXES[7], HEAT[1], heat / 0.45)
        else target.lerpColors(HEAT[1], HEAT[2], (heat - 0.45) / 0.55)
        glare = heat * heat
        darkness = 0.82 * smooth(0, 0.75, heat)
        bubbling = 30 + 170 * heat
        spitting = heat > 0.3 ? 60 * glare : 0
        tremble = 0.004 + 0.035 * glare
        if (heat >= 1) return blast()
      }
      color.lerp(target, toward(beaker.state === 'brewing' ? 10 : total < 0.12 ? 60 : 3.5, dt))
      fluid.color.copy(color)
      fluid.emissive.copy(color)
      fluid.emissiveIntensity = 0.12 + 0.5 * beaker.fizz + 6 * glare
      beaker.pop = Math.min(1, beaker.pop + dt / 0.45)
      beaker.group.scale.setScalar(back(beaker.pop))
      beaker.group.position.set(BEAKER.x + Math.sin(clock * 61) * tremble, 1.4 * (1 - beaker.pop) ** 2, 0)
      beaker.group.rotation.z = Math.sin(clock * 47) * tremble * 0.7
      beaker.liquid.visible = beaker.shown > 0.01
      beaker.liquid.scale.y = Math.max(0.01, beaker.shown)
      // Bubbles break on the top of what reacts, and what brews spits.
      for (beaker.bubbles += bubbling * dt; beaker.bubbles > 1; beaker.bubbles--) {
        const around = rand(0, 2 * PI), out = Math.sqrt(Math.random()) * (inside - 0.06), p = new THREE.Vector3(BEAKER.x + out * Math.cos(around), beaker.surface(), out * Math.sin(around))
        const size = rand(0.025, 0.06) * (1 + glare), life = rand(0.25, 0.5)
        let age = 0
        const item = drops.spawn({ p, s: 0, color: color.clone().lerp(WHITE, 0.55), glow: glare ? color.clone().multiplyScalar(2 * glare) : undefined, step(dt) {
          if ((age += dt) > life) return false
          p.y += 0.25 * dt
          item.s = size * Math.sin(age / life * PI * 0.9 + 0.1)
        } })
      }
      for (beaker.spit += spitting * dt; beaker.spit > 1; beaker.spit--)
        drop(BEAKER.x + rand(-0.3, 0.3), beaker.surface(), rand(-0.3, 0.3), rand(-1.6, 1.6), rand(3, 5 + 6 * glare), rand(-1.2, 1.2), HEAT[2], -1, 0, color.clone().multiplyScalar(2.5))
    }
    // What glows lights the bench, and the room goes dark around it.
    halo.position.set(BEAKER.x, beaker.surface() + 0.1, 0.6)
    halo.scale.setScalar(1.5 + 7 * glare)
    halo.material.opacity = glare
    halo.material.color.copy(color)
    lamp.position.set(BEAKER.x, beaker.surface() + 0.4, 0.4)
    lamp.color.copy(color)
    lamp.intensity = 90 * glare
    scorch.material.opacity = beaker.state === 'gone' ? scorch.material.opacity : Math.max(0, scorch.material.opacity - dt / 5)
    for (const [light, day] of lamps) light.intensity = day * (1 - 0.88 * darkness)
    scene.environmentIntensity = ROOM * (1 - 0.85 * darkness)
    floor.material.opacity = SHADOW * (1 - darkness)
    dusk.style.opacity = darkness
    host.style.setProperty('--dusk', darkness.toFixed(3))
  }

  /** What the page says under the bench: what there is to do next. */
  function told() {
    if (beaker.state === 'gone') return '……'
    if (beaker.state === 'brewing') return '不太妙'
    const there = bits(beaker.mask), trace = beaker.amounts.some((each) => each > 0 && each < COUNTS)
    if (there === 2) return trace ? '还差一点……' : '颜色变了。要是三种都加进去呢？'
    if (there === 1) return '再加一种试剂看看'
    if (held) return '移到烧杯上方，试管会自己倾斜；中途松手，试管会掉下去'
    if (blasted) return '实验台已复原'
    return grabbed ? '把试剂倒进烧杯里' : '移动鼠标控制机械臂，按住左键抓起试管'
  }

  // Where the bench is in the window: to the left of the form, as large as the room there and the window's height allow.
  const home = new THREE.Vector3()
  function layout() {
    const wide = innerWidth, high = innerHeight, scale = Math.min(high / 13.2, (wide / 2 - 200) / 7.4), left = (wide / 2 - 190) / 2 + 10
    const x = 2.75 + (wide / 2 - left) / scale, y = 0.13 * high / scale, away = high / 2 / scale / Math.tan(VIEW.wide / 2 * PI / 180), down = VIEW.down * PI / 180
    renderer.setSize(wide, high, false)
    camera.aspect = wide / high
    camera.updateProjectionMatrix()
    camera.position.copy(home.set(x, y + away * Math.sin(down), away * Math.cos(down)))
    camera.lookAt(x, y, 0)
    camera.updateMatrixWorld()
  }
  at = (x, y) => {
    const seen = new THREE.Vector3(x, y, 0).project(camera)
    return [(seen.x + 1) / 2 * innerWidth, (1 - seen.y) / 2 * innerHeight]
  }
  addEventListener('resize', layout)
  layout()

  addEventListener('pointermove', (event) => Object.assign(pointer, { x: event.clientX, y: event.clientY, seen: true, moved: clock, form: !!event.target.closest?.('.sign') }))
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return
    Object.assign(pointer, { x: event.clientX, y: event.clientY, seen: true, moved: clock, form: false })
    canvas.setPointerCapture(event.pointerId)
    event.preventDefault()
    press()
  })
  for (const name of ['pointerup', 'pointercancel', 'blur']) addEventListener(name, release)
  document.documentElement.addEventListener('pointerleave', () => { pointer.seen = !!held })

  REAGENTS.forEach((_, kind) => { addTube(kind, kind).pop = 1 })
  const room = matchMedia('(min-width: 1000px) and (min-height: 600px)')
  let last = performance.now(), said
  function frame(now) {
    requestAnimationFrame(frame)
    const dt = clamp((now - last) / 1000, 0.001, 1 / 30)
    last = now
    if (!room.matches) return
    clock += dt
    steer(dt)
    tend(dt)
    brew(dt)
    drops.update(dt)
    shards.update(dt)
    puffs.update(dt)
    for (const puddle of puddles) {
      if (!puddle.mesh.visible) continue
      puddle.age += dt
      // On the bench a puddle is no wider than the bench leaves it room.
      const spot = puddle.mesh.position, edge = spot.y > FLOOR + 1 ? Math.min(spot.x - TABLE.x0, TABLE.x1 - spot.x, spot.z - TABLE.z0, TABLE.z1 - spot.z) : 9
      puddle.radius += (Math.min(0.9 * Math.sqrt(puddle.volume), edge) - puddle.radius) * toward(6, dt)
      puddle.mesh.scale.setScalar(Math.max(0.01, puddle.radius))
      puddle.mesh.material.opacity = 0.88 * smooth(11, 8, puddle.age)
      puddle.mesh.visible = puddle.age < 11
    }
    // The hand's light says what the hand does; the pointer too.
    const brewing = beaker.state === 'brewing'
    mat.led.emissive.setHex(stun > 0 ? 0x3f3f46 : brewing ? 0xff3b30 : held ? 0x4ade80 : reachable ? 0xfacc15 : 0x7dd3fc)
    mat.led.emissiveIntensity = brewing ? 1.5 + 2.5 * (Math.sin(clock * (8 + 14 * beaker.clock / BREW)) > 0) : 2
    canvas.style.cursor = held ? 'grabbing' : reachable ? 'grab' : 'default'
    if (said !== (said = told())) hint.textContent = said
    shake *= Math.exp(-4.5 * dt)
    camera.position.set(home.x + rand(-1, 1) * shake, home.y + rand(-1, 1) * shake, home.z)
    renderer.render(scene, camera)
  }
  requestAnimationFrame(frame)
}
