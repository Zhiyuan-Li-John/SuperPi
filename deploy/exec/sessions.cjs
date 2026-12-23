// One shared flock per admitted command. A process exit releases the lock even if the client disconnects.
const { readFileSync, statSync } = require('node:fs')
const { createServer } = require('node:http')
const inode = statSync('/home/user/.sshd/running', { bigint: true }).ino
createServer((request, response) => {
  if (request.url !== '/metrics') return response.writeHead(404).end()
  try {
    const count = readFileSync('/proc/locks', 'utf8').split('\n').filter(line => {
      const fields = line.trim().split(/\s+/)
      return fields[1] === 'FLOCK' && fields[3] === 'READ' && fields[5]?.endsWith(':' + inode)
    }).length
    response.setHeader('Content-Type', 'text/plain; version=0.0.4')
    response.end('superpi_running_commands ' + count + '\n')
  } catch {
    response.writeHead(503).end()
  }
}).listen(Number(process.env.METRICS_PORT))
