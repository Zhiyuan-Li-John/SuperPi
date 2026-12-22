import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { Accounts } from '../src/accounts/accounts.ts'
import { logged } from '../src/accounts/sms.ts'
import { Pod } from '../src/cell/pod.ts'
import { Fleet } from '../src/devices/fleet.ts'
import { serveApp } from '../src/http.ts'
import { everywhere } from '../src/llm.ts'
import { toolbox } from '../src/tools/index.ts'
import { here, scripted } from './fixtures/model.ts'

const OWNER_ID = '00000000-0000-4000-8000-000000000001'
const cleanup: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

describe('SuperPi single-user mode, Windows PS1 installer, and Playwright MCP toolbox', () => {
  test('SINGLE_USER bypasses login, disables registration/auth routes, and lets devices & projects work without re-auth', async () => {
    const root = mkdtempSync(join(tmpdir(), 'superpi-single-'))
    const programs = join(root, 'bins')
    const web = join(root, 'web')
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const { mkdirSync } = await import('node:fs')
    mkdirSync(programs, { recursive: true })
    mkdirSync(web, { recursive: true })
    writeFileSync(join(web, 'index.html'), '<!doctype html><title>ok</title>')
    writeFileSync(join(programs, 'superpi-device-windows-x64.exe'), 'fake-exe')

    const fake = scripted()
    const cloudDir = join(root, 'cloud')
    mkdirSync(cloudDir, { recursive: true })
    const fleet = new Fleet({ root, pod: 'pod-1', url: 'ws://127.0.0.1:3080/device/connect', peer: () => 'ws://127.0.0.1:3080/device/peer', programs })
    cleanup.push(() => fleet.close())
    const pod = new Pod({
      name: 'pod-1',
      root,
      models: fake.models,
      minds: everywhere(fake.model),
      cloud: { host: 'cloud', port: 22, user: 'user', key: '/dev/null', hostKey: 'ssh-ed25519 AAAA', folder: cloudDir },
      connect: here,
      fleet,
    })
    cleanup.push(() => pod.close())
    const accounts = Accounts.open(join(root, 'accounts.sqlite'))
    cleanup.push(() => accounts.close())
    const app = await serveApp(pod, { web, accounts, sms: logged(), singleUser: { id: OWNER_ID, name: '主人' }, install: fleet.taken.bind(fleet) })
    cleanup.push(() => app.close())
    const base = `http://127.0.0.1:${app.port}`

    // /api/me works with zero cookies and reports singleUser: true
    const me = await fetch(`${base}/api/me`).then((r) => r.json()) as { person: { id: string; name: string; complete: boolean }; singleUser: boolean }
    expect(me.singleUser).toBe(true)
    expect(me.person.id).toBe(OWNER_ID)
    expect(me.person.name).toBe('主人')
    expect(me.person.complete).toBe(true)

    // /sign-in redirects to /
    const signInPage = await fetch(`${base}/sign-in`, { redirect: 'manual' })
    expect(signInPage.status).toBe(302)
    expect(signInPage.headers.get('location')).toBe('/')

    // Auth / registration endpoints are disabled
    const smsRes = await fetch(`${base}/api/auth/sms/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: '13800138000' }) })
    expect(smsRes.status).toBe(404)

    // Adding a device and issuing an install offer works without SMS/password confirmation
    const addRes = await fetch(`${base}/api/devices`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'win-box' }) })
    expect(addRes.status).toBe(200)
    const offer = await fetch(`${base}/api/devices/win-box/offer`, { method: 'POST' }).then((r) => r.json()) as { install: string }
    const installPath = new URL(offer.install).pathname

    // PowerShell one-liner and windows binary download work
    const ps1 = await fetch(`${base}${installPath}/install.ps1`)
    expect(ps1.status).toBe(200)
    const ps1Text = await ps1.text()
    expect(ps1Text).toContain('Invoke-WebRequest')
    expect(ps1Text).toContain('superpi-device.exe')

    const exe = await fetch(`${base}${installPath}/windows-x64`)
    expect(exe.status).toBe(200)
    expect(await exe.text()).toBe('fake-exe')

    // Creating a project works directly
    const projRes = await fetch(`${base}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Test Team' }) })
    expect(projRes.status).toBe(200)
  })

  test('toolbox exposes Playwright MCP tools when browser profileDir is configured', async () => {
    const tools = await toolbox({ browser: { profileDir: '/tmp/superpi-test-browser' } })
    cleanup.push(() => tools.close?.())
    const names = tools.tools.map((t) => t.name).sort()
    expect(names).toEqual(['browser_call', 'browser_list_tools'])
  })
})
