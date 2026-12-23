import { authFields } from './auth-fields.js'
import { showSilk } from './brand.js'

const $ = (id) => document.getElementById(id)
const form = $('sign'), fields = form.elements, go = $('sign-go')
const PHONE = /^1[3-9]\d{9}$/
const OPEN = ['code', 'password', 'reset']
const TITLES = { code: '验证码登录', password: '密码登录', reset: '重设密码', profile: '完善个人资料' }
let way, verify = false, logOnly = false, captcha, sent, timer

async function post(path, body) {
  const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => { throw new Error('没有连上服务，请稍后再试') })
  const value = await response.json().catch(() => ({}))
  if (!response.ok) throw Object.assign(new Error(value.error ?? '没有成功，请稍后再试'), value)
  return value
}

// Lock only a submitted form. Username availability runs in the background.
async function submitTo(path, body) {
  form.inert = true
  form.setAttribute('aria-busy', 'true')
  try {
    return await post(path, body)
  } finally {
    form.inert = false
    form.removeAttribute('aria-busy')
  }
}

function problem(message = '', input) {
  $('sign-error').textContent = message
  form.querySelector('[aria-invalid]')?.removeAttribute('aria-invalid')
  if (input) {
    input.setAttribute('aria-invalid', 'true')
    input.focus()
  }
}
form.oninput = () => problem()

const hidePassword = authFields(form)
const byPhone = () => way === 'code' || way === 'reset'
const requested = () => !!sent && sent.way === way && sent.phone === fields.phone.value.trim()
function delivery() {
  let message = ''
  if (logOnly) message = '本地开发模式不会发送短信。请使用密码登录，或在服务日志中查看验证码。'
  else if (verify && requested()) message = way === 'reset' ? '若该手机号已注册，请留意验证码短信。' : `请查看尾号 ${sent.phone.slice(-4)} 的短信，验证码 5 分钟内有效。`
  $('sign-delivery').textContent = message
}

// The service limits sends per number. Switching login method does not restart the clock.
function countdown() {
  clearTimeout(timer)
  const left = sent?.phone === fields.phone.value.trim() ? Math.ceil((sent.until - Date.now()) / 1000) : 0
  const delay = byPhone() && left > 0
  $('sign-resend').disabled = delay
  $('sign-resend').textContent = delay ? `${left} 秒后重发` : '重新获取'
  const send = byPhone() && !verify
  go.disabled = send && delay
  go.firstElementChild.textContent = send ? (delay ? `${left} 秒后重新获取` : '获取验证码')
    : way === 'profile' ? '进入 ScienceLab' : way === 'reset' ? '设置新密码并登录' : '登录'
  if (delay) timer = setTimeout(countdown, 1000)
}

function render() {
  const active = [way]
  if (byPhone()) active.push(verify ? 'verify' : 'captcha')
  if (way === 'reset' && verify) active.push('new-password')
  for (const part of form.querySelectorAll('[data-in]')) {
    part.hidden = !part.dataset.in.split(' ').some((name) => active.includes(name))
    for (const input of part.querySelectorAll('input')) input.disabled = part.hidden
  }
  for (const button of $('sign-ways').children) button.setAttribute('aria-pressed', String(button.dataset.way === way))
  for (const button of form.querySelectorAll('[data-received]')) button.hidden = verify
  fields.phone.readOnly = verify && requested()
  $('sign-change').hidden = !fields.phone.readOnly
  form.dataset.mode = way
  form.setAttribute('aria-label', TITLES[way])
  $('sign-title').textContent = TITLES[way]
  $('sign-lead').textContent = way === 'reset' ? '重设后，其他设备上的登录会退出。' : '设置登录信息，完成注册。'
  document.title = TITLES[way] + ' · ScienceLab'
  fields.password.autocomplete = way === 'password' ? 'current-password' : 'new-password'
  fields.password.placeholder = way === 'password' ? '密码' : way === 'reset' ? '新密码（至少 8 位）' : '密码（至少 8 位）'
  fields.password.setAttribute('aria-label', way === 'reset' ? '新密码' : '密码')
  problem()
  delivery()
  countdown()
  form.hidden = false
  if (!fields.captcha.disabled && !captcha && !$('sign-refresh').disabled) void draw()
}

function show(name) {
  if (way === name) return
  if (name === 'password' && (!fields.account.value || PHONE.test(fields.account.value))) fields.account.value = fields.phone.value
  if (way === 'password' && PHONE.test(fields.account.value)) fields.phone.value = fields.account.value
  way = name
  verify = byPhone() && requested() && sent.until > Date.now()
  fields.code.value = fields.password.value = fields.again.value = ''
  hidePassword()
  render()
}

function step(received, focus) {
  verify = received
  fields.code.value = ''
  hidePassword()
  render()
  focus.focus()
}
for (const button of form.querySelectorAll('[data-received]')) button.onclick = () => step(true, PHONE.test(fields.phone.value) ? fields.code : fields.phone)
$('sign-change').onclick = () => { step(false, fields.phone); fields.phone.select() }
$('sign-resend').onclick = () => step(false, PHONE.test(fields.phone.value) ? fields.captcha : fields.phone)
fields.phone.oninput = () => { countdown(); delivery() }
for (const button of $('sign-ways').children) button.onclick = () => {
  if (way !== button.dataset.way) {
    history.replaceState(null, '', '#' + button.dataset.way)
    show(button.dataset.way)
  }
}
addEventListener('hashchange', () => {
  const name = location.hash.slice(1) || (logOnly ? 'password' : 'code')
  if (way && way !== 'profile' && !form.inert && OPEN.includes(name)) show(name)
})

