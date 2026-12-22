/**
 * For whoever runs the deployment, on one of its pods: the people, and tokens for programs.
 *
 *   node src/people.ts list                                              the people, and how many sign-ins each has
 *   node src/people.ts add --phone <phone> [--name <name>] [--id <tenant id>]   a person before they sign in for the first time:
 *                                                                        with `--id`, the person of a tenant that is there already
 *   node src/people.ts token --person <id> [--label <label>]             a token for a program, sent as `Authorization: Bearer`
 *
 * People sign in themselves, with a code sent to their phone. DATA_DIR is the deployment's data directory, ADMIN_PHONES
 * the phone numbers of its administrators.
 */
import { join } from 'node:path'
import { Accounts, NoAccount } from './accounts/accounts.ts'

const [command, ...rest] = process.argv.slice(2)
const flag = (name: string): string | undefined => { const at = rest.indexOf(`--${name}`); return at >= 0 ? rest[at + 1] : undefined }
const accounts = Accounts.open(join(process.env.DATA_DIR ?? '/var/lib/superpi', 'accounts.sqlite'), { admins: (process.env.ADMIN_PHONES ?? '').split(',').map((phone) => phone.trim()) })
try {
  const phone = flag('phone'), person = flag('person')
  if (command === 'list') for (const each of accounts.people()) console.log(`${each.id}  ${each.phone}  ${each.admin ? 'admin' : '     '}  ${each.disabled ? 'stopped' : '       '}  ${accounts.signIns.of(each.id).length} sign-ins  ${each.name}${each.username ? `  (${each.username})` : ''}`)
  else if (command === 'add' && phone) console.log(accounts.add(phone, flag('name'), flag('id')).id)
  else if (command === 'token' && person) console.log(accounts.signIns.issue(person, flag('label') ?? 'token', 'token').token)
  else {
    console.error('usage: node src/people.ts list | add --phone <phone> [--name <name>] [--id <tenant id>] | token --person <id> [--label <label>]')
    process.exitCode = 2
  }
} catch (error) {
  if (!(error instanceof NoAccount)) throw error
  console.error(error.message)
  process.exitCode = 1
} finally {
  accounts.close()
}
