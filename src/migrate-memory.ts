import { parseArgs } from 'node:util'
import { migrate, migrateProfile } from './memory/migrate.ts'

const { values } = parseArgs({ options: { tenant: { type: 'string' }, ticket: { type: 'string' }, apply: { type: 'boolean' },
  profile: { type: 'boolean' }, 'restore-profile': { type: 'boolean' } } })
const restore = !!values['restore-profile']
if (!values.tenant || values.ticket === '' || [!!values.ticket, !!values.profile, restore].filter(Boolean).length > 1) {
  throw new Error('Usage: node src/migrate-memory.ts --tenant ID [--ticket ID | --profile | --restore-profile] [--apply]')
}
const result = values.profile || restore
  ? await migrateProfile(process.env, values.tenant, values.apply, restore)
  : await migrate(process.env, values.tenant, values.apply, values.ticket)
console.log(JSON.stringify({ dryRun: !values.apply, ...result }))
if ('conflict' in result && (result.conflict || result.oversized)) process.exitCode = 2
