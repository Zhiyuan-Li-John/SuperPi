// The sign-in page and workspace use the same display preference on this browser.
const appearance = document.getElementById('appearance')
function setTheme(theme) {
  const chosen = ['light', 'dark'].includes(theme) ? theme : 'system'
  document.documentElement.style.colorScheme = chosen === 'system' ? 'light dark' : chosen
  if (appearance) appearance.value = chosen
}
try { setTheme(localStorage.getItem('sciencelab.appearance')) } catch { setTheme('system') }
appearance?.addEventListener('change', () => {
  setTheme(appearance.value)
  try { localStorage.setItem('sciencelab.appearance', appearance.value) } catch { /* Browser storage is optional. */ }
})

// Build the decorative backdrop only on the welcome and sign-in screens.
export function showSilk(host) {
  if (host.querySelector('.silk')) return
  const silk = document.createElement('div')
  silk.className = 'silk'
  silk.setAttribute('aria-hidden', 'true')
  silk.innerHTML = `<svg viewBox="0 0 1024 408" preserveAspectRatio="none">
        <defs>
          <linearGradient id="sd-platinum" x1="0" y1="0" x2="1" y2=".25">
            <stop stop-color="#c6c4e1"/><stop offset=".28" stop-color="#f5e3de"/><stop offset=".6" stop-color="#cec9e7"/><stop offset="1" stop-color="#868fbc"/>
          </linearGradient>
          <linearGradient id="sd-ice" x1="0" y1=".5" x2="1" y2=".3">
            <stop stop-color="#a09ac0"/><stop offset=".49" stop-color="#d4c8d8"/><stop offset=".75" stop-color="#8d8ab5"/><stop offset="1" stop-color="#afb6dd"/>
          </linearGradient>
          <linearGradient id="sd-pearl" x1="0" y1="0" x2=".94" y2=".24">
            <stop stop-color="#ffefd9"/><stop offset=".18" stop-color="#fff7ef"/><stop offset=".73" stop-color="#ffeced"/><stop offset="1" stop-color="#dfe2ff"/>
          </linearGradient>
          <filter id="sd-grain"><feTurbulence type="fractalNoise" baseFrequency=".82" numOctaves="3" stitchTiles="stitch"/></filter>
        </defs>
        <g class="fabric"></g>
        <rect width="100%" height="100%" filter="url(#sd-grain)" opacity=".13" style="mix-blend-mode:soft-light"/>
      </svg>`
  let art = ''
  // Interpolate the contour lines between two cubic curves. Keep this static
  // so the backdrop never needs an animation loop or a GPU context.
  const curve = (v) => `M-20 ${v[0]} C${v.slice(1, 7).join(' ')} S${v.slice(7).join(' ')}`
  function band(a, b, hue, intensity, lit) {
    const contours = []
    for (let i = 0; i <= 116; i++) {
      const r = i / 116, f = r * r * (3 - 2 * r)
      const values = a.map((p, j) => Math.round((p + (b[j] - p) * f) * 10) / 10)
      const opacity = (intensity * (.15 + .85 * (1 - r) ** 1.8) * (.72 + .28 * Math.sin(i * 1.91))).toFixed(3)
      contours.push(`<path d="${curve(values)}" opacity="${opacity}"/>`)
    }
    art += `<g stroke="url(#sd-${hue})" fill="none" stroke-width="1.13">${contours.join('')}</g>`
    if (lit) art += `<path d="${curve(a)}" fill="none" stroke="#fff" opacity=".94" stroke-width="1.35"/>`
  }
  const crest = [196,163,102,323,396,609,297,905,22,1050,71]
  art+='<path d="'+curve(crest)+' V445 H-20Z" fill="url(#sd-platinum)" opacity=".48"/>'
  band(crest,[46,197,154,395,455,639,366,932,245,1050,52],'ice',.65,true)
  band([119,141,168,385,445,645,318,893,126,1050,154],[275,85,119,360,373,690,375,860,260,1050,123],'platinum',.65,false)
  band([264,127,73,370,284,550,333,903,361,1050,222],[319,186,45,387,310,569,356,888,378,1050,384],'pearl',.93,true)
  band([352,140,154,388,402,575,354,917,363,1050,243],[414,129,264,456,456,650,382,897,339,1050,362],'ice',.82,false)
  band([278,218,158,351,428,644,383,869,288,1050,340],[417,239,227,482,471,659,405,884,341,1050,416],'platinum',.62,true)
  band([375,166,327,316,479,645,383,883,221,1050,285],[433,231,350,356,503,640,408,918,364,1050,411],'pearl',.89,true)
  silk.querySelector('.fabric').innerHTML = art
  host.prepend(silk)
}

for (const mark of document.querySelectorAll('.knot')) {
  mark.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch') return
    const rect = mark.getBoundingClientRect()
    mark.style.setProperty('--x', (2 * (event.clientX - rect.left) / rect.width - 1).toFixed(2))
  })
  mark.addEventListener('pointerleave', () => mark.style.removeProperty('--x'))
  mark.addEventListener('click', () => {
    mark.classList.remove('shine')
    void mark.offsetWidth
    mark.classList.add('shine')
  })
  mark.addEventListener('animationend', () => mark.classList.remove('shine'))
}
