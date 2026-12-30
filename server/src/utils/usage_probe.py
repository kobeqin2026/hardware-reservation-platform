#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
平台真实使用状态探针（只读）

通过 SSH 登录平台 OS IP，执行一组只读命令采集「谁在用、在跑什么」：
  - who -u                        : 交互登录会话（含 idle 时长）
  - ps -eo user,pid,pcpu,pmem,etimes,time,args --sort=-pcpu | head -40
  - cat /proc/loadavg             : 负载
  - nvidia-smi / brsmi（可选）     : GPU 利用率与显存（拿不到就跳过，不影响判定）

输入：stdin JSON
  {host, port, username, password, keyFile?, timeoutSec}
  keyFile 存在则先尝试密钥登录（监控专用 key），失败再回退密码；两者都不行才报错。
输出：stdout 单个 JSON
  {ok, host, elapsedSec, sections:{who,ps,load,gpu}, sessions:[...], procs:[...],
   loadavg:'...', gpu:{tool, util, mem}, ts, error?}

纪律：
  - 只读命令，不用 sudo，不写任何文件
  - 输出里绝不包含密码
"""
import sys, json, time, shlex, os

try:
    import paramiko
except Exception as e:  # pragma: no cover
    print(json.dumps({'ok': False, 'error': 'paramiko 未安装: %s' % e}, ensure_ascii=False))
    sys.exit(0)


PROBE_SCRIPT = r'''export LC_ALL=C
echo "===SELF==="
echo "$$ $PPID ${SSH_CONNECTION:-}"
echo "===WHO==="
who -u 2>&1 | head -40
echo "===PS==="
ps -eo user,pid,pcpu,pmem,etimes,time,tty,args --sort=-pcpu 2>&1 | head -41
echo "===PSTREE==="
ps -eo pid,ppid,args --no-headers 2>&1 | head -400
echo "===SSPEERS==="
ss -tn state established '( sport = :22 )' 2>/dev/null | awk 'NR>1{print $4}' | head -60
echo "===LAST==="
last -n 12 -F 2>/dev/null | head -14
echo "===LOAD==="
cat /proc/loadavg 2>&1
echo "===GPU==="
if command -v nvidia-smi >/dev/null 2>&1; then
  echo "TOOL=nvidia-smi"
  nvidia-smi --query-gpu=utilization.gpu,memory.used --format=csv,noheader 2>&1 | head -8
elif command -v brsmi >/dev/null 2>&1; then
  echo "TOOL=brsmi"
  brsmi -q -d UTILIZATION 2>&1 | head -20
else
  echo "TOOL=none"
fi
'''


def run_script(cli, script, timeout):
    """用 bash -s 执行脚本，返回 (rc, output_text)"""
    chan = cli.get_transport().open_session()
    chan.settimeout(15)
    chan.exec_command('bash -s')
    chan.sendall(script.encode('utf-8'))
    chan.shutdown_write()
    chunks = []
    deadline = time.time() + timeout
    rc = -1
    while True:
        got = False
        if chan.recv_ready():
            chunks.append(chan.recv(65536)); got = True
        if chan.recv_stderr_ready():
            chunks.append(chan.recv_stderr(65536)); got = True
        if chan.exit_status_ready() and not chan.recv_ready() and not chan.recv_stderr_ready():
            rc = chan.recv_exit_status(); break
        if time.time() > deadline:
            try: chan.close()
            except Exception: pass
            return -2, (b''.join(chunks)).decode('utf-8', 'replace') + '\n[TIMEOUT %ss]' % timeout
        if not got:
            time.sleep(0.1)
    try: chan.close()
    except Exception: pass
    return rc, (b''.join(chunks)).decode('utf-8', 'replace')


def split_sections(text):
    marks = ['===SELF===', '===WHO===', '===PS===', '===PSTREE===', '===SSPEERS===', '===LAST===', '===LOAD===', '===GPU===']
    out = {}
    for i, m in enumerate(marks):
        start = text.find(m)
        if start < 0:
            out[m.strip('=').lower()] = ''
            continue
        start += len(m)
        end = len(text)
        for m2 in marks[i + 1:]:
            j = text.find(m2, start)
            if j >= 0:
                end = j
                break
        out[m.strip('=').lower()] = text[start:end].strip('\n')
    return out


def parse_sessions(who_text):
    """解析 who -u: user tty <date> <time> <idle|.> <pid> (host)
    实测本机输出:  user     pts/0        Dec 28 16:34 01:27        1377 (10.0.0.10)
    """
    rows = []
    for line in (who_text or '').splitlines():
        parts = line.split()
        if len(parts) < 5:
            continue
        user, tty = parts[0], parts[1]
        login = ''
        rest = parts[2:]
        # Linux who -u 输出：<user> <tty> <Mon> <DD> <HH:MM> <idle|.> <pid> (<host>)
        if len(parts) >= 7 and parts[2][:1].isalpha() and parts[4].count(':') == 1:
            login = ' '.join(parts[2:5])
            rest = parts[5:]
        elif len(parts) >= 6 and parts[2][:1].isalpha():
            login = parts[2] + ' ' + parts[3]
            rest = parts[4:]
        idle_min = ''
        if rest and (rest[0] == '.' or ':' in rest[0]):
            idle_min = '' if rest[0] == '.' else rest[0]
            rest = rest[1:]
        if rest and rest[0].isdigit():
            rest = rest[1:]
        host = (rest[0].strip('()') if rest else '')
        rows.append({'user': user, 'tty': tty, 'login': login, 'idle_min': idle_min, 'from': host})
    return rows


def parse_procs(ps_text):
    # 列：USER PID %CPU %MEM ELAPSED TIME TT COMMAND
    lines = (ps_text or '').splitlines()
    rows = []
    for line in lines[1:]:
        parts = line.split(None, 7)
        if len(parts) < 8:
            continue
        user, pid, pcpu, pmem, etimes, cputime, tty, args = parts
        rows.append({'user': user, 'pid': pid, 'pcpu': pcpu, 'pmem': pmem,
                     'etimes': etimes, 'cputime': cputime, 'tty': tty,
                     'args': args[:240]})
    return rows


def parse_pstree(text):
    """ps -eo pid,ppid,args --no-headers -> {pid: {ppid, args}}"""
    tree = {}
    for line in (text or '').splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) < 3 or not parts[0].isdigit():
            continue
        try:
            pid = int(parts[0]); ppid = int(parts[1])
        except Exception:
            continue
        tree[pid] = {'ppid': ppid, 'args': parts[2][:200]}
    return tree


def parse_peers(text):
    """ss -tn state established 的 peer 列 -> IP 列表（去重）"""
    ips = []
    for line in (text or '').splitlines():
        line = line.strip()
        if not line:
            continue
        ip = line.rsplit(':', 1)[0].strip('[]')
        if ip.startswith('::ffff:'):
            ip = ip[7:]
        if ip and ip not in ips:
            ips.append(ip)
    return ips


def parse_last(text):
    """last -n 12 -F -> [{user, tty, from, login, status}]"""
    rows = []
    for line in (text or '').splitlines():
        ln = line.strip()
        if not ln or ln.startswith('reboot') or ln.startswith('wtmp'):
            continue
        p = ln.split(None, 8)
        if len(p) < 6:
            continue
        user, tty, host = p[0], p[1], p[2]
        # last -F: user tty host <Dow Mon DD HH:MM:SS YYYY> <status...>
        login = ' '.join(p[3:8]) if len(p) >= 8 and p[7][:4].isdigit() else ' '.join(p[3:6])
        status = p[8] if len(p) > 8 else ''
        rows.append({'user': user, 'tty': tty, 'from': host, 'login': login, 'status': status[:60]})
    return rows


def parse_gpu(gpu_text):
    lines = [l.strip() for l in (gpu_text or '').splitlines() if l.strip()]
    tool = 'none'
    vals = []
    for l in lines:
        if l.startswith('TOOL='):
            tool = l.split('=', 1)[1].strip()
        else:
            vals.append(l)
    util = ''
    mem = ''
    if vals and ',' in vals[0]:
        first = vals[0].split(',')
        if len(first) >= 2:
            util = first[0].strip().replace('%', '')
            mem = first[1].strip()
    return {'tool': tool, 'util': util, 'mem': mem, 'raw': vals[:8]}


def main():
    try:
        req = json.load(sys.stdin)
    except Exception as e:
        print(json.dumps({'ok': False, 'error': '参数 JSON 解析失败: %s' % e}, ensure_ascii=False)); return

    host = str(req.get('host') or '').strip()
    port = int(req.get('port') or 22)
    user = str(req.get('username') or 'root').strip() or 'root'
    pwd = str(req.get('password') or '')
    timeout = int(req.get('timeoutSec') or 12)
    key_file = str(req.get('keyFile') or '')
    key_file = os.path.expanduser(key_file) if key_file else ''

    out = {'ok': False, 'host': host, 'user': user, 'elapsedSec': 0, 'auth': '',
           'ts': time.strftime('%Y-%m-%d %H:%M:%S'), 'sessions': [], 'procs': [],
           'loadavg': '', 'gpu': {'tool': 'none'}, 'sections': {},
           'ssh_peers': [], 'ssh_foreign_children': 0, 'last_logins': [], 'our_peer': ''}
    t0 = time.time()

    if not host:
        out['error'] = '缺少 OS IP'
        print(json.dumps(out, ensure_ascii=False)); return
    if not pwd and not (key_file and os.path.exists(key_file)):
        out['error'] = '缺少登录凭据（无监控密钥也无密码）'
        print(json.dumps(out, ensure_ascii=False)); return

    cli = paramiko.SSHClient()
    cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    errors = []
    # 1) 优先监控专用密钥（与平台密码解耦）
    if key_file and os.path.exists(key_file):
        try:
            k = None
            for cls in (paramiko.Ed25519Key, paramiko.RSAKey, paramiko.ECDSAKey):
                try:
                    k = cls.from_private_key_file(key_file)
                    break
                except Exception:
                    continue
            if k is not None:
                cli.connect(host, port=port, username=user, pkey=k,
                            timeout=10, banner_timeout=8, auth_timeout=8,
                            look_for_keys=False, allow_agent=False)
                out['auth'] = 'key'
            else:
                errors.append('监控密钥格式无法识别')
        except Exception as e:
            errors.append('key: %s: %s' % (type(e).__name__, str(e)[:120]))
            try: cli.close()
            except Exception: pass
            cli = paramiko.SSHClient()
            cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    # 2) 密钥不可用/失败 → 回退登记的默认密码
    #    但若是网络层失败（超时/连不上 22），密码也一样不通，直接报错省掉一倍等待
    net_fail = any(('Timeout' in e or 'timed out' in e or 'NoValidConnections' in e or 'Unable to connect' in e) for e in errors)
    if not out['auth'] and pwd and not net_fail:
        try:
            cli.connect(host, port=port, username=user, password=pwd,
                        timeout=10, banner_timeout=8, auth_timeout=8,
                        look_for_keys=False, allow_agent=False)
            out['auth'] = 'password'
        except Exception as e:
            errors.append('password: %s: %s' % (type(e).__name__, str(e)[:120]))
    if not out['auth']:
        joined = ' | '.join(errors)
        out['auth_failed'] = True
        if 'AuthenticationException' in joined:
            out['error'] = 'SSH 凭据失效（密钥与密码都登录失败）: ' + joined
        elif 'Timeout' in joined or 'timed out' in joined:
            out['error'] = 'SSH 连接超时（不可达/关机）: ' + joined
        else:
            out['error'] = 'SSH 登录失败: ' + joined
        out['elapsedSec'] = round(time.time() - t0, 1)
        print(json.dumps(out, ensure_ascii=False)); return

    try:
        rc, text = run_script(cli, PROBE_SCRIPT, timeout)
        out['rc'] = rc
        sec = split_sections(text)
        out['sections'] = sec
        out['sessions'] = parse_sessions(sec.get('who', ''))
        out['procs'] = parse_procs(sec.get('ps', ''))
        out['loadavg'] = ' '.join(sec.get('load', '').split())
        out['gpu'] = parse_gpu(sec.get('gpu', ''))
        # ---- 连接来源 / 进程所属 sshd 链（用于非交互 SSH 跑业务进程的归属）----
        tree = parse_pstree(sec.get('pstree', ''))
        self_pid = 0
        self_parts = (sec.get('self', '').split() or ['0'])
        try:
            self_pid = int(self_parts[0])
        except Exception:
            self_pid = 0
        ssh_conn = self_parts[2] if len(self_parts) > 2 else ''
        our_chain = set()
        cur = self_pid
        for _ in range(30):
            if not cur or cur <= 1 or cur in our_chain:
                break
            our_chain.add(cur)
            cur = tree.get(cur, {}).get('ppid', 0)

        def _is_sshd_child(pid):
            a = tree.get(pid, {}).get('args', '')
            return a.startswith('sshd:') and '[priv]' not in a and 'listener' not in a

        foreign_children = [pid for pid in tree if _is_sshd_child(pid) and pid not in our_chain]
        peers = parse_peers(sec.get('sspeers', ''))
        our_peer = (ssh_conn.split() or [''])[0] or (os.environ.get('SSH_CONNECTION', '').split() or [''])[0]
        out['our_peer'] = our_peer
        out['ssh_peers'] = [ip for ip in peers if ip != our_peer and not ip.startswith('127.')]
        out['ssh_foreign_children'] = len(foreign_children)
        out['last_logins'] = parse_last(sec.get('last', ''))
        for pr in out['procs']:
            try:
                pid = int(pr.get('pid') or 0)
            except Exception:
                pid = 0
            sshd_child = 0
            cur = pid
            for _ in range(25):
                if not cur or cur <= 1:
                    break
                cur = tree.get(cur, {}).get('ppid', 0)
                if _is_sshd_child(cur):
                    sshd_child = cur
                    break
            pr['sshd_child'] = sshd_child
            pr['foreign_ssh'] = bool(sshd_child and sshd_child not in our_chain)
        out['ok'] = rc == 0
        if rc != 0 and not out.get('error'):
            out['error'] = '命令执行 rc=%s' % rc
    except Exception as e:
        out['error'] = '采集异常: %s: %s' % (type(e).__name__, str(e)[:200])
    finally:
        try: cli.close()
        except Exception: pass

    out['elapsedSec'] = round(time.time() - t0, 1)
    print(json.dumps(out, ensure_ascii=False))


if __name__ == '__main__':
    main()
