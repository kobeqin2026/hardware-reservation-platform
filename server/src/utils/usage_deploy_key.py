#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
给平台下发「监控专用 SSH 公钥」（用平台登记的默认密码登录一次）。

输入：stdin JSON
  {host, port, username, password, publicKey, keyFile, fromIp, timeoutSec}
  publicKey: "ssh-ed25519 AAAA... hw-usage-monitor"
  keyFile  : 服务器侧私钥路径，仅用于下发后立刻做一次「仅密钥」登录验证
输出：stdout 单个 JSON
  {ok, host, added, backup, verify:{ok,error,whoami}, error?}

行为：
  1) 密码登录（不写任何隐私信息到 stdout）
  2) ~/.ssh/authorized_keys 备份为 authorized_keys.hwusage.bak
  3) 幂等追加一行带限制的 key： from="<fromIp>",no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding <publicKey>
  4) 用私钥再连一次验证（确认 key 真的可用）
"""
import sys, json, time, os

try:
    import paramiko
except Exception as e:  # pragma: no cover
    print(json.dumps({'ok': False, 'error': 'paramiko 未安装: %s' % e}, ensure_ascii=False))
    sys.exit(0)


def run(cli, cmd, timeout=15):
    chan = cli.get_transport().open_session()
    chan.settimeout(timeout)
    chan.exec_command(cmd)
    out = b''
    deadline = time.time() + timeout
    while True:
        if chan.recv_ready():
            out += chan.recv(65536)
        if chan.exit_status_ready() and not chan.recv_ready():
            break
        if time.time() > deadline:
            try: chan.close()
            except Exception: pass
            return -2, out.decode('utf-8', 'replace')
        time.sleep(0.05)
    rc = chan.recv_exit_status()
    try: chan.close()
    except Exception: pass
    return rc, out.decode('utf-8', 'replace')


def main():
    try:
        req = json.load(sys.stdin)
    except Exception as e:
        print(json.dumps({'ok': False, 'error': '参数 JSON 解析失败: %s' % e}, ensure_ascii=False)); return

    host = str(req.get('host') or '').strip()
    port = int(req.get('port') or 22)
    user = str(req.get('username') or 'root').strip() or 'root'
    pwd = str(req.get('password') or '')
    pubkey = str(req.get('publicKey') or '').strip()
    key_file = str(req.get('keyFile') or '')
    key_file = os.path.expanduser(key_file) if key_file else ''
    from_ip = str(req.get('fromIp') or '').strip()

    out = {'ok': False, 'host': host, 'added': False, 'backup': False, 'verify': {'ok': False}}
    if not host:
        out['error'] = '缺少 OS IP'; print(json.dumps(out, ensure_ascii=False)); return
    if not pubkey:
        out['error'] = '缺少公钥'; print(json.dumps(out, ensure_ascii=False)); return
    if not pwd:
        out['error'] = '缺少登录密码（下发需要先用密码登录一次）'; print(json.dumps(out, ensure_ascii=False)); return

    line_opts = 'no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding'
    if from_ip:
        line_opts = 'from="%s",%s' % (from_ip, line_opts)
    key_line = '%s %s' % (line_opts, pubkey)
    key_blob = ' '.join(pubkey.split()[:2])   # "ssh-ed25519 AAAA..." 用于幂等判断

    cli = paramiko.SSHClient()
    cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        cli.connect(host, port=port, username=user, password=pwd,
                    timeout=10, banner_timeout=8, auth_timeout=8,
                    look_for_keys=False, allow_agent=False)
    except Exception as e:
        out['error'] = '密码登录失败: %s: %s' % (type(e).__name__, str(e)[:200])
        print(json.dumps(out, ensure_ascii=False)); return

    try:
        rc, cur = run(cli, "cat ~/.ssh/authorized_keys 2>/dev/null | head -200")
        already = key_blob and key_blob in cur
        if already:
            out['added'] = False
        else:
            script = (
                "set -e; mkdir -p ~/.ssh; chmod 700 ~/.ssh; "
                "touch ~/.ssh/authorized_keys; chmod 600 ~/.ssh/authorized_keys; "
                "[ -f ~/.ssh/authorized_keys ] && cp -a ~/.ssh/authorized_keys ~/.ssh/authorized_keys.hwusage.bak; "
                "printf '%s\\n' " + "'" + key_line.replace("'", "'\\''") + "'" + " >> ~/.ssh/authorized_keys; "
                "grep -c hw-usage-monitor ~/.ssh/authorized_keys"
            )
            rc, o = run(cli, script, timeout=20)
            if rc != 0:
                out['error'] = '写入 authorized_keys 失败 rc=%s: %s' % (rc, o[-300:])
                print(json.dumps(out, ensure_ascii=False)); return
            out['added'] = True
            out['backup'] = True
    finally:
        try: cli.close()
        except Exception: pass

    # 用私钥验证一次（确认之后不依赖密码了）
    if key_file and os.path.exists(key_file):
        v = paramiko.SSHClient()
        v.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        try:
            k = None
            for cls in (paramiko.Ed25519Key, paramiko.RSAKey, paramiko.ECDSAKey):
                try:
                    k = cls.from_private_key_file(key_file); break
                except Exception:
                    continue
            if k is None:
                out['verify'] = {'ok': False, 'error': '私钥格式无法识别'}
            else:
                v.connect(host, port=port, username=user, pkey=k,
                          timeout=10, banner_timeout=8, auth_timeout=8,
                          look_for_keys=False, allow_agent=False)
                rc, who = run(v, 'whoami', timeout=10)
                out['verify'] = {'ok': True, 'whoami': who.strip()}
        except Exception as e:
            out['verify'] = {'ok': False, 'error': '%s: %s' % (type(e).__name__, str(e)[:160])}
        finally:
            try: v.close()
            except Exception: pass
    else:
        out['verify'] = {'ok': False, 'error': '服务器未找到监控私钥文件，跳过验证'}

    out['ok'] = bool(out['verify'].get('ok'))
    if not out['ok'] and not out.get('error'):
        out['error'] = '公钥写入后仅密钥登录验证失败: %s' % out['verify'].get('error', '')
    print(json.dumps(out, ensure_ascii=False))


if __name__ == '__main__':
    main()
