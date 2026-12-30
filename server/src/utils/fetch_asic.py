#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
通过 SSH 登录平台 OS IP：
  1) 同步仓库（req.repoUrl / 环境变量 BR_DEBUG_REPO_URL，缺省用占位地址；存在则 fetch+reset，不存在则 clone）
  2) cd br_debug && sudo ./build.sh
  3) sudo ./gpu_debugger --get_asic
  4) 解析 ASIC_ID 并输出 JSON

输入：stdin JSON
  {host, port, username, password, gitlabToken, repoUrl, branch, repoDir, buildTimeoutSec}
输出：stdout 单个 JSON
  {ok, host, asicId, outputTail, steps:[{step,ok,at,detail}], error?, elapsedSec}
注意：输出里绝不包含密码 / token。
"""
import sys, json, time, re, shlex

try:
    import paramiko
except Exception as e:  # pragma: no cover
    print(json.dumps({'ok': False, 'error': 'paramiko 未安装: %s' % e}, ensure_ascii=False))
    sys.exit(0)


def run_script(cli, script, timeout, tag):
    """用 bash -s 执行脚本，返回 (rc, output_text)"""
    chan = cli.get_transport().open_session()
    chan.settimeout(20)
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
            time.sleep(0.15)
    try: chan.close()
    except Exception: pass
    return rc, (b''.join(chunks)).decode('utf-8', 'replace')


def main():
    try:
        req = json.load(sys.stdin)
    except Exception as e:
        print(json.dumps({'ok': False, 'error': '参数 JSON 解析失败: %s' % e}, ensure_ascii=False)); return

    host = str(req.get('host') or '').strip()
    port = int(req.get('port') or 22)
    user = str(req.get('username') or 'root')
    pwd = str(req.get('password') or '')
    token = str(req.get('gitlabToken') or '')
    repo_url = str(req.get('repoUrl') or 'https://git.example.com/software/br_debug.git')
    branch = str(req.get('branch') or 'HEAD')  # HEAD = 远端默认分支（br_debug 默认分支 develop_br200 才含 br288 0x0080）
    repo_dir_raw = str(req.get('repoDir') or '~/br_debug')
    repo_dir = ('$HOME/' + repo_dir_raw[2:]) if repo_dir_raw.startswith('~/') else repo_dir_raw
    build_timeout = int(req.get('buildTimeoutSec') or 900)

    out = {'ok': False, 'host': host, 'steps': [], 'elapsedSec': 0}
    t0 = time.time()

    def step(name, ok, detail=''):
        out['steps'].append({'step': name, 'ok': bool(ok), 'at': time.strftime('%H:%M:%S'), 'detail': str(detail)[:2000]})

    if not host:
        out['error'] = '缺少 OS IP'; print(json.dumps(out, ensure_ascii=False)); return
    if not pwd and not req.get('keyFile'):
        out['error'] = '缺少登录密码'; print(json.dumps(out, ensure_ascii=False)); return

    cli = paramiko.SSHClient()
    cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        cli.connect(host, port=port, username=user, password=pwd,
                    timeout=15, banner_timeout=10, auth_timeout=10,
                    look_for_keys=False, allow_agent=False)
        step('ssh', True, '登录 %s@%s 成功' % (user, host))
    except Exception as e:
        out['error'] = 'SSH 登录失败: %s: %s' % (type(e).__name__, str(e)[:200])
        out['elapsedSec'] = round(time.time() - t0, 1)
        print(json.dumps(out, ensure_ascii=False)); return

    try:
        # ---------- 0) 平台已有 br_debug 且已编译 gpu_debugger → 直接运行取 ASIC ID ----------
        pre_script = r'''REPO_DIR="__REPO_DIR__"
if [ -x "$REPO_DIR/gpu_debugger" ]; then
  cd "$REPO_DIR" || exit 1
  run_gd0() {
    if sudo -n true 2>/dev/null; then
      printf '%s\n' __PWD_Q__ | sudo -n ./gpu_debugger "$@" 2>&1
    else
      printf '%s\n' __PWD_Q__ | sudo -S -p '' ./gpu_debugger "$@" 2>&1
    fi
  }
  OUT=$(run_gd0 --get_asic)
  echo "===GPU_DEBUGGER_OUTPUT==="
  echo "$OUT"
else
  echo "===NO_EXISTING_BINARY==="
fi
'''
        pre_script = (pre_script.replace('__REPO_DIR__', repo_dir)
                                .replace('__PWD_Q__', shlex.quote(pwd)))
        rc, po = run_script(cli, pre_script, 120, 'pre')
        if rc == 0 and '===GPU_DEBUGGER_OUTPUT===' in po:
            idx0 = po.find('===GPU_DEBUGGER_OUTPUT===')
            gout0 = po[idx0 + len('===GPU_DEBUGGER_OUTPUT==='):].strip()
            m0 = re.search(r'ASIC_ID\s*[:=]\s*([0-9A-Za-z]+)', gout0)
            if m0:
                step('existing', True, '平台已有 br_debug 与已编译 gpu_debugger，直接运行取值（跳过同步/编译）')
                step('run', True, gout0[-800:])
                out['ok'] = True
                out['asicId'] = m0.group(1)
                out['outputTail'] = gout0[-1500:]
                out['elapsedSec'] = round(time.time() - t0, 1)
                print(json.dumps(out, ensure_ascii=False)); return
            step('existing', False, '已有 gpu_debugger 但未解析到 ASIC_ID，继续同步+编译: ' + gout0[-300:])

        # ---------- 1) 同步 br_debug（existing repo 用 askpass 带 token；fetch 失败不致命，用本地已有代码继续）----------
        auth_url = repo_url.replace('https://', 'https://oauth2@', 1) if repo_url.startswith('https://') else repo_url
        sync_script = r'''set -u
REPO_DIR="__REPO_DIR__"
TOKEN=__TOKEN__
BRANCH=__BRANCH__
REPO_URL=__REPO_URL__
AUTH_URL=__AUTH_URL__
cd "$HOME" 2>/dev/null || true
if [ -d "$REPO_DIR/.git" ]; then
  cd "$REPO_DIR" || exit 11
  echo "[sync] repo exists, fetching $BRANCH ..."
  if [ -n "$TOKEN" ]; then
    ASKF="$(mktemp)"; printf '#!/bin/sh\necho %s\n' "$TOKEN" > "$ASKF"; chmod 700 "$ASKF"
    GIT_ASKPASS="$ASKF" GIT_TERMINAL_PROMPT=0 git -c safe.directory="$REPO_DIR" fetch -q origin "$BRANCH" 2>&1
    RC=$?
    rm -f "$ASKF"
  else
    GIT_TERMINAL_PROMPT=0 git -c safe.directory="$REPO_DIR" fetch -q origin "$BRANCH" 2>&1
    RC=$?
  fi
  if [ $RC -eq 0 ]; then
    git -c safe.directory="$REPO_DIR" reset --hard -q FETCH_HEAD || echo "[sync] reset failed, keep current worktree"
    git -c safe.directory="$REPO_DIR" clean -fdq -e gpu_debugger -e tool 2>/dev/null || true
    echo "[sync] UPDATED $(git -c safe.directory="$REPO_DIR" log --oneline -1)"
  else
    echo "[sync] fetch failed rc=$RC (auth/network) — 继续使用本地已有代码"
  fi
elif [ -d "$REPO_DIR" ] && [ -f "$REPO_DIR/build.sh" ]; then
  echo "[sync] $REPO_DIR 存在但非 git 仓库，跳过同步，直接使用本地代码"
else
  echo "[sync] cloning $REPO_URL -> $REPO_DIR ..."
  CLONE_ARGS=""
  if [ -n "$BRANCH" ] && [ "$BRANCH" != "HEAD" ]; then CLONE_ARGS="--branch $BRANCH"; fi
  if [ -n "$TOKEN" ]; then
    ASKF="$(mktemp)"; printf '#!/bin/sh\necho %s\n' "$TOKEN" > "$ASKF"; chmod 700 "$ASKF"
    GIT_ASKPASS="$ASKF" GIT_TERMINAL_PROMPT=0 git clone -q $CLONE_ARGS "$AUTH_URL" "$REPO_DIR" 2>&1
    RC=$?; rm -f "$ASKF"
  else
    GIT_TERMINAL_PROMPT=0 git clone -q $CLONE_ARGS "$REPO_URL" "$REPO_DIR" 2>&1
    RC=$?
  fi
  [ $RC -ne 0 ] && { echo "[sync] clone failed rc=$RC"; exit 14; }
  echo "[sync] CLONED $(cd "$REPO_DIR" && git log --oneline -1)"
fi
cd "$REPO_DIR" || exit 15
test -f build.sh || { echo "[sync] build.sh not found"; exit 16; }
echo "[sync] OK"
'''
        sync_script = (sync_script.replace('__REPO_DIR__', repo_dir)
                                   .replace('__TOKEN__', shlex.quote(token))
                                   .replace('__BRANCH__', shlex.quote(branch))
                                   .replace('__REPO_URL__', shlex.quote(repo_url))
                                   .replace('__AUTH_URL__', shlex.quote(auth_url)))
        rc, so = run_script(cli, sync_script, 180, 'sync')
        if rc != 0:
            step('sync', False, so[-1500:])
            out['error'] = '同步 br_debug 失败 (rc=%s)' % rc
            out['elapsedSec'] = round(time.time() - t0, 1)
            print(json.dumps(out, ensure_ascii=False)); return
        step('sync', True, so.strip()[-600:])

        # ---------- 2) 编译 ----------
        build_script = r'''REPO_DIR="%s"
cd "$REPO_DIR" || exit 21
echo "[build] cd $REPO_DIR && sudo ./build.sh ..."
if sudo -n true 2>/dev/null; then
  printf '%%s\n' %s | sudo -n ./build.sh 2>&1
else
  printf '%%s\n' %s | sudo -S -p '' ./build.sh 2>&1
fi
RC=$?
echo "[build] exit=$RC"
exit $RC
''' % (repo_dir, shlex.quote(pwd), shlex.quote(pwd))
        rc, bo = run_script(cli, build_script, build_timeout, 'build')
        tail = bo[-1500:]
        if rc != 0:
            step('build', False, tail)
            out['error'] = '编译 br_debug 失败 (rc=%s)' % rc
            out['outputTail'] = tail
            out['elapsedSec'] = round(time.time() - t0, 1)
            print(json.dumps(out, ensure_ascii=False)); return
        step('build', True, tail[-600:])

        # ---------- 3) 运行 gpu_debugger 获取 ASIC ID ----------
        run_script_txt = r'''REPO_DIR="%s"
cd "$REPO_DIR" || exit 31
test -x ./gpu_debugger || { echo "[run] gpu_debugger binary not found"; exit 32; }
run_gd() {
  if sudo -n true 2>/dev/null; then
    printf '%%s\n' %s | sudo -n ./gpu_debugger "$@" 2>&1
  else
    printf '%%s\n' %s | sudo -S -p '' ./gpu_debugger "$@" 2>&1
  fi
}
OUT=$(run_gd --get_asic)
echo "===GPU_DEBUGGER_OUTPUT==="
echo "$OUT"
''' % (repo_dir, shlex.quote(pwd), shlex.quote(pwd))
        rc, ro = run_script(cli, run_script_txt, 120, 'run')
        if rc != 0:
            step('run', False, ro[-1500:])
            out['error'] = '运行 gpu_debugger 失败 (rc=%s)' % rc
            out['outputTail'] = ro[-1500:]
            out['elapsedSec'] = round(time.time() - t0, 1)
            print(json.dumps(out, ensure_ascii=False)); return
        idx = ro.find('===GPU_DEBUGGER_OUTPUT===')
        gout = ro[idx + len('===GPU_DEBUGGER_OUTPUT==='):].strip() if idx >= 0 else ro.strip()
        step('run', True, gout[-800:])
        m = re.search(r'ASIC_ID\s*[:=]\s*([0-9A-Za-z]+)', gout)
        asic = m.group(1) if m else ''
        if not asic:
            out['error'] = '未从 gpu_debugger 输出中解析到 ASIC_ID'
            out['outputTail'] = gout[-1500:]
            out['elapsedSec'] = round(time.time() - t0, 1)
            print(json.dumps(out, ensure_ascii=False)); return
        out['ok'] = True
        out['asicId'] = asic
        out['outputTail'] = gout[-1500:]
        out['elapsedSec'] = round(time.time() - t0, 1)
    except Exception as e:
        out['error'] = '执行异常: %s: %s' % (type(e).__name__, str(e)[:200])
        out['elapsedSec'] = round(time.time() - t0, 1)
    finally:
        try: cli.close()
        except Exception: pass

    print(json.dumps(out, ensure_ascii=False))


if __name__ == '__main__':
    main()
