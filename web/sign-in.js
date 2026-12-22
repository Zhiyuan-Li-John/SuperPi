// The page a browser that is not signed in is sent to. It has four faces: signing in with a code sent to the phone,
// signing in with the password, a new password with a code, and, for whoever is new, their profile, which they fill
// in before they go on. A code is sent to whoever read the four characters off a picture.
const $ = (id) => document.getElementById(id)
const form = $('sign'), fields = form.elements, note = $('sign-username')
const WAYS = {
  code: { title: 'ScienceLab', go: '登录', lead: '', foot: '没有注册过的手机号，验证后自动注册。' },
  password: { title: 'ScienceLab', go: '登录', lead: '', foot: '<a href="#reset">忘记密码</a>，或者<a href="#code">还没有注册</a>' },
  reset: { title: 'ScienceLab', go: '设置新密码并登录', lead: '用短信验证码设置一个新密码。设置后，其它浏览器上的登录会全部退出。', foot: '<a href="#code">返回登录</a>' },
  profile: { title: '完善资料', go: '完成', lead: '首次使用请完善个人信息，以便我们更好地为您服务', foot: '<a href="#leave">换一个手机号</a>' },
}
/** The faces a link leads to. */
const OPEN = ['code', 'password', 'reset']
const PHONE = /^1[3-9]\d{9}$/
/** The face that shows, and the picture that is to be read off. */
let way, captcha

function problem(text) {
  $('sign-error').textContent = text ?? ''
  $('sign-error').hidden = !text
}
/** Shows one of the page's faces: the parts that say they are in it. */
function show(name) {
  way = name
  const face = WAYS[way]
  for (const part of form.querySelectorAll('[data-in]')) part.hidden = !part.dataset.in.split(' ').includes(way)
  // The number goes along between signing in with a code and with the password.
  if (way === 'password') fields.account.value ||= fields.phone.value
  else if (PHONE.test(fields.account.value)) fields.phone.value ||= fields.account.value
  fields.code.value = fields.password.value = fields.again.value = ''
  fields.password.autocomplete = way === 'password' ? 'current-password' : 'new-password'
  fields.password.placeholder = way === 'password' ? '密码' : way === 'reset' ? '新密码，至少 8 位' : '密码，至少 8 位'
  for (const button of $('sign-ways').children) button.classList.toggle('on', button.dataset.way === way)
  $('sign-title').textContent = face.title
  $('sign-lead').textContent = face.lead
  $('sign-lead').hidden = !face.lead
  $('sign-go').textContent = face.go
  $('sign-foot').innerHTML = face.foot
  problem()
  if (!fields.captcha.closest('[hidden]') && !captcha) void draw()
  ;[...form.querySelectorAll('input')].find((input) => !input.closest('[hidden]') && !input.value)?.focus()
}
/** A request to the service; what it refuses is thrown in its words, with what else it says. */
async function post(path, body, method = 'POST') {
  const response = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => { throw new Error('没有连上服务，请稍后再试') })
  const value = await response.json().catch(() => ({}))
  if (!response.ok) throw Object.assign(new Error(value.error ?? '没有成功，请稍后再试'), value)
  return value
}
const phone = () => {
  const value = fields.phone.value.trim()
  if (!PHONE.test(value)) throw new Error('请输入 11 位手机号')
  return value
}
/** Where whoever signed in goes: on, or to their profile first. */
const entered = ({ person }) => (person.complete ? location.replace('/') : show('profile'))
/** Signs out whoever does not go on, to sign in again. */
async function leave(why) {
  await post('/api/sign-out', {}).catch(() => {})
  form.reset()
  show('code')
  problem(why)
}

/** Another picture to read off: each is good for one answer. */
async function draw() {
  const image = $('sign-captcha')
  captcha = undefined
  fields.captcha.value = ''
  const drawn = await fetch('/api/auth/captcha').then((response) => (response.ok ? response.json() : undefined), () => undefined)
  captcha = drawn?.id
  if (drawn) image.src = drawn.image
  else image.removeAttribute('src')
  image.alt = drawn ? '图形验证码' : '点击重试'
}
$('sign-captcha').onclick = () => draw().then(() => fields.captcha.focus())

