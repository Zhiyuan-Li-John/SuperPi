import type { ToolRegistration } from '@earendil-works/pi-durable';
import { createBashTool } from '@earendil-works/pi-durable/tools';
import { num, obj, opt, str } from '@earendil-works/pi-schema';

/** Default command timeout in seconds when the model does not pass an explicit `timeout`. */
export const DEFAULT_BASH_TIMEOUT_SECONDS = 120;

/**
 * Wraps Pi Durable's `bash` tool with a default timeout (aligned with super_pi `src/tools/bash.ts`).
 * Prevents a hung command from stalling a Worker or Subagent indefinitely while telling the model
 * how to pass an explicit `timeout` when a command genuinely needs longer.
 */
export function createBoundedBashTool(seconds = DEFAULT_BASH_TIMEOUT_SECONDS): ToolRegistration {
  const tool = createBashTool();
  const execute: typeof tool.execute = async (args, api, context) => {
    try {
      return await tool.execute({ ...args, timeout: args.timeout ?? seconds }, api, context);
    } catch (error) {
      if (args.timeout !== undefined || !(error instanceof Error) || !error.message.startsWith('Command timed out')) {
        throw error;
      }
      throw new Error(
        `Command stopped after ${seconds} seconds, the default. If it needs longer, run it again with \`timeout\` set to the seconds it needs.`,
      );
    }
  };
  return {
    ...tool,
    description: `${tool.description.replace(/ Optionally provide a timeout in seconds\.$/, '')} A command that runs longer than ${seconds} seconds is stopped, unless \`timeout\` gives it more.`,
    parameters: obj(
      {
        command: str({ description: 'Bash command to execute' }),
        timeout: opt(
          num({
            description: `Seconds the command may run before it is stopped. Default ${seconds}: set it for a command that needs longer.`,
          }),
        ),
      },
      { open: true },
    ),
    execute,
  } as ToolRegistration;
}
