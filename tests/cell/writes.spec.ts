import { describe, expect, test } from 'vitest'
import { parent, plain, within, written } from '../../src/cell/writes.ts'

// What a shell command writes, told from its text by rules: the paths it changes, and whether it changes the machine.
describe('what a shell command writes, as far as its text says', () => {
  const shell = { cwd: '/home/ann/lab', home: '/home/ann' }
  test('background inventory allows runtime version queries while checking adjacent commands and redirects', () => {
    const check = { ...shell, inspection: true }
    expect(written('python3 --version; node --version; /usr/bin/python3 -V; R --version', check)).toEqual({ targets: [] })
    expect(written('node --version > log', check).targets).toEqual([{ path: '/home/ann/lab/log' }])
    expect(written('node --version; touch marker', check).targets).toEqual([{ path: '/home/ann/lab/marker' }])
    expect(written('python3 script.py --version', check).targets).not.toEqual([])
    expect(written('./node --version', check).targets).not.toEqual([])
    expect(written('kill 123', check).system).toBe('kill')
    expect(written('python3 --version', shell).targets).not.toEqual([])
  })
  test('only an isolated Linux loader cache query is read-only, with redirects and adjacent commands still checked', () => {
    const linux = { ...shell, linux: true }
    for (const cmd of ['ldconfig -p', '/sbin/ldconfig --print-cache', '/usr/sbin/ldconfig -p | grep png']) {
      expect(written(cmd, linux)).toEqual({ targets: [] })
    }
    expect(written('ldconfig -p > /etc/cache-report', linux).targets).toEqual([{ path: '/etc/cache-report' }])
    for (const cmd of ['ldconfig', 'ldconfig -p -v', 'ldconfig -n /lib', 'ldconfig -p; ldconfig', './ldconfig -p']) {
      expect(written(cmd, linux).system).toBe('ldconfig')
    }
    expect(written('sudo ldconfig -p', linux).system).toBe('sudo')
    expect(written('ldconfig -p', shell).system).toBe('ldconfig')
    expect(written('ldconfig -p', { ...shell, windows: true }).system).toBe('ldconfig')
  })
  /** The paths a command writes outside of the folder it runs in, a folder marked with a slash after it; `!` and the words of what changes the machine. */
  const outside = (command: string, at = shell): string[] => {
    const { targets, system } = written(command, at)
    return [...targets.filter((target) => !within(target.path, plain(at.cwd, 'windows' in at), 'windows' in at)).map((target) => `${target.path}${target.folder ? '/' : ''}`), ...(system ? [`!${system}`] : [])]
  }

  test.each([
    // What only reads, wherever it reads.
    ['ls -la /etc && cat /var/log/syslog | grep error | head -5', []],
    ['find / -name "*.conf" 2>/dev/null | wc -l', []],
    ['cd /data && ls && du -sh . && git status && git log --oneline | head', []],
    ['nvidia-smi; df -h; ps aux | sort -k3 | tail', []],
    ['python analyze.py --input /data/raw.csv --out results/', []],
    ['echo done >&2; echo x > out.txt 2>&1; cat a >> notes/b.md', []],
    ['diff <(sort a) <(sort /data/b)', []],
    // Where its output goes.
    ['echo hi > /data/out.txt', ['/data/out.txt']],
    ['echo hi >> ~/.bashrc', ['/home/ann/.bashrc']],
    ['ls 2>/tmp/err.log >/dev/null', ['/tmp/err.log']],
    ['ls &> /var/tmp/all.log', ['/var/tmp/all.log']],
    ['cat a | tee -a /data/log.txt | wc', ['/data/log.txt']],
    ['cat > "$HOME/notes.md" <<EOF\nrm -rf /\nEOF\necho ok', ['/home/ann/notes.md']],
    ['python - <<\'PY\'\nopen("/etc/passwd", "w")\nPY', []],
    // Commands that change the paths they are given.
    ['rm -rf /data/old', ['/data/old']],
    ['rm -rf ./build ../other/x', ['/home/ann/other/x']],
    ['mkdir -p /srv/new/dir', ['/srv/new/dir/']],
    ['touch /tmp/a /tmp/b', ['/tmp/a', '/tmp/b']],
    ['mv results.csv /data/results.csv', ['/data/results.csv']],
    ['mv /data/a.csv .', ['/data/a.csv']],
    ['cp /data/in.csv in.csv', []],
    ['cp -r out /mnt/share/', ['/mnt/share/']],
    ['cp -t /opt/x a b', ['/opt/x/']],
    ['chmod +x /usr/local/bin/tool', ['/usr/local/bin/tool']],
    ['ln -s /data/big data && ln -s "$PWD/a" /opt/a', ['/opt/a']],
    ['sed -i "s/a/b/" /etc/hosts', ['/etc/hosts']],
    ['sed -n "1,5p" /etc/hosts', []],
    ['sed -i \'\' -e "s/a/b/" ~/x.txt', ['/home/ann/x.txt']],
    ['dd if=/dev/zero of=/data/blob bs=1M count=1', ['/data/blob']],
    ['truncate -s 0 /var/log/x.log', ['/var/log/x.log']],
    ['rsync -av out/ /backup/out/', ['/backup/out/']],
    ['rsync -av out/ ann@host:/backup/', []],
    ['scp host:/data/x.csv .', []],
    ['tar -xzf a.tgz -C /opt/tool', ['/opt/tool/']],
    ['tar xzf /data/a.tgz', []],
    ['tar czf /backup/lab.tgz .', ['/backup/lab.tgz']],
    ['tar tzf /data/a.tgz', []],
    ['unzip /data/a.zip -d /opt/b', ['/opt/b/']],
    ['unzip -l /data/a.zip', []],
    ['curl -sSL https://x.test/a -o /tmp/a.bin', ['/tmp/a.bin']],
    ['curl -s https://x.test/a | jq .', []],
    ['cd /tmp && curl -LO https://x.test/a.tgz', ['/tmp/']],
    ['wget -q -O /opt/a.bin https://x.test/a', ['/opt/a.bin']],
    ['wget -qO- https://x.test/a | sh -c "cat > /opt/b"', ['/opt/b']],
    ['wget -P /srv/dl https://x.test/a', ['/srv/dl/']],
    ['git -C /data/repo pull', ['/data/repo/']],
    ['git clone https://x.test/r.git /opt/r', ['/opt/r/']],
    ['git clone https://x.test/r.git && git config --global user.name ann', ['/home/ann/.gitconfig']],
    ['find /data -name "*.tmp" -delete', ['/data/']],
    ['find /data -name "*.tmp" -exec rm {} \\;', ['/data/']],
    ['find /data -name "*.py" -exec grep -l foo {} +', []],
    ['find /data -name "*.tmp" | xargs rm -f', []],
    ['cd /data && find . -name "*.tmp" | xargs rm -f', ['/data/']],
    ['gzip /data/big.csv; gunzip -c /data/big.csv.gz | head', ['/data/big.csv']],
    // Where it runs: a command nothing is known of may write there.
    ['cd /data/exp && python run.py', ['/data/exp/']],
    ['cd /data/exp && ls && cat run.py | head', []],
    ['cd /data/exp; echo x > out.txt', ['/data/exp/out.txt']],
    ['(cd /data/exp && ls); echo x > out.txt', []],
    ['pushd /data && make; popd; make', ['/data/']],
    ['cd ~ && ./install.sh', ['/home/ann/']],
    ['cd "$UNKNOWN" && rm -rf x', []],
    ['OUT=/data/out; mkdir -p $OUT && echo x > "$OUT/a.txt"', ['/data/out/', '/data/out/a.txt']],
    // A name the text does not tell whole is written in the folder that it does tell.
    ['cp /etc/motd /etc/motd.bak.$(date +%Y%m%d) && echo x > /etc/motd', ['/etc/', '/etc/motd']],
    ['echo x > /data/run-$RUN/out.txt; touch "/srv/logs/${NAME}.log"; echo y > part-$N.txt; echo z > `mktemp`', ['/data/', '/srv/logs/']],
    ['bash -c "cd /opt && touch x"; touch y', ['/opt/x']],
    ['nohup python train.py > /data/train.log 2>&1 &', ['/data/train.log']],
    ['timeout 10 rm -rf /data/x; env A=1 nice -n 5 touch /data/y', ['/data/x', '/data/y']],
    // What changes the machine, whatever its paths.
    ['sudo apt-get install -y jq', ['!sudo']],
    ['apt list --installed | grep jq', []],
    ['apt-get install jq', ['!apt-get install']],
    ['brew install jq && brew list', ['!brew install']],
    ['pip install numpy', ['!pip install']],
    ['pip list && pip show numpy', []],
    ['python3 -m pip install -r requirements.txt', ['!pip install']],
    ['python3.11 -m venv .venv && .venv/bin/pip install numpy', []],
    ['source .venv/bin/activate && pip install numpy', []],
    ['source /opt/envs/a/bin/activate && pip install numpy', ['/opt/envs/a/']],
    ['pip install --target ./vendor numpy; pip install --user numpy', ['/home/ann/.local/']],
    ['conda install -y numpy', ['!conda install']],
    ['conda create -p ./env python=3.12 && conda env list', []],
    ['npm install && npm run build', []],
    ['npm i -g typescript', ['!npm i -g']],
    ['systemctl status nginx; systemctl list-units', []],
    ['systemctl restart nginx', ['!systemctl restart']],
    ['launchctl list | grep x; launchctl unload ~/Library/LaunchAgents/x.plist', ['!launchctl unload']],
    ['shutdown -h now', ['!shutdown']],
    ['mkfs.ext4 /dev/sdb1', ['!mkfs.ext4']],
    ['dd if=a.img of=/dev/sdb', ['!write to /dev/sdb']],
    ['crontab -l; echo x | crontab -', ['!crontab']],
    ['defaults read com.apple.dock; defaults write com.apple.dock x -bool true', ['!defaults write']],
    ['echo x | sudo tee /etc/hosts', ['!sudo']],
  ])('%s', (command, expected) => {
    expect(outside(command)).toEqual(expected)
  })

  test('on a Windows machine paths are told apart whatever their slashes, their drive\'s spelling and their case, in Git Bash, PowerShell and cmd alike', () => {
    const at = { cwd: 'C:\\Users\\Ann\\lab', home: 'C:\\Users\\Ann', windows: true }
    expect(plain('C:\\Users\\Ann\\lab\\..\\x')).toBe('/c/Users/Ann/x')
    expect(within('/c/users/ann/LAB/a', '/c/Users/Ann/lab', true)).toBe(true)
    expect(within('/c/Users/Ann/lab2', '/c/Users/Ann/lab', true)).toBe(false)
    expect(parent('/c/Users')).toBe('/c')
    expect(outside('echo x > out.txt; touch /c/users/ann/lab/a.txt; rm -rf ~/lab/b', at)).toEqual([])
    expect(outside('echo x > /d/data/out.txt', at)).toEqual(['/d/data/out.txt'])
    expect(outside('powershell -NoProfile -Command "Remove-Item -Recurse -Force D:\\data\\old; Get-ChildItem C:\\"', at)).toEqual(['/d/data/old'])
    expect(outside('powershell -c "Copy-Item a.txt -Destination D:\\out\\a.txt; Set-Content -Path C:\\Users\\Ann\\lab\\b.txt -Value hi"', at)).toEqual(['/d/out/a.txt'])
    expect(outside('powershell -c "Get-Content a.txt | Out-File D:\\out\\b.txt"', at)).toEqual(['/d/out/b.txt'])
    expect(outside('cmd /c "del /q D:\\data\\a.txt & copy a.txt D:\\data\\b.txt"', at)).toEqual(['/d/data/a.txt', '/d/data/b.txt'])
    expect(outside('powershell -c "Set-ItemProperty -Path HKLM:\\Software\\X -Name a -Value 1"', at)).toEqual(['!set-itemproperty'])
    expect(outside('winget install jq; winget list', at)).toEqual(['!winget install'])
    expect(outside('reg query HKLM\\Software; reg add HKLM\\Software\\X /v a /d 1', at)).toEqual(['!reg add'])
  })
})
