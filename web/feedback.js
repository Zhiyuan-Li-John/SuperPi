// The compact button belongs to a rendered reply. The editor belongs to the
// page, so incoming messages cannot replace a draft while it is being typed.
const labels = {
  up: { solved: '解决了我的问题', instructions: '遵循了我的指示', quality: '代码/输出质量好', speed: '快速高效', initiative: '有帮助的自主行为', other: '其他' },
  down: { incorrect: '不正确或不完整', instructions: '没有遵循我的指示', scope: '偏题 / 超出范围', context: '丢失上下文', performance: '速度慢或有故障', safety: '安全或法律问题', other: '其他' },
}

export function replyFeedback({ api, el, icon, thumbUp, thumbDown }) {
  const thumbs = { up: icon(thumbUp), down: icon(thumbDown) }
  const names = { up: '有帮助', down: '没有帮助' }
  const both = icon(`<g transform="scale(.65)" stroke-width="2.15">${thumbUp}</g><g transform="translate(8.4 8.4) scale(.65)" stroke-width="2.15">${thumbDown}</g>`)
  const check = icon('<path d="m5 12 4.5 4.5L19 7"/>')
  const ratings = new Map()
  const notice = el('div', 'rating-notice')
  notice.setAttribute('role', 'status')
  document.body.append(notice)
  let timer, draft
  function toast(text) {
    clearTimeout(timer)
    notice.replaceChildren(el('span', '', check), document.createTextNode(text))
    notice.classList.add('visible')
    timer = setTimeout(() => notice.classList.remove('visible'), 2200)
  }
  function paint(button) {
    const target = button.dataset.ratingTarget
    const editing = draft?.target === target
    const rating = editing ? draft.rating : ratings.get(target)
    if (button.dataset.rating !== (rating ?? '')) {
      button.innerHTML = thumbs[rating] ?? both
      button.dataset.rating = rating ?? ''
      button.ariaLabel = rating ? `${names[rating]}，修改反馈` : '反馈'
    }
    button.setAttribute('aria-expanded', String(editing || !!button.popoverTargetElement?.matches(':popover-open')))
  }
  const refresh = () => document.querySelectorAll('[data-rating-target]').forEach(paint)
  async function load() {
    // Only the choice is needed for the toolbar. Fetch private notes on edit.
    const { ratings: saved } = await api('/api/feedback')
    for (const { target, rating } of saved) if (!ratings.has(target)) ratings.set(target, rating)
    refresh()
  }
  function edit(target, rating, opener) {
    if (draft) return
    notice.classList.remove('visible')
    draft = { target, rating }
    refresh()
    const url = '/api/feedback?target=' + encodeURIComponent(target)
    const saved = ratings.get(target)
    const form = el('form', 'rating-form', `
      <header><h2 id="rating-title">${saved ? '修改反馈' : '提交反馈'}</h2>
        <button type="button" aria-label="关闭反馈" class="rating-close">${icon('<path d="M6 6l12 12M6 18 18 6"/>')}</button></header>
      <div class="rating-reasons" role="group" aria-label="${names[rating]}的原因，可多选"></div>
      <textarea aria-label="反馈详情" placeholder="填写详情（选填）" maxlength="2000" rows="4"></textarea>
      <p class="rating-hint">反馈将用于改进 ScienceLab，请勿填写敏感信息。<button type="button" aria-expanded="false" aria-controls="rating-privacy">了解更多</button></p>
      <p class="rating-hint" id="rating-privacy" hidden>提交后，评价和说明会关联到这条回答，不会随附整段对话或文件。你可以随时在原回答下修改或撤回。</p>
      <p class="rating-error" role="alert" hidden></p>
      <footer><button type="button" class="rating-remove" hidden>撤回反馈</button><button class="rating-send" disabled>提交</button></footer>`)
    const dialog = el('dialog', 'rating-dialog')
    dialog.setAttribute('aria-labelledby', 'rating-title')
    const reasons = form.querySelector('.rating-reasons'), details = form.querySelector('textarea')
    const submit = form.querySelector('.rating-send'), remove = form.querySelector('.rating-remove')
    const close = form.querySelector('.rating-close'), error = form.querySelector('.rating-error')
    const selected = new Set()
    let working = false, reading = false
    function update() {
      for (const b of reasons.children) b.setAttribute('aria-pressed', String(selected.has(b.value)))
      submit.disabled = working || reading || (!selected.size && !details.value.trim())
      submit.textContent = working ? '保存中…' : saved ? '保存' : '提交'
      remove.hidden = !saved
      close.disabled = working
      for (const control of [...reasons.children, details, remove]) control.disabled = working || reading
    }
    function failure(message) {
      error.hidden = false
      error.textContent = message
    }
    for (const [code, label] of Object.entries(labels[rating])) {
      const b = el('button', '', icon('<path d="M5 12h14M12 5v14"/>') + check + label)
      b.type = 'button'
      b.value = code
      b.onclick = () => {
        if (selected.has(code)) selected.delete(code)
        else selected.add(code)
        update()
      }
      reasons.append(b)
    }
    const more = form.querySelector('.rating-hint button'), privacy = form.querySelector('#rating-privacy')
    more.onclick = () => {
      privacy.hidden = !privacy.hidden
      more.setAttribute('aria-expanded', String(!privacy.hidden))
    }
    details.oninput = update
    function dismiss() {
      if (working) return
      dialog.close()
      dialog.remove()
      draft = undefined
      refresh()
      if (opener.isConnected) opener.focus({ preventScroll: true })
    }
    close.onclick = dismiss
    dialog.oncancel = event => { event.preventDefault(); dismiss() }
    dialog.onclick = e => {
      const box = dialog.getBoundingClientRect()
      if (e.target === dialog && (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)) dismiss()
    }
    async function save(clear) {
      if (reading || working || (!clear && submit.disabled)) return
      working = true
      error.hidden = true
      update()
      try {
        if (clear) await api(url, 'DELETE')
        else await api(url, 'PUT', { rating, tags: [...selected], comment: details.value.trim() })
        ratings.set(target, clear ? null : rating)
        working = false
        dismiss()
        toast(clear ? '已撤回反馈' : saved ? '已更新反馈' : '感谢你的反馈')
      } catch (err) {
        working = false
        update()
        failure(err instanceof TypeError || err instanceof SyntaxError ? '保存失败，请检查网络后重试。' : err.message || '保存失败，请重试。')
      }
    }
    form.onsubmit = e => { e.preventDefault(); void save(false) }
    remove.onclick = () => save(true)
    dialog.append(form)
    document.body.append(dialog)
    reading = saved === rating
    update()
    dialog.showModal()
    if (reading) {
      details.placeholder = '正在读取反馈…'
      void api(url).then(({ feedback }) => {
        if (!dialog.isConnected) return
        if (feedback?.rating === rating) {
          for (const tag of feedback.tags) selected.add(tag)
          details.value = feedback.comment
        }
        details.placeholder = '填写详情（选填）'
        reading = false
        update()
      }, () => failure('暂时无法读取原反馈，请关闭后重试。'))
    }
  }

  function attach(bar, target) {
    const button = bar.querySelector('[data-menu=feedback]')
    if (!target) { button.remove(); return }
    button.dataset.ratingTarget = target
    const menu = el('div', 'reply-menu')
    menu.popover = 'auto'
    button.popoverTargetElement = menu
    paint(button)
    menu.onbeforetoggle = event => {
      const open = event.newState === 'open'
      button.setAttribute('aria-expanded', String(open || draft?.target === target))
      if (!open) return
      menu.replaceChildren()
      for (const [vote, name] of Object.entries(names)) {
        const chosen = ratings.get(target) === vote
        const item = el('button', '', thumbs[vote] + name + (chosen ? check : ''))
        item.type = 'button'
        item.setAttribute('aria-pressed', String(chosen))
        item.onclick = () => { menu.hidePopover(); edit(target, vote, button) }
        menu.append(item)
      }
      const rect = button.getBoundingClientRect()
      const above = rect.top > 108 && rect.bottom + 108 > (bar.closest('.scroll')?.getBoundingClientRect().bottom ?? innerHeight)
      menu.style.left = `${Math.max(8, Math.min(rect.left - 4, innerWidth - 192))}px`
      menu.style.top = above ? 'auto' : `${rect.bottom + 5}px`
      menu.style.bottom = above ? `${innerHeight - rect.top + 5}px` : 'auto'
    }
    bar.append(menu)
  }
  return { attach, load }
}