// Each picture is valid for one send attempt. Only request a replacement when needed.
async function draw() {
  const image = $('sign-captcha'), refresh = $('sign-refresh')
  refresh.disabled = true
  captcha = undefined
  fields.captcha.value = ''
  const drawn = await fetch('/api/auth/captcha', { signal: AbortSignal.timeout(5000) }).then((response) => (response.ok ? response.json() : undefined)).catch(() => undefined)
  if (drawn) {
    captcha = drawn.id
    logOnly = !!drawn.logOnly
    image.src = drawn.image
    image.alt = '图形验证码'
    delivery()
  } else {
    image.removeAttribute('src')
    image.alt = '点击重试'
  }
  refresh.disabled = false
}
$('sign-refresh').onclick = () => { problem(); fields.captcha.focus(); void draw() }

async function sendCode(phone) {
  if (!captcha) return problem('请刷新图形验证码后重试', fields.captcha)
  if (fields.captcha.value.trim().length !== 4) return problem('请输入图片里的 4 位验证码', fields.captcha)
  const purpose = way === 'reset' ? 'reset' : 'sign-in'
  try {
    const result = await submitTo('/api/auth/sms/send', { phone, purpose, captchaId: captcha, captcha: fields.captcha.value.trim() })
    captcha = undefined
    fields.captcha.value = ''
    sent = { phone, way, until: Date.now() + 60000 }
    if (result.delivery) logOnly = result.delivery === 'log'
    step(true, fields.code)
  } catch (error) {
    void draw()
    problem(error.message, error.captcha ? fields.captcha : undefined)
  }
}

const note = $('sign-username')
const misnamed = (username) => username.length < 3 ? '用户名至少 3 个字符' : username.length > 32 ? '用户名最多 32 个字符'
  : /^\d+$/.test(username) ? '用户名不能全是数字' : !/^[a-zA-Z0-9_\u4e00-\u9fff]+$/.test(username) ? '仅支持字母、数字、下划线和中文' : ''
function noted(text, kind = '') {
  note.textContent = text
  note.className = kind
}
let asking
fields.username.oninput = () => {
  clearTimeout(asking)
  const username = fields.username.value.trim(), wrong = username && misnamed(username)
  if (!username || wrong) return noted(wrong, 'bad')
  noted('检查中…')
  asking = setTimeout(async () => {
    const answer = await post('/api/auth/username', { username }).catch(() => undefined)
    if (fields.username.value.trim() === username) noted(!answer ? '' : answer.free ? '用户名可用' : answer.why, answer?.free ? 'ok' : 'bad')
  }, 400)
}
const referrals = form.querySelectorAll('[data-referral]')
function selectReferral(choice) {
  const pressed = choice?.getAttribute('aria-pressed') === 'true'
  for (const button of referrals) button.setAttribute('aria-pressed', String(button === choice && !pressed))
}
for (const button of referrals) button.onclick = () => selectReferral(button)
selectReferral()

async function profile() {
  const info = Object.fromEntries(['username', 'name', 'email', 'organization'].map((field) => [field, fields[field].value.trim()]))
  const wrong = misnamed(info.username)
  if (wrong) return problem(wrong, fields.username)
  if (!info.name) return problem('请输入昵称', fields.name)
  if (fields.password.value.length < 8) return problem('密码至少 8 位', fields.password)
  if (fields.password.value !== fields.again.value) return problem('两次输入的密码不一致', fields.again)
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(info.email)) return problem('请输入有效的邮箱地址', fields.email)
  if (!info.organization) return problem('请输入工作单位', fields.organization)
  const referral = $('sign-referral').querySelector('[aria-pressed=true]')?.dataset.referral ?? ''
  await submitTo('/api/auth/profile', { ...info, password: fields.password.value, referral })
  location.replace('/')
}

async function leave(why) {
  await submitTo('/api/sign-out', {}).catch(() => {})
  clearTimeout(asking)
  form.reset()
  sent = undefined
  noted('')
  selectReferral()
  history.replaceState(null, '', location.pathname)
  show(logOnly ? 'password' : 'code')
  problem(why)
}
$('sign-leave').onclick = () => leave()

async function submit() {
  if (way === 'profile') return profile()
  let result
  const password = fields.password.value
  if (way === 'password') {
    const account = fields.account.value.trim()
    if (!account) return problem('请输入手机号或用户名', fields.account)
    if (!password) return problem('请输入密码', fields.password)
    result = await submitTo('/api/auth/login', { account, password })
  } else {
    const phone = fields.phone.value.trim(), code = fields.code.value.trim()
    if (!PHONE.test(phone)) return problem('请输入 11 位手机号', fields.phone)
    if (!verify) return sendCode(phone)
    if (!/^\d{6}$/.test(code)) return problem('请输入 6 位短信验证码', fields.code)
    if (way === 'reset' && password.length < 8) return problem('新密码至少 8 位', fields.password)
    result = way === 'code' ? await submitTo('/api/auth/sms/verify', { phone, code }) : await submitTo('/api/auth/password/reset', { phone, code, password })
  }
  if (result.person.complete) location.replace('/')
  else show('profile')
}

form.onsubmit = async (event) => {
  event.preventDefault()
  if (go.disabled || form.inert) return
  problem()
  try {
    await submit()
  } catch (error) {
    if (way === 'profile' && error.confirm) await leave('登录已过期，请重新登录后再完善资料')
    else problem(error.message)
  }
}

showSilk(document.body)
const me = await fetch('/api/me').then((response) => (response.ok ? response.json() : undefined), () => undefined)
if (me?.person.complete) location.replace('/')
else if (me?.confirmed) show('profile')
else if (me) await leave()
else if (OPEN.includes(location.hash.slice(1))) show(location.hash.slice(1))
else {
  // A developer without a gateway can sign in without first requesting a text.
  await draw()
  show(logOnly || !captcha ? 'password' : 'code')
}