// A code is sent once a minute: until then the button counts down.
$('sign-send').onclick = async () => {
  const button = $('sign-send')
  try {
    const body = { phone: phone(), purpose: way === 'reset' ? 'reset' : 'sign-in', captchaId: captcha, captcha: fields.captcha.value.trim() }
    if (body.captcha.length !== 4) {
      fields.captcha.focus()
      throw new Error('请先输入图片里的 4 位验证码')
    }
    button.disabled = true
    await post('/api/auth/sms/send', body).finally(draw)
    problem()
    fields.code.focus()
    for (let left = 60; left > 0; left--) {
      button.textContent = `${left} 秒后重新获取`
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  } catch (error) {
    problem(error.message)
    if (error.captcha) fields.captcha.focus()
  }
  button.textContent = '获取验证码'
  button.disabled = false
}
for (const button of $('sign-ways').children) button.onclick = () => show(button.dataset.way)
// The links under the form lead to another of its faces, or out.
addEventListener('hashchange', () => {
  const to = location.hash.slice(1)
  if (to === 'leave') void leave()
  else if (OPEN.includes(to)) show(to)
  history.replaceState(null, '', location.pathname)
})

/** Why a username will not do, as far as the page can tell. */
const misnamed = (username) => (username.length < 3 ? '用户名至少 3 个字符' : username.length > 32 ? '用户名最多 32 个字符' : /^\d+$/.test(username) ? '用户名不能全是数字'
  : !/^[a-zA-Z0-9_\u4e00-\u9fff]+$/.test(username) ? '仅支持字母、数字、下划线和中文' : undefined)
function noted(text, kind = '') {
  note.textContent = text
  note.className = `sign-note ${kind}`
}
// Whether the username is free is told a moment after it was typed.
let asking
fields.username.oninput = () => {
  clearTimeout(asking)
  const username = fields.username.value.trim(), wrong = username && misnamed(username)
  if (!username || wrong) return noted(wrong ?? '', 'bad')
  noted('检查中…')
  asking = setTimeout(async () => {
    const answer = await post('/api/auth/username', { username }).catch(() => undefined)
    if (fields.username.value.trim() === username) noted(!answer ? '' : answer.free ? '用户名可用' : answer.why, answer?.free ? 'ok' : 'bad')
  }, 400)
}
// How they heard of this: one of the answers, or none.
for (const button of $('sign-referral').querySelectorAll('button')) button.onclick = () => {
  for (const other of $('sign-referral').querySelectorAll('button')) other.classList.toggle('on', other === button && !button.classList.contains('on'))
}
/** The profile as it was filled in; what is missing in it is thrown. */
function profile() {
  const said = Object.fromEntries(['username', 'name', 'email', 'organization'].map((field) => [field, fields[field].value.trim()]))
  const wrong = misnamed(said.username) ?? (!said.name ? '请输入昵称' : fields.password.value.length < 8 ? '密码至少 8 位' : fields.password.value !== fields.again.value ? '两次输入的密码不一致'
    : !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(said.email) ? '请输入有效的邮箱地址' : !said.organization ? '请输入工作单位' : undefined)
  if (wrong) throw new Error(wrong)
  return { ...said, password: fields.password.value, referral: $('sign-referral').querySelector('.on')?.dataset.referral ?? '' }
}

form.onsubmit = async (event) => {
  event.preventDefault()
  $('sign-go').disabled = true
  try {
    if (way === 'profile') {
      await post('/api/auth/profile', profile())
      location.replace('/')
    } else entered(way === 'code' ? await post('/api/auth/sms/verify', { phone: phone(), code: fields.code.value.trim() })
      : way === 'password' ? await post('/api/auth/login', { account: fields.account.value.trim(), password: fields.password.value })
        : await post('/api/auth/password/reset', { phone: phone(), code: fields.code.value.trim(), password: fields.password.value }))
  } catch (error) {
    // A profile sets a password, which is for whoever signed in a moment ago.
    if (way === 'profile' && error.confirm) await leave('登录已经有一会儿了，请重新登录后再完善资料')
    else problem(error.message)
  } finally {
    $('sign-go').disabled = false
  }
}

// Behind the form, on a screen that has the room and a mouse: the lab bench. The form does not wait for it, nor need it.
if (matchMedia('(min-width: 1000px) and (min-height: 600px) and (hover: hover) and (pointer: fine)').matches && !matchMedia('(prefers-reduced-motion: reduce)').matches)
  import('/lab.js').then((lab) => lab.start($('lab'), form), () => {})

// A browser that is signed in has nothing to do here, unless its person is new and signed in a moment ago: then their profile is asked for.
const me = await fetch('/api/me').then((response) => (response.ok ? response.json() : undefined), () => undefined)
if (me?.person.complete) location.replace('/')
else if (me?.confirmed) show('profile')
else if (me) await leave()
else show(OPEN.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'code')
