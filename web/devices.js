import { art, folder, icon } from './device-art.js'

const systems = { darwin: 'macOS', windows: 'Windows', linux: 'Linux' }
const cloud = { key: 'cloud', name: '云端环境', kind: 'cloud', os: 'Linux', online: true }
const offerKey = (name) => 'superpi.install.' + name
const platformKey = (name) => 'superpi.os.' + name
const defaultSystem = () => (/Windows/i.test(navigator.userAgent) ? 'windows' : /Mac/i.test(navigator.userAgent) ? 'darwin' : 'linux')

/** The device list also feeds the composer and project picker. Only the server commits a change.
 * Keep forms outside the list so that a heartbeat doesn't destroy a draft or selected installation command. */
export function devicePanel(shell, { api, pickFolder, copyText, markdown, looked, escape, time, changed }) {
  const esc = (value) => escape(String(value ?? ''))
  const main = shell.querySelector('.device-content'),
    nav = shell.querySelector('nav'),
    foot = shell.querySelector('footer'),
    modal = shell.querySelector('dialog'),
    feedback = shell.querySelector('.feedback')
  const $ = (id) => modal.querySelector('#' + id)
  let devices = [],
    chosen,
    all = false,
    raw,
    shown,
    timer,
    read = 0,
    busy = false,
    beat = 0,
    flow,
    editing,
    os,
    initialFolder
  const find = (name) => devices.find((d) => d.name === name)
  const limits = () => raw.limits ?? { folders: 50, requirements: 4000, note: 200 }
  const policy = (d) => all || d.auto
  const describe = (item) => {
    const [platform, cpu] = item.system?.split('-') ?? []
    const mac = platform === 'darwin'
    const kind = mac ? 'laptop' : 'desktop'
    const os = systems[platform] ?? systems[sessionStorage.getItem(platformKey(item.name))] ?? '待识别'
    const chip = mac ? (cpu === 'arm64' ? 'Apple 芯片' : cpu === 'x64' ? 'Intel' : '') : cpu === 'arm64' ? 'ARM64' : cpu
    return {
      ...item,
      key: item.name,
      kind,
      os,
      chip,
      work: item.folder ?? '',
      folders: item.folders ?? [],
      stage: !item.bound ? 2 : !item.settledAt ? 3 : 0,
      seen: item.online ? '' : time(item.seen),
      auto: !!raw.access?.devices?.[item.name]?.auto,
    }
  }
  const normalized = (d, path) => (d.os === 'Windows' ? path.replaceAll('\\', '/').toLowerCase() : path).replace(/(.)\/+$/, '$1')
  const direct = (d, f) => policy(d) || f.write || !!f.inside
  const basename = (path) => path.split(/[\\/]/).filter(Boolean).pop() || path
  const title = (d) => (d.stage === 2 ? '待安装' : d.stage === 3 ? '待设置' : d === cloud ? '可用' : d.online ? '在线' : '离线')
  const dot = (d) => `<i aria-hidden="true" class="dot ${d.stage ? 'wait' : d.online ? 'live' : ''}"></i>`
  const arrow = icon('next', 14).replace('<svg ', '<svg class="arrow" ')
  const button = (act, txt, cls = 'btn', attrs = '') => `<button type="button" class="${cls}" data-do="${act}" ${attrs}>${txt}</button>`
  const group = (html) => `<div class="group">${html}</div>`
  const section = (name, rows, extra = '') =>
    `<section class="section"><div class="sectionHead"><h2>${name}</h2>${extra}</div>${group(rows)}</section>`
  const val = (text = '', warn = false) => `<span class="val ${warn ? 'amber' : ''}">${text}${arrow}</span>`
  const copy = (name, hint = '', path = false) =>
    `<span class="copy"><b>${name}</b>${hint ? `<small class="${path ? 'path' : ''}">${hint}</small>` : ''}</span>`
  const row = (act, pic, name, hint, end = '', warn = false, path = false) =>
    button(act, `<span class="pic">${pic}</span>${copy(name, hint, path)}${val(end, warn)}`, 'device-row')
  function toast(text) {
    clearTimeout(timer)
    feedback.textContent = text
    feedback.classList.add('show')
    timer = setTimeout(() => feedback.classList.remove('show'), 2450)
  }
  function sidebar() {
    const list = (items) =>
      items
        .map((d) =>
          button(
            'select',
            icon(d.kind, 23) +
              copy(
                `<span class="truncate">${esc(d.name)}</span>`,
                `${dot(d)}${title(d)}<span aria-hidden="true">·</span>${!d.stage && !d.online && d.seen ? esc(d.seen) : esc(d.os)}`,
              ),
            'target',
            `data-id="${esc(d.key)}" ${d === chosen ? 'aria-current="page"' : ''}`,
          ),
        )
        .join('')
    const active = devices.filter((d) => !d.stage),
      pending = devices.filter((d) => d.stage)
    nav.innerHTML =
      (active.length ? `<div class="groupHead">我的设备<span>${active.filter((d) => d.online).length} 台在线</span></div>` + list(active) : '') +
      (pending.length ? '<div class="groupHead">待接入</div>' + list(pending) : '') +
      (raw.cloud ? '<div class="groupHead">云端</div>' + list([cloud]) : '')
    foot.hidden = !devices.length && !all
    foot.innerHTML = button(
      'global',
      icon('shield', 20) + `<span>所有设备授权</span><span class="right ${all ? 'amber' : ''}">${all ? '自动批准' : '按设备'}</span>${arrow}`,
      'global',
    )
  }
  function details(d) {
    const controls =
      d === cloud
        ? ''
        : `<div class="controls">${button('test', d.online ? '测试连接' : '重新检测')}${button('more', icon('more', 19), 'round', 'aria-label="更多操作"')}</div>`
    const bar = `<div class="bar mobile">${button('list', icon('back', 18) + '设备', 'link')}${controls}</div>`
    const head = `<header class="headLine">${art(d.kind, !d.online)}<div class="identity">
 <div class="titleLine"><h1>${esc(d.name)}</h1><span class="device-status">${dot(d)}${title(d)}</span></div>
 <p class="spec">${d === cloud ? 'Linux · 默认执行环境' : esc([d.os, d.chip].filter(Boolean).join(' · '))}</p></div>${controls}</header>`
    if (d === cloud)
      return (
        bar +
        '<div class="wrap">' +
        head +
        section(
          '使用方式',
          `<div class="device-row"><span class="pic">${icon('cloud', 23)}</span>${copy('在云端运行', '未指定设备的任务默认在这里运行，关闭个人电脑后仍可继续。')}</div>
 <div class="device-row"><span class="pic">${folder(true)}</span>${copy('项目文件', '文件保存在云端，与个人电脑上的文件分开。')}</div>`,
        ) +
        '<p class="device-note">所有设备授权仅用于你接入的电脑。</p></div>'
      )
    const dirs = [{ path: d.work, write: true }, ...d.folders]
      .map((f, i) =>
        row(
          'folder-' + i,
          folder(!i),
          `<span class="truncate">${esc(basename(f.path))}</span>${i ? '' : '<span class="caption">工作目录</span>'}`,
          esc(f.path),
          direct(d, f) ? '可直接写入' : '写入前询问',
          false,
          true,
        ),
      )
      .join('')
    const summary = all ? '由「所有设备授权」统一管理' : d.auto ? '此设备上的写入和系统更改无需确认' : '写入其他目录或更改系统前询问'
    const settings =
      row('access', icon('shield', 23), '操作授权', summary, policy(d) ? '自动批准' : '按需询问', policy(d)) +
      row('requirements', icon('note', 23), '工作要求', esc(d.requirements) || '添加这台电脑上的工作偏好') +
      row('info', icon('info', 23), '设备信息', esc(d.host) || '查看系统与机器概况', '', false, true)
    return (
      bar +
      `<div class="wrap">${head}${!d.online ? `<p class="context">${d.seen ? '上次在线于' + esc(d.seen) + '。' : ''}设备离线时无法执行任务或浏览新的文件夹。${button('help', '连接帮助', 'link')}</p>` : ''}
 ${section('文件夹', dirs, d.online ? button('addFolder', icon('add', 17) + '添加文件夹', 'link') : '')}
 ${section('设备设置', settings)}</div>`
    )
  }
  function pendingView(d) {
    return `<div class="bar mobile">${button('list', icon('back', 18) + '设备', 'link')}</div>
 <div class="device-empty">${art(d.kind)}<h2>${esc(d.name)}</h2><p>${d.os} · ${title(d)}${d.stage === 3 && !d.online ? ' · 离线' : ''}</p>
 ${button('resume', d.stage === 2 ? '继续安装' : '设置工作目录', 'btn primary')}${button('remove', '取消接入', 'link red')}</div>`
  }
  function draw() {
    const current = JSON.stringify([chosen?.key, devices, raw.cloud, all])
    if (current === shown) return
    shown = current
    const active = document.activeElement
    const mainKey = main.contains(active) ? active.dataset.do : null
    const navKey = nav.contains(active) ? active.dataset.id : null
    const wasGlobal = foot.contains(active)
    sidebar()
    main.innerHTML = !chosen
      ? `<div class="device-empty">${art('laptop')}<h2>接入你的第一台电脑</h2><p>添加设备后，就能在这台电脑上运行任务。</p>${button('add', '添加设备', 'btn primary')}</div>`
      : chosen.stage
        ? pendingView(chosen)
        : details(chosen)
    if (mainKey) [...main.querySelectorAll('[data-do]')].find((b) => b.dataset.do === mainKey && b.offsetWidth)?.focus({ preventScroll: true })
    if (navKey) [...nav.children].find((b) => b.dataset.id === navKey)?.focus({ preventScroll: true })
    if (wasGlobal) foot.querySelector('button')?.focus({ preventScroll: true })
  }
  function select(d) {
    chosen = d
    draw()
    shell.classList.add('detail')
    main.scrollTop = 0
    main.focus({ preventScroll: true })
  }
  function sheet(name, content, actions = '', sub = '', wide = false) {
    flow = undefined
    modal.installUrl = undefined
    modal.className = wide ? 'wide' : ''
    modal.innerHTML = `<div class="modalHead"><div>${sub ? '<small>' + esc(sub) + '</small>' : ''}<h2 id="device-sheet-title">${esc(name)}</h2></div>${button('close', icon('x', 16), 'round', 'aria-label="关闭"')}</div>
 <div class="modalBody">${content}</div><div class="error" role="alert" hidden></div>${actions ? '<div class="actions">' + actions + '</div>' : ''}`
    if (!modal.open) modal.showModal()
    modal.scrollTop = 0
    const target = modal.querySelector('[autofocus]') || modal.querySelector('button')
    target?.focus({ preventScroll: true })
  }
  const cancel = button('close', '取消')
  const save = (act) => cancel + button(act, '保存', 'btn primary')
  const toggle = (act, on, name) => button(act, '', 'switch', `role="switch" aria-label="${esc(name)}" aria-checked="${on}"`)
  const line = (name, right, sub = '') => `<div class="device-row">${copy(name, sub)}${right}</div>`
  const record = (name, value) => `<div><dt>${name}</dt><dd>${esc(value)}</dd></div>`

  function done(message) {
    modal.close()
    flow = undefined
    if (message) toast(message)
  }
  function error(message) {
    if (!modal.open) return toast(message)
    const box = modal.querySelector('.error')
    box.hidden = false
    box.textContent = message
    box.scrollIntoView({ block: 'nearest' })
  }
  function apply(data) {
    ++read
    const previous = chosen
    const priorAll = all
    raw = data
    all = !!data.access?.auto
    devices = data.devices.map(describe)
    for (const d of devices)
      if (d.bound) {
        sessionStorage.removeItem(offerKey(d.name))
        sessionStorage.removeItem(platformKey(d.name))
      }
    const available = [...devices, ...(data.cloud ? [cloud] : [])]
    chosen = available.find((d) => d.key === previous?.key) ?? devices.find((d) => !d.stage && d.online) ?? available[0]
    draw()
    changed(data)
    if (!modal.open) return
    if (previous && previous.key !== chosen?.key && flow !== 'global' && !$('newName')) {
      done('设备已移除')
      return
    }
    if (!flow) return
    if (flow === 'global') {
      if (priorAll !== all || JSON.stringify([data.access, data.devices.map((d) => d.name)]) !== lastAccess) globalAccess()
      return
    }
    if (!chosen || !previous) return
    const accessChanged = priorAll !== all || previous.auto !== chosen.auto
    if (flow === 'install' && chosen.bound) {
      if (chosen.stage === 3) {
        initialFolder = chosen.work
        setup(chosen)
      } else done('设备已连接')
    } else if (flow === 'setup' && !chosen.stage) done('设备已设置')
    else if (flow === 'setup' && (accessChanged || previous.online !== chosen.online)) setup(chosen)
    else if ((flow === 'install' || flow === 'reinstall') && accessChanged) install(chosen, modal.installUrl)
    else if (flow === 'access' && accessChanged) access(chosen)
    else if (flow === 'info' && JSON.stringify(previous) !== JSON.stringify(chosen)) info(chosen)
  }
  async function load() {
    const version = ++read
    try {
      const data = await api('/api/machines')
      if (version === read) apply(data)
    } catch (problem) {
      if (version !== read || shell.hidden) return
      if (!raw) main.innerHTML = `<div class="device-empty"><h2>无法加载设备</h2><p>${esc(problem.message)}</p>${button('retry', '重试')}</div>`
      else toast('刷新设备失败，请检查连接')
    }
  }
  shell.querySelector('.add').innerHTML = icon('add', 18) + '添加'
  setInterval(() => {
    if (shell.hidden || document.hidden || busy) return
    if (devices.some((d) => d.stage || d.check?.working) || ++beat % 5 === 0) void load()
  }, 3000)

  let lastAccess
  function globalAccess() {
    lastAccess = JSON.stringify([raw.access, raw.devices.map((d) => d.name)])
    const devicesLater = devices
      .map((d) => line(esc(d.name), `<span class="val ${d.auto ? 'amber' : ''}">${d.auto ? '自动批准' : '按需询问'}</span>`))
      .join('')
    sheet(
      '所有设备授权',
      group(line('自动批准所有设备的操作', toggle('toggleAll', all, '自动批准所有设备的操作'))) +
        `<p>${all ? '所有已接入和以后添加的电脑都允许智能体写入任意位置、安装软件和更改系统。' : '每台电脑按自己的授权设置执行操作。'}云端环境不受影响。</p>` +
        (devicesLater ? `<h3>${all ? '关闭后恢复以下设置' : '各设备当前设置'}</h3>` + group(devicesLater) : '') +
        '<p class="help">读取文件不受此设置限制。</p>',
    )
    flow = 'global'
  }
  function access(d) {
    const what = all
      ? '所有设备均为自动批准。该设置优先于此设备和文件夹的设置。'
      : d.auto
        ? '此电脑可以写入任意位置、安装软件和更改系统，无需确认。'
        : `工作目录${d.os === 'Windows' ? '' : '、/tmp'}和已授权的文件夹可以直接写入。其他写入和系统更改会先询问。`
    sheet(
      '操作授权',
      group(
        all
          ? row('global', icon('shield'), '所有设备授权', '管理所有电脑的授权', '自动批准', true)
          : line('这台设备自动批准', toggle('toggleOwn', d.auto, '仅这台设备自动批准')),
      ) +
        `<p>${what}</p>${all ? '<p>关闭全局自动批准后，这台电脑将恢复为「' + (d.auto ? '自动批准' : '按需询问') + '」。</p>' : ''}<p class="help">此设置不限制读取文件。</p>`,
      '',
      d.name,
    )
    flow = 'access'
  }
  function confirmAuto(global, d) {
    const scope = global ? '所有设备' : d.name
    sheet(
      '自动批准' + (global ? '所有设备' : '这台设备') + '的操作？',
      `<p class="highlight">${global ? '所有已接入和以后添加的电脑' : esc(d.name)}将允许智能体写入任意位置、安装软件和更改系统，无需再次确认。</p>
 <p>正在等待授权的相关操作也可能立即执行。${global ? '云端环境不受影响。' : '其他电脑的设置不变。'}</p>`,
      button(global ? 'global' : 'access', '取消') + button(global ? 'allowAll' : 'allowOwn', '开启自动批准', 'btn alert'),
      scope,
    )
  }

  async function changeAccess(d, on) {
    const path = d ? '/' + d.name : ''
    const { access: state } = await api('/api/machines' + path + '/access', 'PUT', { auto: on })
    apply({ ...raw, access: state })
    if (on) done((d ? d.name : '所有设备') + '已开启自动批准')
    else if (d) access(find(d.name))
    else globalAccess()
  }
  function info(d) {
    const [state, tone] = looked(d)
    const text = d.found ? `<div class="report md">${markdown(d.found)}</div>` : ''
    const buttonRefresh = button(
      'refresh',
      icon('refresh', 15) + (d.found ? '刷新' : '获取概况'),
      'link',
      !d.online || d.check?.working ? 'disabled' : '',
    )
    sheet(
      '设备信息',
      '<dl>' +
        record('主机名', d.host || '未知') +
        record('操作系统', [d.os, d.chip].filter(Boolean).join(' · ')) +
        record('连接程序版本', d.version || '暂无') +
        (!d.online ? record('上次在线', d.seen || '未知') : '') +
        '</dl><div class="hr"></div>' +
        `<div class="hstack"><h3>机器概况</h3>${buttonRefresh}</div>
   <small class="${tone === 'warn' ? 'amber' : ''}">${state}${d.foundAt ? ' · ' + esc(time(d.foundAt)) : ''}</small>
   ${text}${!d.online ? '<p>设备上线后可以刷新概况。</p>' : ''}${d.check?.failed ? '<p>未能获取新的概况，请检查连接后重试。</p>' : ''}`,
      '',
      d.name,
      true,
    )
    flow = 'info'
  }
  function help(d, reason) {
    sheet(
      '无法连接',
      `<p>${esc(reason)}</p><p>请检查电脑是否开机并已联网，确认连接程序正在运行，然后重新检测。</p>`,
      button('reinstall', '重新安装') + button('test', '重新检测', 'btn primary'),
      d.name,
    )
  }
  async function test(d) {
    try {
      const { info } = await api('/api/machines/' + d.name + '/test', 'POST')
      sheet(
        '连接正常',
        `<p class="highlight">${dot({ online: true })}　${esc(info.platform)} · ${esc(info.arch)}</p><dl>${record('主目录', info.home)}</dl>`,
        button('close', '完成', 'btn primary'),
        d.name,
      )
    } catch (problem) {
      help(d, problem.message)
    }
    void load()
  }
  function more(d) {
    sheet(
      '更多操作',
      group(
        row('info', icon('info'), '设备信息', '') +
          row('reinstall', icon('refresh'), '重新安装连接程序', '') +
          button('remove', icon('bin') + '移除设备', 'device-row red'),
      ),
      '',
      d.name,
    )
  }
  function requirements(d) {
    editing = { d }
    sheet(
      '工作要求',
      `<textarea id="requirements" aria-label="工作要求" rows="5" maxlength="${limits().requirements}" autofocus placeholder="例如，分析结果统一保存在工作目录。">${esc(d.requirements)}</textarea>
 <p class="help">这些说明会提供给在这台电脑上工作的智能体。操作权限仍由授权设置决定。</p>`,
      save('setRequirements'),
      d.name,
    )
  }

  function editFolder(d, n) {
    const work = n === 0,
      f = work ? { path: d.work } : d.folders[n - 1],
      parent = work ? '' : f.inside
    editing = { d, path: f.path, write: f.write, all }
    const from = all ? '所有设备授权' : d.auto ? '此设备的操作授权' : parent ? esc(parent) : ''
    const controls = work
      ? `<p>任务默认在这里开始，此目录可直接写入。更换工作目录不会移动已有文件。</p>`
      : (from
          ? group(
              line('可直接写入', '', '由' + (parent && !policy(d) ? '上级目录 ' : '「') + from + (parent && !policy(d) ? ' 授权' : '」决定')),
            ) + (policy(d) ? `<p class="help">关闭自动批准后，${f.write || parent ? '此目录仍可直接写入。' : '写入此目录会先询问。'}</p>` : '')
          : group(line('可直接写入', toggle('toggleWrite', !!f.write, '可直接写入'), '关闭时，写入前会先询问。'))) +
        `<label for="memo">文件夹说明</label><input id="memo" maxlength="${limits().note}" autocomplete="off" value="${esc(f.note)}" placeholder="可选">`
    const buttons = work
      ? d.online
        ? button('moveWork', '更改工作目录', 'btn primary')
        : button('close', '完成')
      : button('removeFolder', '移除', 'link red', 'style="margin-right:auto"') + save('setFolder')
    sheet(work ? '工作目录' : basename(f.path), `<div class="pathName">${folder(work)}${esc(f.path)}</div>` + controls, buttons, d.name)
  }

  // Submit only the field being edited. A folder list contains individual grants too;
  // a stale list must not silently overwrite a grant made while this sheet was open.
  function currentFolder(d) {
    const f = d.folders.find((x) => x.path === editing.path)
    if (
      !f ||
      d.name !== editing.d.name ||
      editing.all !== all ||
      editing.d.auto !== d.auto ||
      d.work !== editing.d.work ||
      JSON.stringify(f) !== JSON.stringify(editing.d.folders.find((x) => x.path === editing.path))
    )
      throw new Error('文件夹或授权已变化，请重新打开此文件夹')
    return f
  }
  async function settings(d, patch, message) {
    const result = await api('/api/machines/' + d.name + '/settings', 'PUT', patch)
    done(message)
    apply(result)
  }
  const clean = ({ path, note, write }) => ({ path, note: note ?? '', write: !!write })
  async function saveFolder(d, remove) {
    const f = currentFolder(d)
    const folders = remove
      ? d.folders.filter((x) => x !== f)
      : d.folders.map((x) => (x === f ? { ...x, write: editing.write, note: $('memo').value.trim() } : x))
    await settings(d, { folders: folders.map(clean) }, remove ? '已移除文件夹' : '文件夹设置已保存')
  }
  async function pick(d, kind) {
    if (!d.online) throw new Error('设备离线，请在连接恢复后重试')
    const add = kind === 'add'
    if (add && d.folders.length >= limits().folders) throw new Error('每台设备最多添加 ' + limits().folders + ' 个文件夹')
    const path = await pickFolder(d, {
      title: add ? '添加文件夹' : '选择工作目录',
      start: kind === 'setup' ? initialFolder : add ? undefined : d.work,
    })
    if (!path) return
    const now = find(d.name)
    if (!now || now.key !== chosen?.key || now.work !== d.work) throw new Error('设备信息已变化，请重试')
    if (kind === 'setup') {
      initialFolder = path
      setup(now)
      return
    }
    const same = (x) => normalized(now, x) === normalized(now, path)
    if (same(now.work)) {
      if (add) throw new Error('这是工作目录')
      return
    }
    if (add) {
      if (now.folders.some((x) => same(x.path))) throw new Error('这个文件夹已添加')
      const folders = [...now.folders.map(clean), { path, note: '', write: false }]
      await settings(now, { folders }, '已添加文件夹')
      return
    }
    editing = { d: now, path }
    sheet(
      '更改工作目录？',
      `<div class="pathName">${folder(true)}${esc(path)}</div><p>任务将从这里开始，并可直接写入此目录。原文件不会移动。</p>`,
      cancel + button('confirmWork', '更改', 'btn primary'),
      now.name,
    )
  }
  async function move(d) {
    if (d.name !== editing.d.name || d.work !== editing.d.work) throw new Error('工作目录已变化，请重新打开')
    const folder = editing.path
    const folders = d.folders.filter((f) => normalized(d, f.path) !== normalized(d, folder))
    const patch = folders.length === d.folders.length ? { folder } : { folder, folders: folders.map(clean) }
    await settings(d, patch, '工作目录已更改')
  }

  function platformPicker() {
    return `<div class="segment" role="group" aria-label="操作系统">${Object.entries(systems)
      .map(([id, label]) =>
        button(
          'os',
          label,
          '',
          `data-system="${id}" aria-pressed="${id === os}" ${raw.systems?.length && !raw.systems.some((x) => x.startsWith(id + '-')) ? 'disabled' : ''}`,
        ),
      )
      .join('')}</div>`
  }
  function platform(d) {
    const wanted =
      d?.system?.split('-')[0] || sessionStorage.getItem(platformKey(d?.name)) || sessionStorage.getItem('superpi.system') || defaultSystem()
    os = Object.keys(systems).includes(wanted) ? wanted : defaultSystem()
    if (raw.systems?.length && !raw.systems.some((x) => x.startsWith(os + '-'))) os = raw.systems[0].split('-')[0]
  }
  function add() {
    platform()
    sheet(
      '添加设备',
      `<div class="connectPic" id="platformPic">${art(os === 'darwin' ? 'laptop' : 'desktop')}</div>
   <label for="newName">设备名称</label><input id="newName" maxlength="31" placeholder="例如 lab-mac" spellcheck="false" autocomplete="off" autocapitalize="none" autofocus>
   <h3>操作系统</h3>${platformPicker()}`,
      cancel + button('create', '继续', 'btn primary'),
      '第 1 步，共 3 步',
    )
  }
  async function create() {
    const name = $('newName')
      .value.trim()
      .toLowerCase()
      .replace(/[\s_.]+/g, '-')
      .replace(/-+$/, '')
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) throw new Error('请使用英文字母、数字或中间的短横线。')
    if (name === 'cloud' || find(name)) throw new Error('名称已使用，请换一个。')
    const { devices } = await api('/api/devices', 'POST', { name })
    sessionStorage.setItem(platformKey(name), os)
    sessionStorage.setItem('superpi.system', os)
    sessionStorage.removeItem(offerKey(name))
    apply({ ...raw, devices })
    select(find(name))
    install(chosen)
    await issue(chosen)
  }
  async function issue(d) {
    const { install: url } = await api('/api/devices/' + d.name + '/offer', 'POST')
    if (d.bound) return install(d, url)
    sessionStorage.setItem(offerKey(d.name), url)
    install(d)
  }
  function install(d, replacement) {
    const again = !!d.bound,
      url = again ? replacement : sessionStorage.getItem(offerKey(d.name))
    const win = os === 'windows'
    const notice = `<p class="scopeInfo">${icon('shield', 19)}<span>连接后，智能体可用当前系统账号执行命令。${policy(d) ? '<strong class="amber">' + (all ? '所有设备' : '这台设备') + '已开启自动批准，写入文件和更改系统都无需确认。</strong>' : '超出授权范围的写入和系统更改会先询问。'}</span></p>`
    const installLine = win
      ? `<code>irm ${esc(url)}/install.ps1 | iex</code>${button('copy', '复制命令', 'link')}`
      : `<code>curl -fsSL ${esc(url)} | sh</code>${button('copy', '复制命令', 'link')}`
    const message = win
      ? '在目标 Windows 电脑上打开 PowerShell，粘贴下面这一行并回车（请先安装 Git for Windows）：'
      : os === 'darwin'
        ? '在要接入的 Mac 上打开终端，粘贴安装命令并回车。如果系统询问本地网络权限，请选择允许。'
        : '在目标电脑上打开终端，粘贴安装命令并回车。无需 sudo。'
    const step = url
      ? `<p>${message}</p><div class="highlight install">${installLine}</div>${win ? `<p class="help">或者 <a href="${esc(url)}/windows.zip">下载备用安装包 (.zip)</a> 解压后双击 install.cmd。</p>` : os === 'linux' ? button('wget', '复制 wget 命令', 'link') : ''}
  <p class="help">安装链接仅供一台电脑使用，24 小时内有效。请勿分享。${button('issue', '重新生成', 'link')}</p>
  <div class="check"><i class="dot wait"></i>${again ? '等待在目标电脑上重新安装' : '等待设备连接'}</div>`
      : '<p>安装链接只显示在生成它的页面，生成新链接后之前的链接将失效。</p>'
    sheet(
      (again ? '重新安装 ' : '连接 ') + d.name,
      `<div class="connectPic">${art(os === 'darwin' ? 'laptop' : 'desktop')}</div>${notice}${platformPicker()}${step}`,
      button('close', again ? '关闭' : '稍后继续') + (url ? '' : button('issue', '生成安装链接', 'btn primary')),
      again ? '保留现有目录和设备设置' : '第 2 步，共 3 步',
    )
    flow = again ? 'reinstall' : 'install'
    // The credential stays only in this tab. Remove it with the sheet after pairing.
    modal.installUrl = url
  }
  function setup(d) {
    const path = initialFolder || d.work
    const status = d.online ? '已连接' : '已离线，请恢复连接后继续'
    sheet(
      '设置 ' + d.name,
      `<div class="check">${dot({ ...d, stage: 0 })}${status} · ${esc(d.os)}</div>
    <h3>工作目录</h3>${group(row('initialWork', folder(true), esc(basename(path)) || '选择工作目录', esc(path)))}
    <p class="help">保存后将在后台更新电脑配置、可用软件和目录概况。其他文件夹和工作要求可以稍后添加。</p>
    <h3>操作授权</h3><p class="highlight">${policy(d) ? '自动批准写入和系统更改，无需确认。' : '按需询问。工作目录' + (d.os === 'Windows' ? '' : '和 /tmp') + '可直接写入。其他写入和系统更改会先询问。'}</p>`,
      button('close', '稍后继续') + button('finish', '完成接入', 'btn primary', !path || !d.online ? 'disabled' : ''),
      '第 3 步，共 3 步',
    )
    flow = 'setup'
  }

  async function dispatch(b) {
    const act = b.dataset.do,
      d = chosen
    if (act.startsWith('folder-')) return editFolder(d, Number(act.slice(7)))
    switch (act) {
      case 'retry':
        return load()
      case 'close':
        return done()
      case 'select':
        return select(b.dataset.id === 'cloud' ? cloud : find(b.dataset.id))
      case 'list':
        shell.classList.remove('detail')
        nav.querySelector('[aria-current]')?.focus({ preventScroll: true })
        return
      case 'global':
        return globalAccess()
      case 'access':
        return access(d)
      case 'toggleAll':
        return all ? changeAccess(null, false) : confirmAuto(true, d)
      case 'toggleOwn':
        return d.auto ? changeAccess(d, false) : confirmAuto(false, d)
      case 'allowAll':
        return changeAccess(null, true)
      case 'allowOwn':
        return changeAccess(d, true)
      case 'info':
        return info(d)
      case 'test':
        return test(d)
      case 'help':
        return help(d, '上次未收到设备响应。')
      case 'refresh':
        apply(await api('/api/machines/' + d.name + '/check', 'POST'))
        return info(find(d.name))
      case 'more':
        return more(d)
      case 'requirements':
        return requirements(d)
      case 'setRequirements':
        if (editing.d.requirements !== d.requirements) throw new Error('工作要求已在别处修改。请先复制你的内容，然后重新打开。')
        return settings(d, { requirements: $('requirements').value.trim() }, '工作要求已保存')
      case 'toggleWrite':
        currentFolder(d)
        editing.write = !editing.write
        b.setAttribute('aria-checked', editing.write)
        return
      case 'setFolder':
        return saveFolder(d, false)
      case 'removeFolder': {
        const f = currentFolder(d)
        return sheet(
          '移除这个文件夹？',
          `<p class="highlight">${esc(f.path)}</p><p>将移除这里记录的说明和单独授予的写入权限，电脑上的文件会保留。${policy(d) ? '当前自动批准仍然生效。' : f.inside ? '上级目录的写入权限仍然生效。' : ''}</p>`,
          cancel + button('confirmRemoveFolder', '移除', 'btn alert'),
          d.name,
        )
      }
      case 'confirmRemoveFolder':
        return saveFolder(d, true)
      case 'addFolder':
        return pick(d, 'add')
      case 'moveWork':
        return pick(d, 'move')
      case 'confirmWork':
        return move(d)
      case 'remove':
        return sheet(
          (d.stage ? '取消接入 ' : '移除 ') + d.name + '？',
          '<p>接入记录、授权、工作要求和机器概况会被移除，电脑上的文件和连接程序会保留。可在那台电脑上运行 <code>superpi-device uninstall</code> 卸载。</p>',
          cancel + button('forget', '确认移除', 'btn alert'),
        )
      case 'forget': {
        const { devices } = await api('/api/devices/' + d.name, 'DELETE')
        sessionStorage.removeItem(offerKey(d.name))
        sessionStorage.removeItem(platformKey(d.name))
        done('已移除设备')
        apply({ ...raw, devices })
        shell.classList.remove('detail')
        return load()
      }
      case 'add':
        return add()
      case 'os':
        os = b.dataset.system
        if ($('newName')) {
          modal.querySelectorAll('.segment button').forEach((x) => x.setAttribute('aria-pressed', x === b))
          $('platformPic').innerHTML = art(os === 'darwin' ? 'laptop' : 'desktop')
        } else {
          if (!d.bound) sessionStorage.setItem(platformKey(d.name), os)
          install(d, modal.installUrl)
        }
        return
      case 'create':
        return create()
      case 'resume':
        if (d.stage === 2) {
          platform(d)
          return install(d)
        }
        initialFolder = d.work
        return setup(d)
      case 'reinstall':
        platform(d)
        return install(d)
      case 'issue':
        return issue(d)
      case 'wget':
      case 'copy': {
        const url = modal.installUrl
        if (!url) throw new Error('请重新生成安装链接')
        const text = os === 'windows' ? `irm ${url}/install.ps1 | iex` : act === 'wget' ? `wget -qO- ${url} | sh` : `curl -fsSL ${url} | sh`
        await copyText(text, modal)
        const label = b.innerText
        b.innerText = '已复制'
        setTimeout(() => {
          b.innerText = label
        }, 1600)
        return
      }
      case 'initialWork':
        return pick(d, 'setup')
      case 'finish':
        if (!d.online || d.stage !== 3) throw new Error('设备连接状态已变化，请重试')
        return settings(
          d,
          { ...(initialFolder && initialFolder !== d.work ? { folder: initialFolder } : {}), requirements: d.requirements ?? '' },
          '已接入 ' + d.name,
        )
    }
  }
  shell.addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-do]')
    if (!b || busy) return
    if (!raw && b.dataset.do !== 'retry') return load()
    busy = true
    const previous = modal.querySelector('.error')
    if (previous) previous.hidden = true
    b.setAttribute('aria-busy', 'true')
    try {
      await dispatch(b)
    } catch (problem) {
      error(problem.message)
    } finally {
      busy = false
      b.removeAttribute('aria-busy')
    }
  })
  modal.addEventListener('input', () => {
    modal.querySelector('.error').hidden = true
  })
  modal.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.id === 'newName' && !e.isComposing) {
      e.preventDefault()
      modal.querySelector('[data-do="create"]').click()
    }
  })
  modal.addEventListener('click', (e) => {
    if (busy || e.target !== modal) return
    const r = modal.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) modal.close()
  })
  modal.addEventListener('cancel', (e) => {
    if (busy) e.preventDefault()
  })
  modal.addEventListener('close', () => {
    if (modal.open) return
    flow = undefined
    editing = undefined
    modal.installUrl = undefined
    modal.replaceChildren()
  })
  return { load }
}
