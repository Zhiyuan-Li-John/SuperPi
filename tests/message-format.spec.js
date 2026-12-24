import { expect, it } from 'vitest'
import { messageSpans, tableCells, userMessage } from '../web/message-format.js'

it('keeps absolute errors and code with pipes in their Markdown columns', () => {
  expect(tableCells('| \\|r\\|>3 像素 | 2 / 0.2 | 0 / 0.0 | B |')).toEqual(['|r|>3 像素', '2 / 0.2', '0 / 0.0', 'B'])
  expect(tableCells('| `x|y` | | 0 |')).toEqual(['`x|y`', '', '0'])
  expect(tableCells('| x\\\\| 2 |')).toEqual(['x\\\\', '2'])
})

it('renders the same Chinese emphasis and file name in a user bubble as in the draft', () => {
  const text = '找到了，**32 张 Cursor 发票**已打包，下载 `账单.zip`。\n\n原件在**桌面 → 10月账单**。'
  expect(messageSpans(text).map(({ start, end }) => text.slice(start, end))).toEqual(['32 张 Cursor 发票', '账单.zip', '桌面 → 10月账单'])
  expect(userMessage(text)).toBe('找到了，<strong>32 张 Cursor 发票</strong>已打包，下载 <code>账单.zip</code>。\n\n原件在<strong>桌面 → 10月账单</strong>。')
})

it('nests marks inside a heading and preserves small and large text', () => {
  expect(userMessage('## **核对 `a.zip`**\n<big>**重点**</big>和<small>脚注</small>')).toBe(
    '<span class="msg-h2"><strong>核对 <code>a.zip</code></strong></span>\n<big><strong>重点</strong></big>和<small>脚注</small>')
})

it('keeps incomplete input, escapes, arithmetic and source code literal', () => {
  for (const text of ['**正在输入', '****', '\\**原文\\**', '2 ** 3 ** 4', '#42', '`单边', '```py\n# title\nx**y**z\n```',
    '$x**2+y**2$', '\\(a**b**c\\)', '$$\n**x**\n$$', '\\[\n# **y**\n\\]']) {
    expect(userMessage(text)).toBe(text)
  }
  expect(userMessage('`**原文**` 和 **结论**')).toBe('<code>**原文**</code> 和 <strong>结论</strong>')
})

it('does not turn HTML, styles or links into executable user markup', () => {
  expect(userMessage('**<img src=x>** & <big onclick="x">danger</big>')).toBe(
    '<strong>&lt;img src=x&gt;</strong> &amp; &lt;big onclick=&quot;x&quot;&gt;danger&lt;/big&gt;')
  expect(userMessage('`<script>`')).toBe('<code>&lt;script&gt;</code>')
})

it('keeps UTF-16 offsets for emoji selections and resumes styling after a code fence', () => {
  const text = '~~~md\n**raw**\n~~~\n😀 **完成**'
  const [span] = messageSpans(text)
  expect(text.slice(span.from, span.to)).toBe('**完成**')
  expect(text.slice(span.start, span.end)).toBe('完成')
})
