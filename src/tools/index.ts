/**
 * The tools every person's agents have beyond those of the machine they work on: the same for everyone, as the model
 * is. They are tools of the harness like any other, and run on this pod; where one needs a file it reads it through the
 * calling conversation's environment. What differs from person to person (their own servers and accounts) is not here.
 */
import type { ToolRegistration } from '@earendil-works/pi-durable'
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node'
import type { ImageProcessor } from '@earendil-works/pi-durable/tools'
import { type BrowserOptions, PlaywrightMcpBridge } from './browser.ts'
import { deepseek } from './deepseek.ts'
import { ocrTool } from './ocr.ts'
import { webTools } from './web.ts'

export type Toolbox = {
  /** For agents that work somewhere: a ticket's worker and its subagents. */
  tools: readonly ToolRegistration[]
  /** Fits the images `read` gives the model to what the model takes: a photo is scaled down, a BMP converted. */
  images?: ImageProcessor
  /** Release any long-lived tool bridges (such as Playwright MCP) on process shutdown. */
  close?: () => Promise<void>
}

/** The toolbox of a deployment: images made to fit; with DeepSeek's key, web_search, web_fetch and ocr; with browser options, Playwright MCP tools. */
export async function toolbox(options: { key?: string; fetch?: typeof fetch; browser?: BrowserOptions }): Promise<Toolbox> {
  const images = await createNodePhotonImages()
  const tools: ToolRegistration[] = []
  if (options.key) {
    const call = deepseek({ ...options, key: options.key })
    tools.push(...webTools(call), ocrTool(call))
  }
  const bridge = options.browser ? new PlaywrightMcpBridge(options.browser) : undefined
  if (bridge) tools.push(...bridge.tools())
  return { tools, images, ...(bridge ? { close: () => bridge.close() } : {}) }
}
