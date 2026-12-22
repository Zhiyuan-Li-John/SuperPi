import type { ToolRegistration } from '@earendil-works/pi-durable'
import { ExecutionError } from '@earendil-works/pi-durable/env'
import { createBashTool } from '@earendil-works/pi-durable/tools'
import { num, obj, opt, str } from '@earendil-works/pi-schema'

/** Seconds a command may take when the model that runs it gives it no time of its own. */
export const SECONDS = 120

const uncertain = 'The command may have changed files or external state. Its final outcome is unknown.'

/** Bound the command's wait. Neither a timeout nor loss of its result rolls back side effects. */
export function bash(seconds = SECONDS, deadline?: () => number | undefined): ToolRegistration {
  const tool = createBashTool()
  const execute: typeof tool.execute = async (args, api, context) => {
    // Evaluations can reserve part of a fixed wall budget for the answer. Recompute after any approval wait.
    const until = deadline?.(), requested = args.timeout ?? seconds
    const left = until === undefined ? Infinity : Math.floor((until - Date.now()) / 1000)
    if (!(left > 0)) throw new Error('Command did not start. The host command deadline has been reached.')
    const timeout = Math.min(requested, left)
    try {
      return await tool.execute({ ...args, timeout }, api, context)
    } catch (error) {
      if (error instanceof ExecutionError && error.code === 'unknown') {
        throw new Error(`${error.message}\n${uncertain}`, { cause: error })
      }
      if (!(error instanceof Error) || !error.message.startsWith('Command timed out')) throw error
      const reason = timeout < requested
        ? `Command stopped after ${timeout}s at the host command deadline (requested ${requested}s).`
        : args.timeout === undefined ? `Command stopped after ${seconds} seconds, the default.` : error.message
      throw new Error(`${reason}\n${uncertain}`, { cause: error })
    }
  }
  return {
    ...tool,
    description: `${tool.description.replace(/ Optionally provide a timeout in seconds\.$/, '')} A command that runs longer than ${seconds} seconds is stopped, unless \`timeout\` gives it more.${deadline ? ' The host command deadline also applies.' : ''}`,
    parameters: obj({
      command: str({ description: 'Bash command to execute' }),
      timeout: opt(num({ description: `Seconds the command may run before it is stopped. Default ${seconds}: set it for a command that needs longer.` })),
    }, { open: true }),
    execute,
  } as ToolRegistration
}
