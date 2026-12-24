import { expect, it } from 'vitest'
import { actionLabel, activityGroups, answerSources, elapsedLabel, readTurn, taskRounds, transcriptRows } from '../web/turn-process.js'

const question = id => ({ kind: 'request', text: '', person: { id, text: '再查一次' } })
const said = text => ({ kind: 'said', text })
const run = callId => ({ kind: 'call', tool: 'bash', args: '{"command":"pwd"}', callId })
const done = callId => ({ kind: 'result', tool: 'bash', text: callId, callId })
const entries = (...steps) => steps.map((step, id) => ({ id, at: id * 3000, rows: [step] }))

it('shows a timed turn even for a direct follow-up with no tools, excluding the pause between turns', () => {
  const rows = transcriptRows(entries(question('a'), run('one'), done('one'), said('广州明天'), question('b'), said('广州后天')))
  const [a, b] = taskRounds(rows)
  expect(a.steps[0].result.text).toBe('one')
  expect(elapsedLabel(a.start, a.end)).toBe('用时 9 秒')
  expect(elapsedLabel(b.start, b.end)).toBe('用时 3 秒')
  expect(b.steps).toEqual([])
  expect(b.answers.map(x => x.text)).toEqual(['广州后天'])
  expect(rows[1].result).toBeUndefined()
})

it('keeps narration in order, groups only adjacent tools, pairs reordered results by id and keeps delivered files local', () => {
  const file = { id: 'artifact', name: 'result.csv' }
  const rows = transcriptRows(entries(question('a'), said('先对齐时区'), run('A'), run('B'), done('B'), done('A'),
    said('再查预报'), { kind: 'thinking', text: 'hidden' }, run('C'), { ...done('C'), file }, said('答复'), question('b'), run('D')))
  const [a, b] = taskRounds(rows, true, 'b')
  const groups = activityGroups(a.steps)
  expect(groups.map(g => g.text ?? g.calls.map(c => c.result.text))).toEqual(['先对齐时区', ['A', 'B'], '再查预报', ['C']])
  expect(a.files).toEqual([file])
  expect(b.files).toEqual([])
  expect(a.live).toBe(false)
  expect(b.live).toBe(true)
  expect(b.steps[0].result).toBeUndefined()
  expect(taskRounds([...rows, done('D'), said('好了')], false)[1].answers).toHaveLength(1)
})

it('never reopens the previous answer when a new question has yet to reach the worker', () => {
  const rows = transcriptRows(entries(question('a'), said('原回复')))
  expect(taskRounds(rows, true, 'b')[0]).toMatchObject({ live: false, answers: [expect.objectContaining({ text: '原回复' })] })
})

it('keeps a resumed tool with the new request, and legacy result pairing cannot cross a question', () => {
  const rows = transcriptRows(entries(question('a'), run(), { kind: 'request', text: '{"kind":"follow_up","note":"resume"}' },
    run(), question('b'), done(), said('后来')))
  const [a, b] = taskRounds(rows)
  expect(a.steps[0].result).toBeUndefined()
  expect(b.steps[0].result.kind).toBe('result')
  expect(b.person.id).toBe('b')
})

it('walks back page boundaries by question id, not similar words or ticket position', async () => {
  const items = entries(question('a'), run('1'), done('1'), said('A'), question('b'), said('B'))
  const page = async before => before == null ? { items: items.slice(2), first: 2, more: true } : { items: items.slice(0, 2), first: 0, more: false }
  expect((await readTurn('a', page)).steps[0].result.text).toBe('1')
  expect((await readTurn('b', page)).steps).toEqual([])
  expect(await readTurn('absent', page)).toBeUndefined()
  expect(await readTurn('b', page, () => false)).toBeUndefined()
})

it('keeps a partial active turn expanded while its question is on an older page', () => {
  const rows = transcriptRows(entries(run('in-progress')))
  const [part] = taskRounds(rows, true, 'older')
  expect(part.live).toBe(true)
  expect(part.person).toBeUndefined()
})

it('keeps a clarification with its question, then starts a separate process for the user’s decision', () => {
  const ask = { kind: 'reply', text: '', question: '选择哪一组？' }
  const rows = transcriptRows(entries(question('first'), run('read'), done('read'), ask, question('second'), run('compare')))
  const [first, second] = taskRounds(rows, true, 'second')
  expect(first.answers).toMatchObject([ask])
  expect(first.live).toBe(false)
  expect(second.live).toBe(true)
  expect(second.steps.map(s => s.callId)).toEqual(['compare'])
})

it('preserves the end of a turn across pages without pulling in newer questions', async () => {
  const pages = entries(question('a'), run('one'), done('one'), said('answer'), question('b'), run('two'), done('two'), said('new'))
  const page = async (before = pages.length) => {
    const first = Math.max(0, before - 3)
    return { items: pages.slice(first, before), first, more: first > 0 }
  }
  const turn = await readTurn('a', page)
  expect(turn.steps.map(s => s.result.text)).toEqual(['one'])
  expect(turn.answers.map(s => s.text)).toEqual(['answer'])
})

