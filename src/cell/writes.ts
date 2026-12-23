/**
 * What a shell command writes, as far as its text says: the paths it changes, and whether it changes the machine
 * itself. Rules and no model: the command is split into its simple commands, and each is looked up by its name. One
 * that is known to write tells its paths; one that is known to only read tells none; any other may write where it
 * runs, so the folder it runs in is its path. A command that changes the machine, whatever its paths, is `system`.
 *
 * What the text does not say is not found: what a script writes that the command runs, a path a variable holds that is
 * set where the command does not show, a program that is not listed and writes a path it is given.
 */

/** A path a command writes; `folder` is one that is known to be a folder. */
export type Target = { path: string; folder?: true }
/** What a command writes: its paths, whole, and the words of what in it changes the machine. */
export type Written = { targets: Target[]; system?: string }
/** Where a command runs, with platform-specific rules only for a known system. */
export type Shell = { cwd: string; home: string; windows?: boolean; linux?: boolean; inspection?: boolean }

/** A path as paths are compared: slashes one way, a drive as Git Bash names it (`C:\x` is `/c/x`), `.` and `..` resolved. */
export function plain(path: string, windows = false): string {
  const drive = /^[A-Za-z]:([\\/]|$)/.test(path)
  const text = (windows || drive || path.startsWith('\\\\') ? path.replaceAll('\\', '/') : path).replace(/^([A-Za-z]):(?=\/|$)/, (_, letter: string) => `/${letter.toLowerCase()}`)
  const parts: string[] = []
  for (const part of text.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

/** Whether a plain path is a plain folder, or inside it. On Windows names differ by more than their case. */
export function within(path: string, folder: string, windows = false): boolean {
  const [inner, outer] = windows ? [path.toLowerCase(), folder.toLowerCase()] : [path, folder]
  return inner === outer || outer === '/' || inner.startsWith(`${outer}/`)
}

/** The folder a plain path is in. */
export const parent = (path: string): string => path.slice(0, path.lastIndexOf('/')) || '/'

type Part = { words: string[]; outs: string[] } | '(' | ')'

/**
 * A command's simple commands in order, each with its words and the files its output is sent to; `(` and `)` are
 * where a subshell or a substitution begins and ends. `literal` is for the text of a Windows shell, where a backslash
 * is a part of a path.
 */
function parts(command: string, literal: boolean): Part[] {
  const out: Part[] = [], heredocs: string[] = [], size = command.length
  let words: string[] = [], outs: string[] = [], word: string | undefined, to: 'out' | 'drop' | undefined
  const endWord = () => {
    if (word === undefined) return
    if (to === 'out') outs.push(word)
    else if (to !== 'drop') words.push(word)
    word = to = undefined
  }
  const endPart = () => {
    endWord()
    to = undefined
    if (words.length || outs.length) out.push({ words, outs })
    words = []
    outs = []
  }
  /** Ends the word before a redirection, which a file descriptor's number is a part of. */
  const redirect = () => {
    if (word !== undefined && /^\d+$/.test(word)) word = undefined
    else endWord()
  }
  for (let i = 0; i < size; i++) {
    const c = command[i]!, next = command[i + 1]
    if (c === '\\' && !literal) {
      if (next !== '\n') word = (word ?? '') + (next ?? '')
      i++
    } else if (c === '\'') {
      const end = command.indexOf('\'', i + 1)
      word = (word ?? '') + command.slice(i + 1, end < 0 ? size : end)
      i = end < 0 ? size : end
    } else if (c === '"') {
      word ??= ''
      for (i++; i < size && command[i] !== '"'; i++) {
        if (command[i] === '\\' && !literal && '"\\$`'.includes(command[i + 1] ?? ' ')) i++
        word += command[i] ?? ''
      }
    } else if (c === ' ' || c === '\t' || c === '\r') endWord()
    else if (c === '\n') {
      endPart()
      // What a here-document holds is what a command reads, and no command.
      for (let end = heredocs.shift(); end !== undefined; end = heredocs.shift()) {
        for (let from = i + 1; ; ) {
          const at = command.indexOf('\n', from), line = command.slice(from, at < 0 ? size : at)
          if (at < 0 || line.trim() === end) { i = at < 0 ? size : at; break }
          from = at + 1
        }
      }
    } else if (c === ';' || c === '`') endPart()
    else if (c === '&' && next === '>') redirect()
    else if (c === '&' || c === '|') {
      if (next === c || (c === '|' && next === '&')) i++
      endPart()
    } else if (c === '(' || c === ')') {
      // A word that ends in a substitution keeps its `$`: what it holds is not known.
      endPart()
      out.push(c)
    } else if (c === '>') {
      redirect()
      if (command[i + 1] === '>') i++
      if (command[i + 1] === '|') i++
      if (command[i + 1] === '(') continue
      const fd = command[i + 1] === '&' ? /^&(\d+|-)/.exec(command.slice(i + 1)) : null
      if (fd) i += fd[0].length
      else { if (command[i + 1] === '&') i++; to = 'out' }
    } else if (c === '<') {
      redirect()
      if (next === '(') continue
      if (command.startsWith('<<<', i)) { i += 2; to = 'drop'; continue }
      if (next === '<') {
        const named = /^<<-?\s*(['"]?)([^\s'"<>|;&()]+)\1/.exec(command.slice(i))
        if (named) { heredocs.push(named[2]!); i += named[0].length - 1 } else i++
        continue
      }
      const fd = next === '&' ? /^&(\d+|-)/.exec(command.slice(i + 1)) : null
      if (fd) i += fd[0].length
      else to = 'drop'
    } else if (c === '#' && word === undefined && !literal) {
      const at = command.indexOf('\n', i)
      i = (at < 0 ? size : at) - 1
    } else word = (word ?? '') + c
  }
  endPart()
  return out
}

const set = (names: string): Set<string> => new Set(names.trim().split(/\s+/))

/** Words a shell has before a command, which are none. */
const KEYWORDS = set('{ } ! then do else elif if while until time fi done esac')
const ASSIGN = /^([A-Za-z_]\w*)=(.*)$/s
/** Commands that write no file by themselves. */
const READS = set(`ls ll la dir cat bat head tail less more wc grep egrep fgrep rg ag ack fd stat file du df pwd echo printf which whereis where type hash printenv date cal
  whoami hostname uname id groups ps pgrep top htop free uptime w who last nvidia-smi nvtop nproc lscpu lsblk lsusb lspci lsof lsmod dmesg journalctl tree diff cmp comm uniq cut tr
  paste column fold fmt nl rev tac jq yq xxd hexdump od strings base64 md5sum sha1sum sha256sum sha512sum shasum cksum md5 basename dirname realpath readlink test [ [[ true false :
  sleep wait set unset alias unalias read shift return exit break continue trap ulimit umask seq expr bc let getconf locale man help history jobs fg bg kill pkill killall taskkill
  tasklist ping traceroute dig nslookup host ip ifconfig ipconfig netstat ss route arp ssh sw_vers system_profiler ioreg vm_stat mdfind mdls systeminfo ver findstr clear cls tput
  stty iostat vmstat mpstat getent apt-cache dpkg-query tty numfmt for case select function mktemp`)
const POWERSHELL_READS = /^(get|test|select|measure|format|convertto|convertfrom|resolve|split|join|compare|group|where|sort|foreach)-[a-z]+$|^write-(output|host|verbose|warning|error|debug|information|progress)$|^out-(null|string|host|default)$/
// Background inventory can query runtime versions without running scripts or managing processes.
const VERSION_QUERIES = set('python py node deno bun r rscript julia java javac ruby perl rustc cargo gcc g++ clang clang++ cmake make docker podman uv')
const NOT_INVENTORY = set('kill pkill killall taskkill ssh scp rsync curl wget ping traceroute dig nslookup host ip ifconfig route arp mktemp')
/** Commands that change the machine whatever they are given. */
const SYSTEM = set(`sudo su doas pkexec runas gsudo shutdown reboot halt poweroff init telinit wipefs mkswap swapoff umount partprobe sfdisk gdisk sgdisk losetup cryptsetup
  lvcreate lvremove vgcreate pvcreate format diskpart bcdedit useradd userdel usermod groupadd groupdel groupmod passwd chpasswd visudo adduser deluser chsh chfn setenforce
  modprobe rmmod insmod update-alternatives update-grub grub-install dracut update-initramfs locale-gen dpkg-reconfigure chroot setcap msiexec setx regedit dism`)
const POWERSHELL_SYSTEM = /^(set-executionpolicy|(un)?install-(module|package|script)|update-module|(stop|start|restart|set|new|remove)-service|(restart|stop|rename)-computer|(enable|disable)-windowsoptionalfeature|(add|remove)-appxpackage|add-windowscapability|(new|remove|set)-localuser|add-localgroupmember|(new|set|remove)-netfirewallrule|set-netfirewallprofile|(un)?register-scheduledtask|(set|add)-mppreference|enable-psremoting|set-timezone|format-volume|clear-disk|initialize-disk|(new|remove)-partition)$/
/** Commands that write every path they are given. */
const PATHS = set('rm rmdir unlink shred touch mkfifo truncate mkdir md trash tee sponge mv move ren rename del erase rd')
/** Commands of cmd, whose options begin with a slash. */
const CMD = set('del erase rd move copy xcopy robocopy ren rename md mklink')
/** Commands that write the last path they are given. */
const LAST = set('cp copy xcopy install rsync scp ditto ln')
/** What comes before a command and runs it: the options of each that take a value, and how many words it takes itself. */
const WRAPS: Record<string, { valued?: Set<string>; takes?: number }> = {
  env: { valued: set('-u --unset -C --chdir -S') }, nohup: {}, nice: { valued: set('-n --adjustment') }, ionice: { valued: set('-c -n -p') }, command: {}, builtin: {},
  exec: { valued: set('-a') }, stdbuf: { valued: set('-i -o -e') }, timeout: { valued: set('-k --kill-after -s --signal'), takes: 1 }, setsid: {}, caffeinate: { valued: set('-t -w') },
  watch: { valued: set('-n --interval') }, winpty: {}, xargs: { valued: set('-n -I -P -L -d -a -E -s --max-args --max-procs') },
}
const GIT_READS = set(`status log diff show ls-files ls-remote ls-tree rev-parse rev-list describe blame grep cat-file shortlog reflog whatchanged name-rev merge-base check-ignore
  count-objects var version help show-ref for-each-ref diff-tree diff-files diff-index`)
/** The parameters of a PowerShell command that take no value, and those whose value is a path. */
const SWITCHES = set('recurse force confirm whatif verbose append noclobber passthru nonewline asbytestream debug')
const NAMED = set('path literalpath destination destinationpath filepath outfile')
/** The short names of PowerShell's commands that write. */
const ALIASES = set('ri mi cpi ni rni ac clc iwr irm epcsv')
const NONE: Target[] = []

type Effect = Target[] | { system: string } | undefined

/** What a command writes, as far as its text says. */
export function written(command: string, shell: Shell): Written {
  const targets = new Map<string, Target>(), vars = new Map<string, string>([['HOME', shell.home], ['USERPROFILE', shell.home]])
  const windows = !!shell.windows
  let cwd: string | undefined = plain(shell.cwd, windows), system: string | undefined, venv: string | undefined
  const stack: (string | undefined)[] = []

  /** A word with the variables the command set itself in their place; none for one that begins with another. */
  const filled = (word: string): string | undefined => {
    let unknown = false
    const text = word.replace(/\$(\w+)|\$\{(\w+)\}/g, (all, bare: string | undefined, braced: string | undefined, at: number) => {
      const name = bare ?? braced!, value = name === 'PWD' ? cwd : vars.get(name)
      if (value === undefined && at === 0) unknown = true
      return value ?? all
    })
    return unknown || /^[$`]/.test(text) ? undefined : text
  }
  /** The plain path a word names from where the command is now; none where that cannot be told. */
  const resolve = (word: string): string | undefined => {
    let text = filled(word)
    if (text === undefined || text === '' || text === '-') return undefined
    if (text === '~' || /^~[\\/]/.test(text)) text = shell.home + text.slice(1)
    const rooted = text.startsWith('/') || /^[A-Za-z]:([\\/]|$)/.test(text) || text.startsWith('\\\\')
    if (!rooted && cwd === undefined) return undefined
    return plain(rooted ? text : `${cwd}/${text}`, windows)
  }
  const add = (given: Target): void => {
    // What follows a part the text does not tell, a variable set elsewhere or a substitution, is not known: the folder before it is what is written in.
    const text = filled(given.path), hole = text?.search(/[$`]/) ?? -1
    const target: Target = hole > 0 ? { path: text!.slice(0, text!.lastIndexOf('/', hole) + 1) || './', folder: true } : given
    const path = resolve(target.path)
    if (path === undefined || /^(nul|con)$/i.test(target.path)) return
    // What the system gives to write to and keeps nothing of is no file; any other device is the machine's own.
    if (path.startsWith('/dev/') && !path.startsWith('/dev/shm')) {
      if (!/^\/dev\/((null|zero|stdout|stderr|stdin|tty|random|urandom|full|ptmx)$|(fd|pts)\/)/.test(path)) system ??= `write to ${path}`
      return
    }
    const folder = target.folder || /[\\/]$/.test(target.path)
    const had = targets.get(path)
    if (!had || (folder && !had.folder)) targets.set(path, { path, ...(folder ? { folder: true as const } : {}) })
  }

  const file = (path: string | undefined): Target[] => (path === undefined ? NONE : [{ path }])
  const dir = (path: string | undefined): Target[] => (path === undefined ? NONE : [{ path, folder: true }])
  const sys = (...words: (string | undefined)[]): Effect => ({ system: words.filter(Boolean).join(' ') })
  /** A path under another, as the command would name it. */
  const under = (base: string, path: string): string => (/^([\\/~]|[A-Za-z]:)/.test(path) ? path : `${base}/${path}`)
  const has = (args: string[], ...names: string[]): boolean => args.some((word) => names.includes(word))
  /** Whether a bundle of one-letter options has the letter. */
  const short = (args: string[], letter: string): boolean => args.some((word) => /^-[A-Za-z]+$/.test(word) && word.includes(letter))
  /** The value of an option: the word after it, or what follows its `=`. */
  const value = (args: string[], ...names: string[]): string | undefined => {
    for (const [at, word] of args.entries()) {
      if (names.includes(word)) return args[at + 1]
      const name = names.find((one) => one.startsWith('--') && word.startsWith(`${one}=`))
      if (name) return word.slice(name.length + 1)
    }
    return undefined
  }
  /** The words that are no options, and no values of the options that take one. */
  const rest = (args: string[], valued?: Set<string>): string[] => {
    const found: string[] = []
    for (let at = 0; at < args.length; at++) {
      const word = args[at]!
      if (word === '--') { found.push(...args.slice(at + 1)); break }
      if (word.startsWith('-') && word !== '-') { if (valued?.has(word)) at++ } else if (word) found.push(word)
    }
    return found
  }
  /** The words of a PowerShell command that are no parameters, and its parameters that take a value, by their names. */
  const named = (args: string[]): { given: string[]; by: Map<string, string> } => {
    const given: string[] = [], by = new Map<string, string>()
    for (let at = 0; at < args.length; at++) {
      const word = args[at]!, name = word.slice(1).toLowerCase()
      if (!/^-[A-Za-z]/.test(word)) given.push(word)
      else if (!SWITCHES.has(name) && at + 1 < args.length && !args[at + 1]!.startsWith('-')) by.set(name, args[++at]!)
    }
    return { given, by }
  }
  const nameOf = (word: string): string => word.split(/[\\/]/).pop()!.toLowerCase().replace(/\.(exe|cmd|bat)$/, '')

  /** Carries out a text of commands where the command is now, and comes back to where it was. */
  const inner = (text: string, literal: boolean): Effect => {
    stack.push(cwd)
    carry(parts(text, literal))
    cwd = stack.pop()
    return NONE
  }

  /** What `pip` writes when it installs: the folder it is told, the environment it is run from or that was activated, or else the machine's own Python. */
  const pip = (exe: string, args: string[]): Effect => {
    const act = rest(args)[0]
    if (act === 'download') return undefined
    if (act !== 'install' && act !== 'uninstall') return NONE
    const told = value(args, '-t', '--target', '--prefix', '--root')
    if (told) return dir(told)
    if (has(args, '--user')) return dir('~/.local')
    if (/[\\/]/.test(exe)) { const path = resolve(exe); return path ? dir(parent(parent(path))) : NONE }
    return venv ? dir(venv) : sys('pip', act)
  }

  /** What one simple command writes: its paths, that it changes the machine, or nothing known of it. */
  const effect = (words: string[]): Effect => {
    let at = 0
    for (; at < words.length; at++) {
      const assigned = ASSIGN.exec(words[at]!)
      if (assigned) { const held = filled(assigned[2]!); if (held === undefined) vars.delete(assigned[1]!); else vars.set(assigned[1]!, held) } else if (!KEYWORDS.has(words[at]!)) break
    }
    if (at >= words.length) return NONE
    const exe = words[at]!, name = nameOf(exe).replace(/^(python|pip)[\d.]+$/, '$1'), cmd = CMD.has(name)
    const args = words.slice(at + 1).filter((word) => !(cmd && /^\/[A-Za-z?](:\S*)?$/.test(word)))
    const given = rest(args), sub = args[0]
    if (shell.inspection) {
      if (NOT_INVENTORY.has(name)) return sys(name)
      if (VERSION_QUERIES.has(name) && args.length === 1 && (sub === '--version' || (name === 'python' && sub === '-V'))
        && /^(?:\/(?:usr\/)?(?:local\/)?bin\/|\/opt\/homebrew\/bin\/)?[\w.+-]+$/.test(exe)) return NONE
    }
    const wrap = WRAPS[name]
    if (wrap) {
      // The command it runs begins after its own options, and the words it takes itself.
      let from = 0, takes = wrap.takes ?? 0
      for (; from < args.length; from++) {
        const word = args[from]!
        if (word.startsWith('-') && word !== '-') { if (wrap.valued?.has(word)) from++ } else if (!(name === 'env' && ASSIGN.test(word)) && takes-- <= 0) break
      }
      if (from >= args.length) return NONE
      const did = effect(args.slice(from))
      // What `xargs` runs is given its paths as it goes: they are of where it runs, as far as is known.
      return name === 'xargs' && Array.isArray(did) && !READS.has(nameOf(args[from]!)) ? [...did, ...dir('.')] : did
    }
    if (SYSTEM.has(name) || name.startsWith('mkfs') || POWERSHELL_SYSTEM.test(name)) return sys(name)
    if (PATHS.has(name)) return given.flatMap((path) => (name === 'mkdir' || name === 'md' ? dir(path) : file(path)))
    if (LAST.has(name)) {
      const into = value(args, '-t', '--target-directory')
      if (into) return dir(into)
      const last = given.at(-1)
      if (name === 'ln' && given.length < 2) return dir('.')
      // A path of another machine is no path of this one.
      return given.length < 2 || (/^[\w.@-]{2,}:/.test(last!) && (name === 'scp' || name === 'rsync')) ? NONE : file(last)
    }
    switch (name) {
      case 'cd': case 'chdir': case 'pushd': case 'set-location': case 'sl':
        if (name === 'pushd') stack.push(cwd)
        cwd = given[0] === undefined ? plain(shell.home, windows) : given[0] === '-' ? undefined : resolve(given[0])
        return NONE
      case 'popd':
        cwd = stack.pop() ?? cwd
        return NONE
      case 'export': case 'local': case 'declare': case 'typeset': case 'readonly':
        for (const word of args) { const assigned = ASSIGN.exec(word); if (assigned) { const held = filled(assigned[2]!); if (held !== undefined) vars.set(assigned[1]!, held) } }
        return NONE
      case 'source': case '.': {
        const activated = /^(.*?)[\\/](bin|Scripts)[\\/]activate(\.\w+)?$/i.exec(sub ?? '')
        if (!activated) return undefined
        venv = resolve(activated[1] || '.')
        return NONE
      }
      case 'bash': case 'sh': case 'zsh': case 'dash': case 'ksh': case 'fish': {
        const code = args.findIndex((word) => /^-[A-Za-z]*c$/.test(word))
        return code < 0 ? (given.length ? undefined : NONE) : inner(args[code + 1] ?? '', false)
      }
      case 'eval': return inner(args.join(' '), false)
      case 'powershell': case 'pwsh': {
        const code = args.findIndex((word) => /^-(c|command)$/i.test(word))
        if (code >= 0) return inner(args.slice(code + 1).join(' '), true)
        if (args.some((word) => /^-(f|file)$/i.test(word))) return undefined
        const said = rest(args, new Set(args.filter((word) => /^-(executionpolicy|ep|windowstyle|w)$/i.test(word))))
        return said.length ? inner(said.join(' '), true) : NONE
      }
      case 'cmd': {
        const code = args.findIndex((word) => /^\/[ck]$/i.test(word))
        return code < 0 ? NONE : inner(args.slice(code + 1).join(' '), true)
      }
      case 'invoke-expression': case 'iex': return inner(args.join(' '), true)
      case 'chmod': case 'chown': case 'chgrp': case 'chattr': case 'setfacl': return given.slice(1).flatMap(file)
      case 'icacls': case 'takeown': case 'attrib': case 'cacls': return file(args.find((word) => !/^[+\-/]/.test(word)))
      case 'dd': return args.flatMap((word) => (word.startsWith('of=') ? file(word.slice(3)) : NONE))
      case 'sort': return file(value(args, '-o', '--output'))
      case 'sed': {
        if (!args.some((word) => /^-[A-Za-z]*i/.test(word) || word.startsWith('--in-place'))) return NONE
        const scripted = has(args, '-e', '-f', '--expression', '--file')
        return rest(args, set('-e -f --expression --file')).slice(scripted ? 0 : 1).flatMap(file)
      }
      case 'perl': {
        if (!args.some((word) => /^-[A-Za-z]*i/.test(word))) return undefined
        return rest(args, set('-e -E')).slice(args.some((word) => /^-[A-Za-z]*[eE]$/.test(word)) ? 0 : 1).flatMap(file)
      }
      case 'awk': case 'gawk': case 'mawk': return value(args, '-i') === 'inplace' ? rest(args, set('-i -f -v -F')).slice(has(args, '-f') ? 0 : 1).flatMap(file) : NONE
      case 'patch': return [...dir(value(args, '-d', '--directory') ?? '.'), ...file(value(args, '-o', '--output'))]
      case 'split': case 'csplit': return given[1] && name === 'split' ? file(given[1]) : dir('.')
      case 'ssh-keygen': return has(args, '-l', '-F', '-y') ? NONE : value(args, '-f') ? file(value(args, '-f')) : dir('~/.ssh')
      case 'tar': case 'gtar': case 'bsdtar': {
        const modes = args.filter((word, index) => (index === 0 && !word.startsWith('-')) || /^-[A-Za-z]+$/.test(word)).join('')
          + (has(args, '--extract', '--get') ? 'x' : '') + (has(args, '--create', '--append', '--update') ? 'c' : '')
        if (modes.includes('x')) return dir(value(args, '-C', '--directory') ?? '.')
        if (!/[cru]/.test(modes)) return NONE
        const bundle = args.findIndex((word, index) => (index === 0 || word.startsWith('-')) && /^-?[A-Za-z]*f$/.test(word))
        return file(value(args, '--file') ?? (bundle < 0 ? undefined : args[bundle + 1]))
      }
      case 'unzip': return has(args, '-l', '-t', '-p', '-Z', '-v') ? NONE : dir(value(args, '-d') ?? '.')
      case 'zip': return file(given[0])
      case '7z': case '7za': case '7zz': {
        const into = args.find((word) => word.startsWith('-o'))
        return sub === 'x' || sub === 'e' ? dir(into ? into.slice(2) : '.') : sub === 'l' || sub === 't' ? NONE : file(given[1])
      }
      case 'gzip': case 'gunzip': case 'bzip2': case 'bunzip2': case 'xz': case 'unxz': case 'zstd': case 'unzstd': case 'lz4':
        return short(args, 'c') || short(args, 'l') || short(args, 't') || has(args, '--stdout', '--to-stdout', '--list', '--test') ? NONE : given.flatMap(file)
      case 'curl': return args.flatMap((word, index) => (word === '-o' || word === '--output' ? file(args[index + 1]) : word.startsWith('--output=') ? file(word.slice(9))
        : word === '--output-dir' ? dir(args[index + 1]) : word === '--remote-name' || word === '--remote-name-all' ? dir('.')
        : /^-[A-Za-z]+$/.test(word) ? [...(word.includes('O') ? dir('.') : NONE), ...(word.endsWith('o') ? file(args[index + 1]) : NONE)] : NONE))
      case 'wget': {
        if (has(args, '--spider')) return NONE
        const bundled = args.map((word) => /^-[A-Za-z]*O(.*)$/.exec(word)).find(Boolean)
        const to = value(args, '--output-document') ?? (bundled ? bundled[1] || args[args.indexOf(bundled[0]) + 1] : undefined)
        return to !== undefined ? file(to) : dir(value(args, '-P', '--directory-prefix') ?? '.')
      }
      case 'find': {
        const from = args.findIndex((word) => /^[-(!]/.test(word)), roots = from < 0 ? args : args.slice(0, from), tests = from < 0 ? [] : args.slice(from)
        let writes = tests.includes('-delete')
        for (const [index, word] of tests.entries()) {
          if (!/^-(exec|execdir|ok|okdir)$/.test(word)) continue
          const until = tests.findIndex((other, later) => later > index && (other === ';' || other === '+'))
          const did = effect(tests.slice(index + 1, until < 0 ? undefined : until))
          if (did && !Array.isArray(did)) return did
          if (!did || did.length) writes = true
        }
        return [...(writes ? (roots.length ? roots : ['.']).flatMap(dir) : NONE), ...file(value(tests, '-fprint', '-fls', '-fprint0'))]
      }
      case 'git': {
        const words = [...args]
        let base = '.'
        while (words[0]?.startsWith('-')) {
          if (words[0] === '-C') base = under(base, words[1] ?? '.')
          words.splice(0, words[0] === '-C' || words[0] === '-c' ? 2 : 1)
        }
        const [act, ...more] = words, said = rest(more)
        if (!act || GIT_READS.has(act)) return NONE
        if (act === 'branch') return said.length && !has(more, '-a', '-r', '-l', '--list', '-v', '-vv', '--show-current', '--contains', '--merged', '--no-merged') ? dir(base) : NONE
        if (act === 'tag') return said.length && !has(more, '-l', '--list') ? dir(base) : NONE
        if (act === 'remote') return !said.length || ['show', 'get-url'].includes(said[0]!) ? NONE : dir(base)
        if (act === 'stash' || act === 'worktree') return said[0] === 'list' || (act === 'stash' && said[0] === 'show') ? NONE : [...dir(base), ...(said[0] === 'add' && said[1] ? dir(under(base, said[1])) : NONE)]
        if (act === 'config') return has(more, '--get', '--get-all', '--get-regexp', '-l', '--list') || said.length < 2 ? NONE : has(more, '--global', '--system') ? file('~/.gitconfig') : dir(base)
        if (act === 'clone') return dir(under(base, rest(more, set('-b --branch --depth -o --origin --reference -j --jobs --filter -c --config'))[1] ?? '.'))
        if (act === 'init') return dir(under(base, said[0] ?? '.'))
        return dir(base)
      }
      case 'pip': case 'pip3': return pip(exe, args)
      case 'python': case 'python3': case 'py': return sub === '-m' && args[1] === 'pip' ? pip(exe, args.slice(2)) : undefined
      case 'uv': {
        if (sub === 'pip') return ['install', 'uninstall', 'sync'].includes(args[1] ?? '') ? (has(args, '--system') ? sys('uv pip', args[1]) : dir(value(args, '--target', '--prefix') ?? venv ?? '.')) : NONE
        return (sub === 'tool' && ['install', 'uninstall', 'upgrade'].includes(args[1] ?? '')) || (sub === 'python' && args[1] === 'install') ? sys('uv', sub, args[1]) : undefined
      }
      case 'conda': case 'mamba': case 'micromamba': {
        const act = sub === 'env' ? args[1] : sub
        if (['install', 'remove', 'uninstall', 'update', 'upgrade', 'create', 'clean'].includes(act ?? '')) { const told = value(args, '-p', '--prefix'); return told ? dir(told) : sys(name, act) }
        if (sub === 'init' || (sub === 'config' && has(args, '--set', '--add', '--remove', '--append', '--prepend'))) return sys(name, sub)
        return sub === 'run' ? undefined : NONE
      }
      case 'npm': case 'pnpm': case 'yarn': case 'bun':
        return has(args, '-g', '--global') || sub === 'global' ? sys(name, sub === 'global' ? args[1] : sub, '-g')
          : !sub || ['ls', 'list', 'view', 'info', 'outdated', 'whoami', 'search', 'why', 'root', 'bin', 'prefix', '--version', '-v'].includes(sub) ? NONE : undefined
      case 'gem': case 'pipx': return ['install', 'uninstall', 'update', 'upgrade', 'inject', 'ensurepath'].includes(sub ?? '') ? sys(name, sub) : NONE
      case 'cargo': return sub === 'install' || sub === 'uninstall' ? (value(args, '--root') ? dir(value(args, '--root')) : sys(name, sub)) : undefined
      case 'go': return sub === 'install' || (sub === 'env' && has(args, '-w', '-u')) ? sys(name, sub) : ['version', 'env', 'list', 'doc', 'vet'].includes(sub ?? '') ? NONE : undefined
      case 'apt': case 'apt-get': case 'aptitude':
        return !sub || ['list', 'search', 'show', 'policy', 'depends', 'rdepends', 'changelog', '--version', '-v'].includes(sub) ? NONE : sub === 'download' || sub === 'source' ? undefined : sys(name, sub)
      case 'dpkg': return args.some((word) => /^(-i|-r|-P|-a|--install|--remove|--purge|--configure|--unpack)$/.test(word)) ? sys(name, sub) : NONE
      case 'rpm': return args.some((word) => /^-[iUeF]/.test(word)) ? sys(name, sub) : NONE
      case 'yum': case 'dnf': case 'zypper': case 'apk': case 'snap': case 'flatpak': case 'port': case 'winget': case 'choco': case 'scoop':
        return !sub || /^(list|search|show|info|find|repolist|provides|check-update|history|version|outdated|status|export|which|cat|home|help|features|--version|-v|--info)$/.test(sub) ? NONE : sys(name, sub)
      case 'pacman': case 'yay': case 'paru': return args.some((word) => /^-(S[^sil]*|R\w*|U\w*)$/.test(word)) ? sys(name, sub) : NONE
      case 'brew':
        return ['install', 'uninstall', 'remove', 'rm', 'upgrade', 'update', 'reinstall', 'link', 'unlink', 'tap', 'untap', 'cleanup', 'pin', 'unpin', 'autoremove', 'bundle'].includes(sub ?? '')
          || (sub === 'services' && !!args[1] && !['list', 'info'].includes(args[1])) ? sys(name, sub) : NONE
      case 'ldconfig':
        // Print only the existing Linux loader cache. Other invocations can update shared-library links.
        return shell.linux && !windows && /^(?:\/(?:usr\/)?sbin\/)?ldconfig$/.test(exe) &&
          args.length === 1 && (sub === '-p' || sub === '--print-cache') ? NONE : sys(name)
      case 'systemctl': {
        const act = args.find((word) => !word.startsWith('-'))
        return !act || /^(status|show|cat|help|get-default|is-[a-z-]+|list-[a-z-]+)$/.test(act) ? NONE : sys(name, act)
      }
      case 'service': return !sub || args[1] === 'status' || has(args, '--status-all') ? NONE : sys(name, sub, args[1])
      case 'launchctl': return !sub || /^(list|print|blame|version|help|print-cache|print-disabled|managername|managerpid|manageruid|hostinfo|procinfo|examine)$/.test(sub) ? NONE : sys(name, sub)
      case 'timedatectl': case 'hostnamectl': case 'localectl': case 'loginctl': return !sub || /^(status|show|list|get|is-|-)/.test(sub) ? NONE : sys(name, sub)
      case 'fdisk': case 'parted': return has(args, '-l', '--list', 'print') ? NONE : sys(name)
      case 'mount': case 'swapon': return !args.length || has(args, '-l', '-s', '--show') ? NONE : sys(name)
      case 'diskutil': return !sub || /^(list|info|activity|listfilesystems)$/i.test(sub) || (sub === 'apfs' && args[1] === 'list') ? NONE : sys(name, sub)
      case 'crontab': return has(args, '-l') ? NONE : sys(name)
      case 'iptables': case 'ip6tables': case 'nft': case 'ufw': case 'firewall-cmd':
        return has(args, '-L', '-S', '--list', '--list-rules', '--list-all', '--state', '--get-default-zone') || /^(status|list|show)$/.test(sub ?? '') ? NONE : sys(name, sub)
      case 'sysctl': return args.some((word) => word === '-w' || word === '-p' || word === '--system' || word.includes('=')) ? sys(name) : NONE
      case 'defaults': return /^(write|delete|import|rename)$/.test(sub ?? '') ? sys(name, sub) : NONE
      case 'pmset': return !sub || sub === '-g' ? NONE : sys(name)
      case 'networksetup': return args.some((word) => /^-(set|create|remove|add|delete)/.test(word)) ? sys(name) : NONE
      case 'softwareupdate': return args.some((word) => /^(-i|-ia|-ir|--install|--restart)/.test(word)) ? sys(name) : NONE
      case 'xcode-select': return has(args, '--install', '-s', '--switch', '-r', '--reset') ? sys(name) : NONE
      case 'csrutil': return sub === 'status' ? NONE : sys(name, sub)
      case 'nvram': return has(args, '-d', '-c') || args.some((word) => word.includes('=')) ? sys(name) : NONE
      case 'netsh': return args.some((word) => /^show$/i.test(word)) ? NONE : sys(name)
      case 'reg': return /^(query|compare)$/i.test(sub ?? '') ? NONE : /^(export|save)$/i.test(sub ?? '') ? file(args[2]) : sys(name, sub)
      case 'sc': return !sub || /^(query|queryex|qc|qdescription|qfailure|sdshow|getdisplayname|getkeyname|enumdepend)$/i.test(sub) ? NONE : sys(name, sub)
      case 'net':
        return (/^(start|stop|pause|continue)$/i.test(sub ?? '') && args.length > 1) || (/^(user|localgroup|group|share|accounts|use)$/i.test(sub ?? '') && args.length > 2) ? sys(name, sub) : NONE
      case 'schtasks': return args.some((word) => /^\/(create|delete|change|run|end)$/i.test(word)) ? sys(name) : NONE
      case 'mklink': return file(given[0])
      case 'robocopy': return dir(given[1])
      default: break
    }
    if (READS.has(name)) return NONE
    // PowerShell's commands: their paths are what they are given by name or by place.
    if (/^[a-z]+-[a-z]+$/.test(name) || ALIASES.has(name)) {
      if (POWERSHELL_READS.test(name)) return NONE
      const { given: said, by } = named(args), paths = [...NAMED].flatMap((one) => by.get(one) ?? []).concat(said)
      // The registry is the machine's own.
      if (paths.some((path) => /^(HK[A-Z_]+:|Registry::)/i.test(path))) return sys(name)
      if (/^(remove-item|ri|clear-content|clc|set-content|add-content|ac|out-file|new-item|ni|rename-item|rni|move-item|mi|set-itemproperty|clear-item|set-acl|export-csv|epcsv|export-clixml|tee-object|start-transcript)$/.test(name)) return paths.flatMap(file)
      if (/^(copy-item|cpi|compress-archive)$/.test(name)) return file(by.get('destination') ?? by.get('destinationpath') ?? (said.length > 1 ? said.at(-1) : undefined))
      if (name === 'expand-archive') return dir(by.get('destinationpath') ?? said[1] ?? '.')
      if (/^(invoke-webrequest|iwr|invoke-restmethod|irm)$/.test(name)) return file(by.get('outfile'))
      if (name === 'start-bitstransfer') return dir(by.get('destination') ?? '.')
    }
    return undefined
  }

  const carry = (list: Part[]): void => {
    for (const part of list) {
      if (part === '(') stack.push(cwd)
      else if (part === ')') cwd = stack.length ? stack.pop() : cwd
      else {
        const did = part.words.length ? effect(part.words) : NONE
        // Where its output goes is of where it runs, after a `cd` of its own.
        for (const out of part.outs) add({ path: out })
        // A command nothing is known of may write where it runs.
        if (did === undefined) add({ path: '.', folder: true })
        else if (Array.isArray(did)) did.forEach(add)
        else system ??= did.system
      }
    }
  }
  carry(parts(command, false))
  return { targets: [...targets.values()], ...(system ? { system } : {}) }
}
