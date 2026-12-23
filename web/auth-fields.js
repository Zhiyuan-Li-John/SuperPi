// Sign-in and confirmation use the same password and text-message controls.
export function authFields(form) {
  const { password, again, code } = form.elements
  code.insertAdjacentHTML('beforebegin', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.5 4h13A3.5 3.5 0 0 1 22 7.5v8a3.5 3.5 0 0 1-3.5 3.5H10l-5 3v-3a3.5 3.5 0 0 1-3-3.5v-8A3.5 3.5 0 0 1 5.5 4Z"/><path d="M8 11.5h.1m3.9 0h.1m3.9 0h.1" stroke-width="2.5"/></svg>')
  password.insertAdjacentHTML('beforebegin', '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="2.5"/><path d="M7 10V7a5 5 0 0 1 10 0v3m-5 4.5v2"/></svg>')
  password.insertAdjacentHTML('afterend', `<button class="sign-reveal" type="button" aria-label="显示密码" aria-pressed="false">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M1.5 12s3.7-7 10.5-7 10.5 7 10.5 7-3.7 7-10.5 7S1.5 12 1.5 12Z"/><circle cx="12" cy="12" r="3"/><path class="eye-slash" d="M3 3l18 18"/></svg>
  </button>`)
  const toggle = password.nextElementSibling
  function reveal(visible) {
    password.type = visible ? 'text' : 'password'
    if (again) again.type = password.type
    toggle.setAttribute('aria-pressed', String(visible))
  }
  toggle.onclick = () => reveal(password.type === 'password')
  return () => reveal(false)
}