it('groups mixed file changes and commands by public update without hiding failures or duplicate paths', () => {
  const edit = (tool, path) => ({ kind: 'call', tool, path, result: { text: 'OK' } })
  const first = [edit('write', '/a'), edit('edit', '/a'), edit('edit', '/b'),
    ...Array.from({ length: 7 }, (_, i) => ({ ...run(i), result: done(i) }))]
  const groups = activityGroups([...first, said('检查结果'), run('pending'), { ...run('failed'), result: { error: true } }])
  expect(groups).toHaveLength(3)
  expect(actionLabel(groups[0], false)).toBe('已编辑 2 个文件 · 已运行 7 条命令')
  expect(groups[0].calls).toEqual(first)
  expect(actionLabel(groups[2], true)).toBe('正在运行 2 条命令（1 次失败）')
  expect(actionLabel(groups[2], false)).toContain('未返回结果')
  expect(actionLabel(activityGroups([edit('edit', undefined)])[0], false)).toBe('已执行 1 次文件操作')
  expect(actionLabel(activityGroups([edit('edit', '/b'), { ...run('failed'), result: { error: true } }])[0], false))
    .toBe('已编辑 1 个文件 · 失败：运行 1 条命令')
})

it('groups only actual tool result images and counts all the captured images', () => {
  const read = { kind: 'call', tool: 'read', args: '{"path":"not-necessarily-an-image.png"}' }
  const picture = images => ({ ...read, result: { images, text: '[图片]' } })
  const groups = activityGroups([read, picture(['2/0/0', '2/0/1']), picture(['4/0/0']), said('继续'), picture(['7/0/0']), read])
  expect(groups.map(g => g.kind)).toEqual(['read', 'images', undefined, 'images', 'read'])
  expect(actionLabel(groups[1], false)).toBe('已查看 3 张图像')
  expect(actionLabel(groups[3], false)).toBe('已查看 1 张图像')
})

it('reads long turns across pages, then only new entries, keeping call results and narration in order', async () => {
  const items = entries(question('a'), said('检查'), ...Array.from({ length: 105 }, (_, i) => [run(String(i)), done(String(i))]).flat(), run('last'))
  const cursor = {}, requests = []
  const page = async (before, after) => {
    requests.push([before, after])
    const end = before ?? items.length
    const slice = after == null ? items.slice(Math.max(0, end - 100), end) : items.slice(after + 1, after + 101)
    return { items: slice, first: slice[0]?.id, last: slice.at(-1)?.id, more: after == null ? end > 100 : after + 101 < items.length }
  }
  const refresh = () => readTurn('a', page, () => true, true, cursor)
  const active = await refresh()
  expect(requests).toHaveLength(3)
  expect(active.steps).toHaveLength(107)
  expect(active.steps.at(-1).result).toBeUndefined()
  const last = items.at(-1).id
  items.push({ id: last + 1, rows: [done('last'), said('完成')] }, { id: last + 2, rows: [question('b'), run('next')] })
  const finished = await refresh()
  expect(requests.slice(3)).toEqual([[undefined, last]])
  expect(finished.steps.at(-1).result.text).toBe('last')
  expect(finished.answers.map(x => x.text)).toEqual(['完成'])
  expect(finished.live).toBe(false)
  expect(await readTurn('a', page, () => false, true, cursor)).toBeUndefined()
})

it('keeps seconds and omits untrustworthy durations', () => {
  expect(elapsedLabel(0, 340000)).toBe('用时 5 分钟 40 秒')
  expect(elapsedLabel(0, 490)).toBe('用时不到 1 秒')
  expect(elapsedLabel(10, 0)).toBe('查看过程')
  expect(elapsedLabel(null, null)).toBe('查看过程')
})

it('preserves meaningful action labels without echoing commands or claiming a missing result succeeded', () => {
  const label = (calls, live = false) => actionLabel({ calls, tool: calls[0].tool }, live, '搜索网页')
  const web = { kind: 'call', tool: 'web_search', args: '{"query":"本周降水预报"}' }
  expect(label([web], true)).toBe('正在查询本周降水预报')
  expect(label([web])).toContain('未返回结果')
  expect(label([{ ...web, result: { text: 'test' } }])).toBe('已完成：查询本周降水预报')
  expect(label([{ ...web, result: { error: true } }])).toBe('失败：查询本周降水预报')
  expect(label([run('a'), run('b')], true)).toBe('正在运行 2 条命令')
  expect(label([{ ...run('a'), result: done('a') }])).toBe('已运行 1 条命令')
})

it('keeps the cited titles and original destinations together in a deduplicated footer', () => {
  const source = '[数据表](https://example.org/report?a=1&b=2)'
  const result = answerSources('正文。\n\n**来源：**' + source + ' · [原文](https://example.org/) · ' + source)
  expect(result.body).toBe('正文。')
  expect(result.label).toBe('来源：')
  expect([...result.links]).toEqual([['https://example.org/report?a=1&b=2', '数据表'], ['https://example.org/', '原文']])
  expect(answerSources('正文\n[查看天气来源](https://example.org/)').links.size).toBe(1)
  expect(answerSources('正文\n**来源**：\n- ' + source).links.size).toBe(1)
})

it('leaves inline citations, ordinary links, untrusted schemes and code samples alone', () => {
  for (const text of [
    '正文中有 [文档](https://example.org/doc) 可供查阅。',
    '正文\n[下载附件](https://example.org/a.zip)',
    '来源：[地址](javascript:alert(1))',
    '来源：文本解释 [网页](https://example.org)',
    '来源：[私有链接](https://a:b@example.org/)',
    '```md\n来源：[文档](https://example.org)\n```',
    '```md\n来源：[文档](https://example.org)',
  ]) expect(answerSources(text)).toBeUndefined()
})
