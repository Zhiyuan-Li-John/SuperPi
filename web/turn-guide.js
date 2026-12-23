/** One stop per saved user message in the main chat. Keep pointer capture on the
 * strip itself: activity updates rebuild the rows even while someone is dragging. */
export function turnGuide(guide, scroller, timeline, earlier) {
  const marks = guide.querySelector('.turn-marks'), preview = guide.querySelector('.turn-preview')
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  let rows = [], current = -1, over = -1, press, frame

  // In long histories several prompts can share a mark. Keep the full range for scrubbing and keys.
  const slot = index => Math.round(index * (marks.childElementCount - 1) / (rows.length - 1))
  const label = row => row.querySelector('.bubble').textContent.trim().replace(/\s+/g, ' ')
    || row.querySelector('.sent-file')?.textContent || '附件'

  function announce() {
    const index = document.activeElement === guide && over >= 0 ? over : current
    if (!rows[index]) return
    guide.setAttribute('aria-valuenow', index + 1)
    guide.setAttribute('aria-valuetext', `第 ${index + 1} 条，${label(rows[index]).slice(0, 100)}`)
  }
  function highlight(index) {
    marks.querySelector('.over')?.classList.remove('over')
    over = index
    if (document.activeElement === guide) announce()
    preview.hidden = index < 0
    if (preview.hidden) return
    const mark = marks.children[slot(index)]
    mark.classList.add('over')
    preview.style.top = `${mark.offsetTop + mark.offsetHeight / 2}px`
    preview.firstElementChild.textContent = label(rows[index]).slice(0, 300)
  }

  function follow() {
    if (guide.hidden || frame !== undefined) return
    const end = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 2
    guide.classList.toggle('at-end', end)
    // Find the question that begins the answer at the reading edge, even for a very long answer.
    const edge = scroller.getBoundingClientRect().top + 40
    let low = 0, high = rows.length
    while (low + 1 < high) {
      const mid = (low + high) >> 1
      if (rows[mid].getBoundingClientRect().top <= edge) low = mid
      else high = mid
    }
    const index = end ? rows.length - 1 : low
    if (current === index) return
    current = index
    marks.querySelector('.current')?.classList.remove('current')
    marks.children[slot(index)].classList.add('current')
    announce()
  }

  function layout() {
    frame = undefined
    const height = scroller.clientHeight, bottom = scroller.scrollHeight - height
    // On small screens a newly visible guide reserves a little room for a finger. Keep the last line in view.
    const pinned = guide.hidden && bottom - scroller.scrollTop < 2
    guide.hidden = rows.length < 2 || height < 60 || bottom <= 1
    if (guide.hidden) {
      press = undefined
      guide.classList.remove('dragging')
      highlight(-1)
      return
    }
    const available = Math.floor(height * .65)
    const count = Math.min(rows.length, Math.max(2, Math.floor(available / 5)))
    guide.style.height = `${count * Math.min(10, Math.floor(available / count))}px`
    guide.style.top = `${scroller.offsetTop + height / 2}px`
    guide.setAttribute('aria-valuemax', rows.length)
    if (marks.childElementCount !== count) marks.replaceChildren(...Array.from({ length: count }, () => document.createElement('i')))
    if (pinned) scroller.scrollTop = scroller.scrollHeight
    current = -1
    follow()
    if (over >= 0) highlight(over)
  }
  const schedule = () => { frame ??= requestAnimationFrame(layout) }
  const resize = new ResizeObserver(schedule)
  resize.observe(timeline)
  resize.observe(scroller)
  scroller.addEventListener('scroll', follow, { passive: true })

  function jump(index, smooth, commit = true) {
    if (!rows[index]) return
    const offset = rows[index].getBoundingClientRect().top - scroller.getBoundingClientRect().top
    const top = scroller.scrollTop + offset - 24
    // A page can begin halfway through a reply. Anchor its first prompt before prepending more history.
    scroller.scrollTo({ top, behavior: smooth && index > 0 && !reduced.matches ? 'smooth' : 'instant' })
    if (!index && commit) void earlier()
  }
  function point(event) {
    const bounds = guide.getBoundingClientRect()
    const step = bounds.height / marks.childElementCount
    const index = Math.round((event.clientY - bounds.top - step / 2) / (bounds.height - step) * (rows.length - 1))
    return Math.max(0, Math.min(index, rows.length - 1))
  }
  guide.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return
    event.preventDefault()
    guide.setPointerCapture(event.pointerId)
    press = { id: event.pointerId, y: event.clientY }
    highlight(point(event))
  })
  guide.addEventListener('pointermove', event => {
    if (!event.isPrimary || guide.hidden) return
    const index = point(event)
    if (index !== over) highlight(index)
    if (!press || press.id !== event.pointerId) return
    if (!press.dragging && Math.abs(event.clientY - press.y) < 3) return
    press.dragging = true
    guide.classList.add('dragging')
    if (press.index !== index) jump(index, false, false)
    press.index = index
  })
  guide.addEventListener('pointerup', event => {
    if (press?.id === event.pointerId) jump(point(event), !press.dragging)
  })
  guide.addEventListener('lostpointercapture', event => {
    if (press?.id !== event.pointerId) return
    press = undefined
    guide.classList.remove('dragging')
    if (event.pointerType !== 'mouse' || !guide.matches(':hover')) highlight(-1)
  })
  guide.addEventListener('pointerleave', () => { if (!press) highlight(-1) })
  guide.addEventListener('wheel', event => {
    if (event.ctrlKey || !event.deltaY) return
    event.preventDefault()
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroller.clientHeight : 1
    scroller.scrollBy(0, event.deltaY * unit)
  }, { passive: false })
  guide.addEventListener('focus', () => highlight(current))
  guide.addEventListener('blur', () => { highlight(-1); announce() })
  guide.addEventListener('keydown', event => {
    if (event.key === 'Escape') return guide.blur()
    const from = over < 0 ? current : over
    const next = { ArrowUp: from - 1, ArrowDown: from + 1, Home: 0, End: rows.length - 1, Enter: from }[event.key]
    if (next === undefined) return
    event.preventDefault()
    highlight(Math.max(0, Math.min(next, rows.length - 1)))
    jump(over, !event.repeat)
  })

  return enabled => {
    const selected = rows[over]?.dataset.line
    rows = enabled ? [...timeline.querySelectorAll('.row.user[data-line]')] : []
    if (rows.length < 2) guide.hidden = true
    over = selected ? rows.findIndex(row => row.dataset.line === selected) : -1
    if (over < 0) highlight(-1)
    schedule()
  }
}
