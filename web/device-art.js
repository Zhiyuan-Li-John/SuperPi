const shapes = {
  add: '<path d="M5 12h14M12 5v14"/>',
  next: '<path d="m9 5 7 7-7 7"/>',
  back: '<path d="m15 5-7 7 7 7"/>',
  x: '<path d="m6 6 12 12M6 18 18 6"/>',
  more: '<g fill="currentColor" stroke="none"><circle cx="4.5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19.5" cy="12" r="1.6"/></g>',
  laptop: '<rect x="3.6" y="4.1" width="16.8" height="12.8" rx="1.7"/><path d="M1.4 18.9h21.2m-19.7.8h18.2"/>',
  desktop: '<rect x="2.2" y="3.5" width="19.6" height="13.3" rx="1.9"/><path d="M8 20.5h8M12 17v3"/>',
  cloud: '<path d="M7 18.3h11a4.2 4.2 0 0 0 .6-8.36A6.6 6.6 0 0 0 6 9.2a4.57 4.57 0 0 0 1 9.1Z"/>',
  shield:
    '<path d="M12 2.4C8.9 4.3 6.3 5.1 3.9 5.7v5.5c0 4.3 3 8 8.1 10.4 5.1-2.4 8.1-6.1 8.1-10.4V5.7C17 5 14.8 4 12 2.4Z"/><path d="m8.7 11.7 2.3 2.4 4.6-5"/>',
  note: '<rect x="3.8" y="3" width="16.4" height="18" rx="3.1"/><path d="M8 8h8m-8 4h8m-8 4h4.6"/>',
  info: '<circle cx="12" cy="12" r="9.1"/><path d="M12 16v-5h-1.3M10.6 16h2.8"/><circle cx="11.9" cy="7.6" r="1.1" fill="currentColor" stroke="none"/>',
  refresh: '<path d="M20 11a8.1 8.1 0 1 0-2.1 6.6M20 4.5v6.6h-6.5"/>',
  bin: '<path d="M3.5 6.5h17M9 6V3h6v3M6 7l.8 13a1 1 0 0 0 1 1h8.4a1 1 0 0 0 1-1L18 7m-8 4v6m4-6v6"/>',
  ok: '<path d="m4 12 5 5L20 6"/>',
}
export function icon(name, size = 20) {
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${size <= 18 ? 1.9 : 1.6}" stroke-linecap="round" stroke-linejoin="round">${shapes[name]}</svg>`
}
let artId = 0
export function folder(work = false) {
  const id = 'f' + ++artId
  return `<svg aria-hidden="true" viewBox="0 0 38 32" width="34" height="30">
 <defs><linearGradient id="${id}" x2="0" y2="1"><stop stop-color="#9bd6fc"/><stop offset=".05" stop-color="#82c8fa"/><stop offset="1" stop-color="#509ced"/></linearGradient></defs>
 <path d="M2 7a3 3 0 0 1 3-3h9.2c2 0 3.1 2.8 5.2 2.8H33a3 3 0 0 1 3 3V26a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3Z" fill="#508eda" stroke="#3c7bcc" stroke-width=".5"/>
 <rect x="3" y="8.2" width="32" height="17" fill="#eff9ff" rx="2"/>
 <rect x="1.7" y="9.2" width="34.6" height="20" rx="2.9" fill="url(#${id})" stroke="#3075c3" stroke-opacity=".35" stroke-width=".55"/>
 ${work ? '<path d="m14.4 19 4.6-4.1 4.6 4.1M15.6 18.6v4h2.3v-2.5h2.2v2.5h2.3v-4" fill="none" stroke="#2366aa" stroke-opacity=".7" stroke-width="1.45" stroke-linejoin="round" stroke-linecap="round"/>' : ''}</svg>`
}
// Device artwork stays sharp at toolbar and full display sizes.
export function art(kind, gray = false) {
  const id = 's' + ++artId,
    laptop = kind === 'laptop',
    cloud = kind === 'cloud'
  const gradients = `<defs>
 <linearGradient id="case" x2="1" y2="0"><stop stop-color="#787e8a"/><stop offset=".025" stop-color="#e0e4ec"/><stop offset=".065" stop-color="#9ca1af"/><stop offset=".27" stop-color="#e8eaf2"/><stop offset=".63" stop-color="#ced1da"/><stop offset=".94" stop-color="#a0a5b0"/><stop offset=".98" stop-color="#e3e6ed"/><stop offset="1" stop-color="#737581"/></linearGradient>
 <linearGradient id="wall" x1="1" x2=".15" y2=".8"><stop stop-color="#eef4ff"/><stop offset=".48" stop-color="#9eacfd"/><stop offset="1" stop-color="#43469e"/></linearGradient>
 <linearGradient id="dusk" x1=".2" y1=".9" x2=".74" y2=".11"><stop stop-color="#202464"/><stop offset=".5" stop-color="#4659ca"/><stop offset=".74" stop-color="#969bf7"/><stop offset="1" stop-color="#fce4f9"/></linearGradient>
 <linearGradient id="wave" x1=".35" y1=".25" x2=".73" y2=".85"><stop stop-color="#f6ecff"/><stop offset=".18" stop-color="#c2c3ff"/><stop offset=".46" stop-color="#939efa"/><stop offset=".8" stop-color="#4c5bca"/><stop offset="1" stop-color="#32398f"/></linearGradient>
 <linearGradient id="top" x1=".2" y1=".12" x2=".9" y2=".93"><stop stop-color="#faf2ff"/><stop offset=".21" stop-color="#cacbff"/><stop offset=".53" stop-color="#8d9dff"/><stop offset=".87" stop-color="#5265df"/><stop offset="1" stop-color="#3946ac"/></linearGradient>
 <radialGradient id="shade"><stop stop-color="#26345f" stop-opacity=".31"/><stop offset="1" stop-color="#3e4d7b" stop-opacity="0"/></radialGradient>
 <clipPath id="clip"><rect x="33" y="10" width="174" height="111" rx="5"/></clipPath>
 </defs>`
  const content = cloud
    ? `<ellipse cx="120" cy="135" rx="102" ry="9" fill="url(#shade)"/><path d="M63 124c-55 0-55-70-9-76 24-68 110-52 118 0 57-4 67 76 4 76Z" fill="url(#wall)"/><path d="M27 96q45-85 108-16t82 7q-9 37-44 37H64q-29-1-37-28" fill="url(#wave)"/>`
    : `<ellipse cx="120" cy="141" rx="121" ry="7" fill="url(#shade)"/>
 ${laptop ? '' : '<path d="M109 103h22l3 32 10 5H96l10-5Z" fill="url(#case)"/>'}
 <g ${laptop ? '' : 'transform="translate(-9 1) scale(1.075 .87)"'}>
 <rect x="28.5" y="5.5" rx="8.2" width="183" height="128" fill="#16181f" stroke="#9ca2ae" stroke-width="1.55"/>
 <g clip-path="url(#clip)">
 <rect x="33" y="10" width="174" height="111" fill="url(#wall)"/>
 <path d="M25 24C96 16 70 88 155 66Q211 52 215-1V140H25Z" fill="url(#dusk)"/>
 <path d="M210 5C142 55 185 119 32 73V122H211Z" fill="url(#wave)"/>
 <path d="M15 115C50 91 74 28 118 43S161 121 225 65V134H15Z" fill="url(#top)"/>
 <path d="M14 140C53 125 79 36 117 44S130 142 222 86V145H14Z" fill="url(#dusk)"/>
 <path d="M35 140Q92 43 115 68T172 130Z" fill="url(#wave)" opacity=".8"/>
 ${laptop ? '<path d="M107 9h26v4q0 3-3 3h-20q-3 0-3-3Z" fill="#16181f"/>' : ''}</g></g>
 ${laptop ? '<rect x="28" y="127" width="184" height="5" rx="2" fill="#1f2128"/><path d="M5 131h230v3q-4 6-15 6H20q-11 0-15-6Z" fill="url(#case)" stroke="#888c94" stroke-width=".7"/><path d="M101 131h38q-1 3-5 3h-28q-4 0-5-3" fill="#888e9c"/><path d="M7 135h226l-8 4H16Z" fill="#252834" opacity=".3"/>' : '<path d="M94 140h52" stroke="#737884" stroke-width="2.3" stroke-linecap="round"/>'}`
  return `<svg class="hero" aria-hidden="true" viewBox="0 0 240 150" ${gray ? 'style="filter:saturate(.25)"' : ''}>${(gradients + content).replaceAll('id="', 'id="' + id).replaceAll('url(#', 'url(#' + id)}</svg>`
}
