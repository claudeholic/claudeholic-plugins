#!/usr/bin/env python3
"""whatsapp-ctl - setup, pairing and status of the WhatsApp plugin (Python >= 3.8, standard library).

  whatsapp-ctl status                      state of everything; never starts anything
  whatsapp-ctl setup [--plugin-data DIR] [--external-store DIR | --managed] [--port N] [--no-build]
                                           create the engine venv, build the bridge, write config.env
  whatsapp-ctl pair [--phone NUMBER] [--png] [--no-wait] [--timeout S]
                                           start the plugin-managed bridge unpaired and show the QR code
  whatsapp-ctl start                       start the plugin-managed bridge (if paired and not running)
  whatsapp-ctl stop                        stop the plugin-managed bridge and wait for its exit (only on the
                                           user's request)
  whatsapp-ctl upgrade-bridge [--plugin-data DIR]
                                           build the bridge of this plugin version (if needed) and switch the
                                           running bridge to it: a few seconds without sending, no re-pairing,
                                           back to the old binary if the new one does not start. Done
                                           automatically when the bridge is idle (BRIDGE_AUTO_UPGRADE=no in
                                           config.env turns that off)
  whatsapp-ctl reload [--force]            restart the shared mux daemon after setup changes (waits until no
                                           call is in progress; --force: at once)
  whatsapp-ctl migrate-store STORE [--plugin-data DIR] [--dry-run | --yes]
                                           move a bridge store this plugin did not create (e.g. a bridge run
                                           by hand) into the plugin's data directory and let the plugin manage
                                           the bridge - without re-pairing (details: `migrate-store -h`)
  whatsapp-ctl find-contact NAME           recipient lookup in the phone's address book (same as the MCP tool
                                           search_address_book)
  whatsapp-ctl signature                   signature the AI uses in messages (userConfig ai_signature)
  whatsapp-ctl logs [N]                    last N lines of the plugin logs
  whatsapp-ctl ensure-bridge [--quiet]     used internally at session/engine start

The plugin never starts, stops or writes to an EXTERNAL bridge (MODE=external) - one that was running
before the plugin was set up. It only reads its databases (read-only) and calls its REST API.
"""
import argparse
import hashlib
import json
import os
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import time
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import waplugin_common as c  # noqa: E402

PLUGIN_DATA_HINT = 'plugin-data.path'

MIGRATE_HELP = """
Steps: checks (nothing changes) -> engine venv and plugin bridge binary (built if needed) -> copy of all
files except the two live databases while the old bridge keeps running -> SIGTERM to the old bridge and
wait for its exit (max 30 s; otherwise stop here, old bridge untouched) -> second sync of changed files ->
messages.db and whatsapp.db copied with the SQLite online backup API (like sqlite3 .backup), PRAGMA
integrity_check and row counts compared -> config.env: MODE=managed (old config kept as
config.env.before-migration-<time>) -> the plugin bridge starts on the copy = POINT OF NO RETURN -> wait up
to 60 s for "WhatsApp connected" -> mux daemon restart (engine reads the new store).
Any failure before the point of no return rolls back automatically: config restored, copy renamed to
store.failed-<time>, the old bridge restarted the way it ran (binary, arguments, directory, log).
The old store is only read, never changed. After success it is an outdated copy - never run the old bridge
on it again.
"""


def out(*parts):
    print(*parts, flush=True)


# ---- helpers --------------------------------------------------------------------------------------

def sha_of(paths):
    h = hashlib.sha256()
    for p in paths:
        with open(p, 'rb') as f:
            h.update(os.path.basename(p).encode() + b'\0' + f.read())
    return h.hexdigest()[:16]


def venv_python(venv):
    return os.path.join(venv, 'bin', 'python')


def resolve_plugin_data(arg):
    hint = os.path.join(c.state_dir(), PLUGIN_DATA_HINT)
    for cand in (arg, os.environ.get('CLAUDE_PLUGIN_DATA'), os.environ.get('PLUGIN_DATA')):
        if cand and '${' not in cand:
            return os.path.abspath(cand)
    try:
        with open(hint, encoding='utf-8') as f:
            v = f.read().strip()
            if v:
                return v
    except OSError:
        pass
    return None


def remember_plugin_data(path):
    c.ensure_dirs()
    with open(os.path.join(c.state_dir(), PLUGIN_DATA_HINT), 'w', encoding='utf-8') as f:
        f.write(path + '\n')


def proc_list():
    """[(pid, argv, cwd)] of this user's processes - Linux /proc only; [] elsewhere."""
    res = []
    if not os.path.isdir('/proc'):
        return res
    me = os.getuid()
    for pid in os.listdir('/proc'):
        if not pid.isdigit():
            continue
        try:
            if os.stat('/proc/' + pid).st_uid != me:
                continue
            with open('/proc/%s/cmdline' % pid, 'rb') as f:
                argv = [a.decode(errors='replace') for a in f.read().split(b'\0') if a]
            try:
                cwd = os.readlink('/proc/%s/cwd' % pid)
            except OSError:
                cwd = ''
        except OSError:
            continue
        if argv:
            res.append((int(pid), argv, cwd))
    return res


def find_running_bridges():
    """Running whatsapp-bridge processes of this user (Linux): [(pid, store_dir, argv0)].

    WAPLUGIN_BRIDGE_NAME (tests only) changes the process-name prefix, so a test with a fake bridge does not
    see the user's real bridge."""
    prefix = os.environ.get('WAPLUGIN_BRIDGE_NAME') or 'whatsapp-bridge'
    hits = []
    for pid, argv, cwd in proc_list():
        if os.path.basename(argv[0]).startswith(prefix) and cwd:
            hits.append((pid, os.path.join(cwd, 'store'), argv[0]))
    return hits


def old_mcp_servers():
    """PIDs of standalone whatsapp-mcp-server processes (the server used before the plugin)."""
    def in_server_dir(path):
        return '/whatsapp-mcp-server/' in path or path.endswith('/whatsapp-mcp-server')
    me = os.getpid()
    return [pid for pid, argv, cwd in proc_list()
            if pid != me and (in_server_dir(cwd) or any(in_server_dir(x) for x in argv))]


def plugin_processes():
    """Processes of the plugin by role (Linux): matched on argv[0]/argv[1], never on a substring (N8)."""
    roles = {'stub': 'bin/mux_stub.py', 'daemon': 'bin/mux_daemon.py', 'engine': 'lib/engine_main.py',
             'not-ready-engine': 'lib/engine_launcher.py'}
    found = {k: [] for k in roles}
    sd = c.state_dir()
    engines = []
    for pid, argv, _cwd in proc_list():
        for role, pat in roles.items():
            if argv[0].endswith(pat) or (len(argv) > 1 and argv[1].endswith(pat)):
                if role in ('stub', 'daemon') and sd not in argv:
                    continue  # another state dir (e.g. tests) - not ours
                if role in ('engine', 'not-ready-engine'):
                    engines.append((role, pid))  # no state dir in argv: matched by parent below
                    continue
                found[role].append(pid)
    for role, pid in engines:
        if _ppid(pid) in found['daemon']:
            found[role].append(pid)
    return found


def _ppid(pid):
    try:
        with open('/proc/%d/stat' % pid) as f:
            return int(f.read().rsplit(')', 1)[1].split()[1])
    except (OSError, ValueError, IndexError):
        return None


def plugin_bridge_pids(cfg):
    """PIDs of the plugin-managed bridge: started from BRIDGE_BIN, or a whatsapp-bridge* process whose working
    directory is BRIDGE_CWD (also finds a bridge started from an older binary before setup rebuilt it)."""
    binp = cfg.get('BRIDGE_BIN', '')
    bcwd = cfg.get('BRIDGE_CWD', '')
    prefix = os.environ.get('WAPLUGIN_BRIDGE_NAME') or 'whatsapp-bridge'
    pids = []
    for pid, argv, cwd in proc_list():
        if (binp and (argv[0] == binp or (len(argv) > 1 and argv[1] == binp))) or \
                (bcwd and cwd == bcwd and os.path.basename(argv[0]).startswith(prefix)):
            pids.append(pid)
    return pids


def proc_age(pid):
    """Seconds since the process started (Linux /proc); None when unknown."""
    try:
        with open('/proc/%d/stat' % pid) as f:
            start_ticks = int(f.read().rsplit(')', 1)[1].split()[19])
        with open('/proc/uptime') as f:
            uptime = float(f.read().split()[0])
        return uptime - start_ticks / os.sysconf('SC_CLK_TCK')
    except (OSError, ValueError, IndexError):
        return None


# A paired bridge opens its REST port within seconds after connecting (0.2.2 waits at most ~30 s for a stable
# connection; 3 connection attempts with pauses take < 1 min). Older than this with the port still closed =
# hung, see stuck_bridge_pids().
STUCK_AFTER = 120


def stuck_bridge_pids(cfg, min_age=STUCK_AFTER):
    """PIDs of a plugin bridge that is hung: paired store, process alive for > min_age s, port not listening.

    Bridges built by the plugin up to 0.2.1 hang like this after every QR pairing (a blocking channel send
    in the bridge; fixed in bridge/pairing.go in 0.2.2): they keep receiving messages and the history, but
    never open the REST API, so sending fails until the bridge is restarted. A restart needs no re-pairing."""
    if cfg.get('MODE') != 'managed' or c.port_open(cfg.get('BRIDGE_PORT', '8080')):
        return []
    if not c.store_paired(cfg.get('STORE_DIR', '')):
        return []
    return [p for p in plugin_bridge_pids(cfg) if (proc_age(p) or 0) > min_age]


def restart_bridge(cfg, pids, wait_exit=20):
    """SIGTERM the given plugin bridge processes, wait for their exit, start the bridge again (paired)."""
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    left = bridge_gone(cfg, pids, wait_exit)
    if left:
        return 'old bridge %s did not exit within %d s after SIGTERM; not started again' % (left, wait_exit)
    c.log('ctl', 'restarted hung bridge', pids)
    return c.start_bridge(cfg, wait=30)


def run(cmd, cwd=None, env=None, quiet=False, nice=0):
    if not quiet:
        out('  $', ' '.join(cmd))
    pre = (lambda: os.nice(nice)) if nice else None  # only the child: the caller may start the bridge later
    p = subprocess.run(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, preexec_fn=pre)
    text = p.stdout.decode(errors='replace')
    if p.returncode != 0:
        out(text[-4000:])
    return p.returncode, text


# Engine Python: >= 3.11 (the server's requires-python) and < 3.14, because the pinned requirements.txt
# (exported from server/uv.lock) has pydantic-core 2.33.0, whose wheels stop at CPython 3.13; on 3.14 pip/uv
# fall back to the sdist, which needs a Rust toolchain and fails on a fresh system. Raise PY_MAX together
# with the pins.
PY_MIN = (3, 11)
PY_MAX = (3, 14)  # exclusive
PY_RANGE = '>=%d.%d,<%d.%d' % (PY_MIN + PY_MAX)  # uv --python request (version specifier)
PY_RANGE_TEXT = '%d.%d-%d.%d' % (PY_MIN + (PY_MAX[0], PY_MAX[1] - 1))


def python_version(exe):
    """(major, minor) of an interpreter, None when it does not run."""
    try:
        r = subprocess.run([exe, '-c', 'import sys; print("%d %d" % sys.version_info[:2])'],
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20)
        major, minor = r.stdout.decode().split()
        return int(major), int(minor)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def python_ok(exe):
    v = python_version(exe)
    return v is not None and PY_MIN <= v < PY_MAX


# ---- setup ----------------------------------------------------------------------------------------

def setup_venv(pdata):
    req = os.path.join(c.SERVER_DIR, 'requirements.txt')
    want = sha_of([req])
    venv = os.path.join(pdata, 'venv')
    py = venv_python(venv)
    marker = os.path.join(venv, '.requirements.sha')
    try:
        with open(marker) as f:
            if f.read().strip() == want and os.path.isfile(py):
                out('engine venv: up to date (%s)' % venv)
                return py
    except OSError:
        pass
    uv = shutil.which('uv')
    if os.path.isfile(py) and not python_ok(py):
        # E.g. a venv left by an earlier setup that took Python 3.14 and then failed to install the
        # dependencies: reusing it would fail the same way. The venv is recreatable plugin data.
        v = python_version(py)
        out('engine venv: Python %s is outside %s - recreating %s' % ('.'.join(map(str, v)) if v else '?',
                                                                       PY_RANGE_TEXT, venv))
        shutil.rmtree(venv, ignore_errors=True)
    if not os.path.isfile(py):
        if uv:
            # A version range, not ">=3.11": uv would take the newest Python it finds (a system 3.14) and
            # pydantic-core has no wheel for it. uv uses an installed matching Python (its own or the
            # system's) and downloads one only when none matches.
            code, _ = run([uv, 'venv', '--python', PY_RANGE, venv])
        else:
            base = None
            for cand in ([sys.executable] + [shutil.which(n) for n in ('python3.13', 'python3.12', 'python3.11',
                                                                         'python3', 'python', 'py')]):
                if cand and python_ok(cand):
                    base = cand
                    break
            if not base:
                out('ERROR: need Python %s or uv. Easiest: install uv and run setup again:' % PY_RANGE_TEXT)
                out('  curl -LsSf https://astral.sh/uv/install.sh | sh   (then open a new shell)')
                return None
            code, _ = run([base, '-m', 'venv', venv])
        if code != 0 or not os.path.isfile(py):
            out('ERROR: could not create the engine venv in', venv)
            out('  On Ubuntu/Debian `python3 -m venv` needs the python3-venv package; installing uv avoids it:')
            out('  curl -LsSf https://astral.sh/uv/install.sh | sh   (then open a new shell and run setup again)')
            return None
    if uv:
        code, _ = run([uv, 'pip', 'install', '--python', py, '-r', req])
    else:
        code, _ = run([py, '-m', 'pip', 'install', '--disable-pip-version-check', '-r', req])
    if code != 0:
        out('ERROR: installing engine dependencies failed (see output above).')
        return None
    code, _ = run([py, '-c', 'import mcp, httpx, requests'], quiet=True)
    if code != 0:
        out('ERROR: engine venv does not import mcp/httpx/requests.')
        return None
    with open(marker, 'w') as f:
        f.write(want + '\n')
    out('engine venv: ready (%s)' % venv)
    return py


def find_c_compiler():
    for n in ('gcc', 'cc', 'clang'):
        p = shutil.which(n)
        if p:
            return p
    return None


SUDO_NOTE = ('sudo needs a password typed in a terminal (it does not work through an agent\'s shell) - type it '
             'yourself in a separate terminal window')


def c_headers_ok(cc):
    """(ok, detail): can `cc` find the C library headers cgo needs? gcc without libc6-dev (seen on a fresh
    WSL Ubuntu) fails the bridge build with "stdint.h: No such file or directory"."""
    src = b'#include <stdint.h>\n#include <stdlib.h>\n#include <pthread.h>\n'
    try:
        r = subprocess.run([cc, '-E', '-x', 'c', '-', '-o', os.devnull], input=src, stdout=subprocess.PIPE,
                           stderr=subprocess.STDOUT, timeout=60)
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)
    lines = r.stdout.decode(errors='replace').strip().splitlines()
    first = next((ln for ln in lines if 'error' in ln.lower()), lines[0] if lines else '')
    return r.returncode == 0, first.strip()[:200]


def bridge_build_problems():
    """Missing tools for building the bridge: [] when everything is there, else lines to show (with fixes)."""
    probs = []
    go = find_go()
    ok, gv = go_version_ok(go) if go else (False, None)
    if not go or not ok:
        probs.append('Go >= 1.21 is needed once, to build the WhatsApp bridge (found: %s). Debian/Ubuntu '
                     'packages are often too old. Official tarball, no sudo (amd64; arm64: replace amd64):\n'
                     '    curl -LO https://go.dev/dl/go1.26.0.linux-amd64.tar.gz && rm -rf ~/.local/go && '
                     'mkdir -p ~/.local && tar -C ~/.local -xzf go1.26.0.linux-amd64.tar.gz\n'
                     '  (setup finds ~/.local/go/bin/go without PATH changes)' % (gv or 'none'))
    cc = find_c_compiler()
    if not cc:
        probs.append('no C compiler (the bridge uses SQLite through cgo). Debian/Ubuntu/WSL: '
                     'sudo apt install gcc libc6-dev  (%s)' % SUDO_NOTE)
    else:
        ok, detail = c_headers_ok(cc)
        if not ok:
            probs.append('the C compiler %s cannot find the C library headers (stdint.h, pthread.h) cgo needs: %s. '
                         'Debian/Ubuntu/WSL: sudo apt install libc6-dev  (%s)' % (cc, detail, SUDO_NOTE))
    return probs


def go_version_ok(go):
    """Go >= 1.21 can download the 1.26 toolchain go.mod asks for (GOTOOLCHAIN=auto); older cannot."""
    try:
        v = subprocess.run([go, 'env', 'GOVERSION'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                           timeout=30, env=dict(os.environ, GOTOOLCHAIN='local')).stdout.decode().strip()
        parts = v.replace('go', '').split('.')
        return (int(parts[0]), int(parts[1])) >= (1, 21), v
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        return False, 'unknown'


def find_go():
    for cand in (shutil.which('go'), '/usr/local/go/bin/go', os.path.expanduser('~/.local/go/bin/go'),
                 os.path.expanduser('~/go/bin/go'), '/snap/bin/go'):
        if cand and os.path.isfile(cand):
            return cand
    return None


def bridge_sources_hash():
    """Checksum of the bridge sources in this plugin version (the directory name under bridge-bin/)."""
    srcs = sorted(os.path.join(c.BRIDGE_SRC, n) for n in os.listdir(c.BRIDGE_SRC)
                  if n.endswith('.go') or n in ('go.mod', 'go.sum'))
    return sha_of(srcs)


def bridge_target(pdata):
    """Path of the bridge binary built from this plugin version's sources (may not exist yet)."""
    return os.path.join(pdata, 'bridge-bin', bridge_sources_hash(), 'whatsapp-bridge')


def setup_bridge(pdata, nice=0):
    target = bridge_target(pdata)
    target_dir = os.path.dirname(target)
    if os.path.isfile(target):
        out('bridge binary: up to date (%s)' % target)
        return target
    probs = bridge_build_problems()
    if probs:
        for p in probs:
            out('ERROR: ' + p)
        out('Then run setup again.')
        return None
    # One build at a time (setup, upgrade-bridge and the automatic upgrade can overlap): they would write the
    # same .tmp file. The lock is released by the kernel when this process ends.
    import fcntl
    os.makedirs(c.state_dir(), exist_ok=True)
    lockf = open(os.path.join(c.state_dir(), 'bridge-build.lock'), 'a+')
    try:
        try:
            fcntl.flock(lockf.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            out('another bridge build is running; waiting for it ...')
            fcntl.flock(lockf.fileno(), fcntl.LOCK_EX)
        if os.path.isfile(target):
            out('bridge binary: up to date (%s)' % target)
            return target
        go = find_go()
        env = dict(os.environ)
        env['CGO_ENABLED'] = '1'
        env.setdefault('CC', find_c_compiler())  # the compiler checked above (go would default to gcc)
        env.setdefault('GOTOOLCHAIN', 'auto')  # go.mod needs Go 1.26; auto downloads it into the module cache
        os.makedirs(target_dir, exist_ok=True)
        tmp = target + '.tmp'
        out('building the bridge (first time: downloads Go modules, may take a few minutes)...')
        code, _ = run([go, 'build', '-trimpath', '-o', tmp, '.'], cwd=c.BRIDGE_SRC, env=env, nice=nice)
        if code != 0 or not os.path.isfile(tmp):
            out('ERROR: bridge build failed (output above).')
            return None
        code, text = run([tmp, '-h'], quiet=True)
        if 'full-history-pair' not in text:
            out('ERROR: built bridge does not start (%s)' % text[-500:])
            return None
        os.replace(tmp, target)
        out('bridge binary: built (%s)' % target)
        return target
    finally:
        lockf.close()


def cmd_setup(a):
    c.ensure_dirs()
    pdata = resolve_plugin_data(a.plugin_data)
    if not pdata:
        out('ERROR: unknown plugin data directory. Pass --plugin-data "<${CLAUDE_PLUGIN_DATA} of the plugin>" '
            '(the plugin skill shows the exact command).')
        return 2
    os.makedirs(pdata, exist_ok=True)
    remember_plugin_data(pdata)
    cfg = c.load_config()
    prev_bin = cfg.get('BRIDGE_BIN') or ''  # the binary that has run so far (kept if the new one fails)
    port = str(a.port or cfg.get('BRIDGE_PORT') or 8080)

    # 1. Which bridge?
    if a.external_store:
        store = os.path.abspath(os.path.expanduser(a.external_store))
        cfg = {'MODE': 'external', 'STORE_DIR': store}
    elif a.managed:
        cfg = {'MODE': 'managed'}
    elif not cfg.get('MODE'):
        managed_cwd = os.path.join(c.data_home(), 'bridge')
        others = [b for b in find_running_bridges() if not b[1].startswith(managed_cwd)]
        if len(others) == 1:
            out('found a running bridge (pid %d, store %s): using it as EXTERNAL - the plugin will never '
                'start, stop or re-pair it' % (others[0][0], others[0][1]))
            out('  (to let the plugin manage this bridge instead, without re-pairing: '
                'whatsapp-ctl migrate-store %s --dry-run, then --yes)' % others[0][1])
            cfg = {'MODE': 'external', 'STORE_DIR': others[0][1]}
        elif len(others) > 1:
            out('ERROR: several running bridges found; choose one with --external-store DIR:')
            for pid, store, binp in others:
                out('  pid %d  store %s  (%s)' % (pid, store, binp))
            return 2
        elif c.port_open(port):
            out('ERROR: something listens on 127.0.0.1:%s but no whatsapp-bridge process was found (or this OS '
                'cannot list processes). If it is your bridge: --external-store <its store dir>; otherwise use '
                '--port to give the plugin bridge another port.' % port)
            return 2
        else:
            cfg = {'MODE': 'managed'}
    cfg['BRIDGE_PORT'] = port
    cfg['API_URL'] = 'http://localhost:%s/api' % port
    if cfg['MODE'] == 'managed':
        cwd = os.path.join(c.data_home(), 'bridge')
        cfg['BRIDGE_CWD'] = cwd
        cfg['STORE_DIR'] = os.path.join(cwd, 'store')
        os.makedirs(cfg['STORE_DIR'], exist_ok=True)
    elif not os.path.isfile(os.path.join(cfg['STORE_DIR'], 'messages.db')):
        out('ERROR: %s has no messages.db - not a bridge store.' % cfg['STORE_DIR'])
        return 2

    # 2. Engine venv
    py = setup_venv(pdata)
    if not py:
        return 1
    cfg['VENV_PYTHON'] = py

    # 3. Bridge binary (managed only)
    new_bin = None
    if cfg['MODE'] == 'managed' and not a.no_build:
        b = setup_bridge(pdata)
        if not b:
            c.save_config(cfg)
            out('config saved without a bridge binary; fix the error above and run setup again.')
            return 1
        if (os.path.isfile(prev_bin) and os.path.realpath(prev_bin) != os.path.realpath(b)
                and c.store_paired(cfg['STORE_DIR'])):
            new_bin = b  # keep the binary that has worked in config.env until the new one has started
            cfg['BRIDGE_BIN'] = prev_bin
        else:
            cfg['BRIDGE_BIN'] = b
    c.save_config(cfg)
    out('config: %s' % c.config_path())
    cmd_reload(None, quiet=True)
    if cfg['MODE'] == 'managed':
        if new_bin and not c.port_open(cfg['BRIDGE_PORT']) and not plugin_bridge_pids(cfg):
            out('bridge already paired and not running; starting the new binary (back to the previous one if it '
                'fails) ...')
            start_new_or_fallback(cfg, new_bin, out)
        elif c.store_paired(cfg['STORE_DIR']):
            out('bridge already paired; starting it:', c.start_bridge(cfg))
            if cfg.get('BRIDGE_BIN') and bridge_state(cfg, pdata)['outdated']:
                out('NOTE: the running bridge still uses the binary of an older plugin version. To switch now '
                    '(with the user\'s consent; sending pauses for a few seconds, no re-pairing): '
                    'whatsapp-ctl upgrade-bridge')
        else:
            out('NEXT STEP: pair WhatsApp with this computer: whatsapp-ctl pair')
    else:
        h = c.bridge_health(cfg)
        out('external bridge health:', 'connected' if h['ok'] else 'NOT connected (%s)' % (h.get('error') or h))
    out('Setup done. Sessions already open: run /mcp -> whatsapp -> Reconnect if the server shows as failed.')
    return 0


# ---- pairing --------------------------------------------------------------------------------------

def open_file(path):
    """Show the QR image to the user. WSL: Windows' default viewer through explorer.exe."""
    try:
        if c.is_wsl() and shutil.which('explorer.exe') and shutil.which('wslpath'):
            win = subprocess.run(['wslpath', '-w', path], stdout=subprocess.PIPE).stdout.decode().strip()
            subprocess.Popen(['explorer.exe', win], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             stdin=subprocess.DEVNULL, start_new_session=True)
        elif sys.platform == 'darwin':
            subprocess.Popen(['open', path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            subprocess.Popen(['xdg-open', path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             stdin=subprocess.DEVNULL, start_new_session=True)
        return True
    except OSError:
        return False


def read(path):
    try:
        with open(path, encoding='utf-8') as f:
            return f.read()
    except OSError:
        return None


def cmd_pair(a):
    cfg = c.load_config()
    if cfg.get('MODE') != 'managed':
        out('This plugin uses an EXTERNAL bridge (%s). Pair/re-pair it the way it was set up; the plugin does '
            'not touch it.' % cfg.get('STORE_DIR', 'not configured - run setup first'))
        return 2
    if not cfg.get('BRIDGE_BIN') or not os.path.isfile(cfg['BRIDGE_BIN']):
        out('Bridge binary missing - run setup first.')
        return 2
    store = cfg['STORE_DIR']
    if c.store_paired(store):
        st = c.start_bridge(cfg)
        h = c.bridge_health(cfg)
        out('Already paired. Bridge:', st, '| WhatsApp connection:', 'connected' if h['ok'] else 'not yet')
        return 0
    pdir = c.pairing_dir(cfg)
    # Remove stale pairing files only when no bridge runs: an unpaired bridge waiting for the scan holds
    # bridge.lock without an open port, and its current QR must stay.
    probe = c.Lock(os.path.join(c.state_dir(), 'bridge.lock'))
    if not c.port_open(cfg.get('BRIDGE_PORT', '8080')) and probe.acquire():
        try:
            for n in ('qr.txt', 'qr-terminal.txt', 'qr.png', 'link-code.txt', 'status.txt'):
                try:
                    os.remove(os.path.join(pdir, n))
                except OSError:
                    pass
        finally:
            probe.release()
    extra = ['--full-history-pair']
    if a.phone:
        extra += ['--pair-phone', a.phone]
    st = c.start_bridge(cfg, extra, allow_unpaired=True, wait=0.1)
    out('bridge:', st)
    png = os.path.join(pdir, 'qr.png')
    out('QR image (refreshed every ~20 s): %s' % png)
    out('On the phone: WhatsApp > Settings > Linked devices > Link a device, then scan.')
    if a.no_wait:
        # Agent-friendly: wait only for the first code, print it (linking code) / open it (QR), return.
        t_end = time.time() + 40
        while time.time() < t_end:
            link = (read(os.path.join(pdir, 'link-code.txt')) or '').strip()
            if link:
                out('LINKING CODE: %s  - on the phone: WhatsApp > Settings > Linked devices > Link a device > '
                    '"Link with phone number instead", enter the code.' % link)
                return 0
            if os.path.isfile(png):
                if a.png:
                    out('opened QR image in the default viewer' if open_file(png) else 'could not open %s' % png)
                out('QR ready. The code changes every ~20 s: a terminal with `whatsapp-ctl pair` always shows the '
                    'current one. Check the result with `whatsapp-ctl status` (paired: yes).')
                return 0
            time.sleep(1)
        out('No pairing code after 40 s - see %s' % c.bridge_log_path())
        return 1
    deadline = time.time() + a.timeout
    shown, opened = None, False
    tty = sys.stdout.isatty()
    while time.time() < deadline:
        status = (read(os.path.join(pdir, 'status.txt')) or '').strip()
        if status == 'success' or c.store_paired(store):
            out('\nPAIRED. WhatsApp history is being downloaded in the background (can take minutes).')
            ok = ensure_api_after_pairing(cfg)
            cmd_reload(None, quiet=True)  # a running not-ready engine is replaced on the next call
            return 0 if ok else 1
        if status == 'timeout':
            out('\nQR code timed out; run `whatsapp-ctl pair` again.')
            return 1
        link = (read(os.path.join(pdir, 'link-code.txt')) or '').strip()
        qr = read(os.path.join(pdir, 'qr-terminal.txt'))
        cur = link or qr
        if cur and cur != shown:
            shown = cur
            if tty:
                sys.stdout.write('\x1b[2J\x1b[H')
            if link:
                out('LINKING CODE: %s  (WhatsApp > Linked devices > Link a device > Link with phone number '
                    'instead)' % link)
            else:
                out(qr)
                out('Scan with WhatsApp (Settings > Linked devices > Link a device). Image: %s' % png)
            if a.png and not opened and os.path.isfile(png):
                opened = open_file(png)
        time.sleep(1)
    out('Still not paired after %d s. Check `whatsapp-ctl status` and %s' % (a.timeout, c.bridge_log_path()))
    return 1


def ensure_api_after_pairing(cfg, timeout=90):
    """After pairing: wait until the bridge's REST API (needed for sending) listens. A bridge that keeps running
    without opening it (binaries built by the plugin up to 0.2.1, see stuck_bridge_pids) is restarted - the
    same as `whatsapp-ctl stop` + `start`, no re-pairing. A bridge that exited is started again."""
    port = cfg.get('BRIDGE_PORT', '8080')
    out('waiting for the bridge REST API on port %s (needed for sending) ...' % port)
    deadline = time.time() + timeout
    while time.time() < deadline:
        if c.port_open(port):
            out('bridge REST API: listening - sending works.')
            return True
        if not plugin_bridge_pids(cfg):
            break
        time.sleep(1)
    pids = plugin_bridge_pids(cfg)
    if pids:
        out('the bridge (pid %s) runs but did not open its REST API within %d s - a known hang of bridge '
            'binaries built by plugin versions up to 0.2.1 (run `whatsapp-ctl setup` to rebuild). Restarting it '
            '(no re-pairing needed) ...' % (' '.join(map(str, pids)), timeout))
        st = restart_bridge(cfg, pids)
    else:
        out('the bridge exited after pairing; starting it again ...')
        st = c.start_bridge(cfg, wait=30)
    out('bridge:', st)
    if c.port_open(port):
        out('bridge REST API: listening - sending works.')
        return True
    out('WARNING: the bridge REST API is still not listening. Check `whatsapp-ctl status` and `whatsapp-ctl logs`.')
    return False


# ---- start / stop / ensure ------------------------------------------------------------------------

def cmd_ensure(a):
    cfg = c.load_config()
    if cfg.get('MODE') == 'managed':
        c.rotate_bridge_log(c.bridge_log_path())  # the bridge lives for weeks; rotate at every session start
        if start_current_binary(cfg, a):
            cfg = c.load_config()
            if cfg.get('MODE') == 'managed' and not getattr(a, 'no_upgrade', False):
                auto_upgrade(cfg)
            return 0
    st = c.start_bridge(cfg)
    if not a.quiet or st.startswith(('started', 'exited', 'no-binary')):
        c.log('ctl', 'ensure-bridge:', st)
    if not a.quiet:
        out(st)
    if cfg.get('MODE') == 'managed' and not getattr(a, 'no_upgrade', False):
        auto_upgrade(cfg)
    return 0


def start_current_binary(cfg, a):
    """Bridge not running, and the binary of this (current) plugin version is already built (e.g. the first start
    after a reboot following an update): start that one - with the same check and fallback as a switch of a
    running bridge (start_new_or_fallback). Returns True when it handled the start (whatever the outcome)."""
    if getattr(a, 'no_upgrade', False) or not auto_upgrade_enabled(cfg) or not current_version_ok():
        return False
    if c.port_open(cfg.get('BRIDGE_PORT', '8080')) or plugin_bridge_pids(cfg):
        return False
    if not c.store_paired(cfg.get('STORE_DIR', '')):
        return False
    pdata = resolve_plugin_data(None)
    if not pdata:
        return False
    target = bridge_target(pdata)
    if (switch_failed_before(target) or not os.path.isfile(target)
            or os.path.realpath(cfg.get('BRIDGE_BIN') or '/nonexistent') == os.path.realpath(target)):
        return False
    lock = c.Lock(c.upgrade_lock_path())
    if not lock.acquire():
        return False  # an upgrade runs; it starts the bridge itself
    try:
        cfg = c.load_config()
        if c.port_open(cfg.get('BRIDGE_PORT', '8080')) or plugin_bridge_pids(cfg):
            return False
        c.log('ctl', 'bridge not running: trying the current binary', target)
        start_new_or_fallback(cfg, target, lambda *parts: c.log('ctl', 'bridge start:', *parts))
        return True
    finally:
        lock.release()


def wait_exit(pids, timeout):
    """Wait until the processes have exited; returns the ones still alive after `timeout` seconds."""
    deadline = time.time() + timeout
    while time.time() < deadline and any(_alive(p) for p in pids):
        time.sleep(0.2)
    return [p for p in pids if _alive(p)]


def _alive(pid):
    """True while any thread of the process still exists. A multi-threaded process (the Go bridge) whose main
    thread has exited shows the leader as a zombie while other threads are still tearing down - and they still
    hold its sockets and the bridge lock (0.3.2 took such a bridge for gone and found its port still open)."""
    if not os.path.exists('/proc/%d' % pid):
        return False
    if not _zombie(pid):
        return True
    try:
        return len(os.listdir('/proc/%d/task' % pid)) > 1
    except OSError:
        return os.path.exists('/proc/%d' % pid)  # unreadable while it tears down: not gone yet


def bridge_gone(cfg, pids, timeout):
    """Wait until the stopped bridge processes are gone for good. The criterion is what the next start needs:
    the REST port closed and <state>/bridge.lock free - the lock is released only when the last thread of the
    process has closed its descriptors. The /proc state (wait_exit) is only a hint: reading it while a process
    tears down can give transient answers. Returns the pids still holding the bridge ([] = gone)."""
    left = wait_exit(pids, timeout)
    if wait_bridge_released(cfg, 10 if not left else 1):
        return []
    return left or pids


def wait_bridge_released(cfg, timeout):
    """After the bridge processes have exited: wait until the REST port is closed and <state>/bridge.lock is
    free (the bridge holds it for its whole life), i.e. nothing of the stopped bridge is left and the next start
    will really start a process. True when both are released within `timeout` seconds."""
    port = cfg.get('BRIDGE_PORT', '8080')
    deadline = time.time() + timeout
    while True:
        if not c.port_open(port):
            probe = c.Lock(os.path.join(c.state_dir(), 'bridge.lock'))
            if probe.acquire():
                probe.release()
                return True
        if time.time() >= deadline:
            return False
        time.sleep(0.1)


def cmd_start(a):
    cfg = c.load_config()
    st = c.start_bridge(cfg, wait=30)
    if st == 'already-starting-or-running':
        stuck = stuck_bridge_pids(cfg)
        if stuck:
            out('the bridge (pid %s) runs for over %d s without its REST API (hung after pairing, plugin <= 0.2.1 '
                'bridge build); restarting it - no re-pairing needed' % (' '.join(map(str, stuck)), STUCK_AFTER))
            st = restart_bridge(cfg, stuck)
        else:
            # Another process holds bridge.lock: a bridge that is still exiting (e.g. stopped a moment ago) or
            # one that is connecting. Wait for either its exit (then start) or its port.
            deadline = time.time() + 30
            while st == 'already-starting-or-running' and time.time() < deadline:
                time.sleep(0.5)
                st = c.start_bridge(cfg, wait=30)
    out('bridge:', st)
    return 0 if st in ('running', 'not-managed') or st.startswith('started') else 1


def cmd_stop(a):
    cfg = c.load_config()
    if cfg.get('MODE') != 'managed':
        out('External bridge: the plugin never stops it.')
        return 2
    pids = plugin_bridge_pids(cfg)
    if not pids:
        out('plugin bridge is not running')
        return 0
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    out('sent SIGTERM to', pids, '- waiting for the bridge to exit ...')
    # Wait for the exit: the bridge keeps its port open while it disconnects from WhatsApp, and a `start`
    # right after an unfinished stop saw the open port, said "running" and left no bridge once it exited.
    left = bridge_gone(cfg, pids, 30)
    if left:
        out('the bridge %s is still running 30 s after SIGTERM; check `whatsapp-ctl status` again in a moment'
            % left)
        return 1
    out('plugin bridge stopped')
    return 0


# ---- bridge upgrade: switch a running bridge to the binary built from this plugin version (0.3.1) ---------
# A plugin update brings new bridge sources (e.g. the group endpoints of 0.3.0), but the running bridge keeps
# running the binary built by the old version. Detection: the bridge process runs a binary other than
# <plugin data>/bridge-bin/<checksum of this version's bridge sources>/whatsapp-bridge.
#
# Automatic (ensure-bridge at every session/engine start, only the current plugin version, only a paired bridge
# connected to WhatsApp, BRIDGE_AUTO_UPGRADE=no in config.env turns it off): build in the background (low
# priority), wait until the bridge has had no REST request for a few seconds, then switch. Manual: `whatsapp-ctl
# upgrade-bridge` does the same at once. The switch never leaves the user without a bridge: old process exits
# BEFORE the new one starts (never two bridges on one store), the new one must open its REST port, otherwise it
# is stopped and the old binary is started again (rollback). The store is the same, so no re-pairing.
# 0.3.2: config.env BRIDGE_BIN always names a binary that has worked; every start of a new binary - also of a
# stopped bridge (ensure-bridge, upgrade-bridge, setup) - is a trial with this fallback (try_binary).

def running_binary(pid):
    """Path of the bridge executable a process runs: argv[0]/argv[1] when under bridge-bin/ (argv[1]: a script
    started through its shebang, as in tests), else /proc/<pid>/exe."""
    try:
        with open('/proc/%d/cmdline' % pid, 'rb') as f:
            argv = [x.decode(errors='replace') for x in f.read().split(b'\0') if x]
    except OSError:
        argv = []
    for arg in argv[:2]:
        if os.sep + 'bridge-bin' + os.sep in arg:
            return os.path.realpath(arg)
    try:
        return os.readlink('/proc/%d/exe' % pid)
    except OSError:
        return ''


def bridge_state(cfg, pdata):
    target = bridge_target(pdata)
    rt = os.path.realpath(target)
    running = [(p, running_binary(p)) for p in plugin_bridge_pids(cfg)]
    return {'target': target, 'built': os.path.isfile(target),
            'config_current': os.path.realpath(cfg.get('BRIDGE_BIN') or '/nonexistent') == rt,
            'running': running, 'outdated': [(p, b) for p, b in running if b != rt]}


def bridge_connections(port):
    """Established TCP connections accepted on the bridge's REST port (Linux /proc/net/tcp*). The engine opens
    one connection per request and closes it after the answer, so 0 means no request in progress."""
    try:
        hexport = ':%04X' % int(port)
    except ValueError:
        return 0
    n = 0
    for fn in ('/proc/net/tcp', '/proc/net/tcp6'):
        try:
            with open(fn) as f:
                lines = f.read().splitlines()[1:]
        except OSError:
            continue
        for ln in lines:
            parts = ln.split()
            if len(parts) > 3 and parts[1].endswith(hexport) and parts[3] == '01':  # local port, ESTABLISHED
                n += 1
    return n


def wait_bridge_idle(port, quiet, timeout):
    """True once the bridge has had no connection for `quiet` seconds in a row (within `timeout`)."""
    deadline = time.time() + timeout
    calm_since = None
    while time.time() < deadline:
        if bridge_connections(port) == 0:
            calm_since = calm_since or time.time()
            if time.time() - calm_since >= quiet:
                return True
        else:
            calm_since = None
        time.sleep(0.2)
    return False


def _set_bridge_bin(path):
    cfg = c.load_config()  # fresh: keep whatever else changed meanwhile
    if cfg.get('BRIDGE_BIN') != path:
        cfg['BRIDGE_BIN'] = path
        c.save_config(cfg)
    return cfg


def _wait_new_bridge(cfg, binary, start_status, timeout):
    """Wait until a bridge process running `binary` listens on the port. Returns (ok, detail).

    A paired bridge connects to WhatsApp first and opens its REST port after that (bridge/main.go); when it
    cannot connect it exits."""
    if start_status.startswith(('exited', 'no-binary', 'not-paired')):
        return False, start_status
    port = cfg.get('BRIDGE_PORT', '8080')
    if not os.path.isdir('/proc'):  # processes cannot be identified (e.g. macOS): the port must open
        return (True, 'port open') if c.wait_port(port, timeout) else (False, 'its REST port did not open')
    rb = os.path.realpath(binary)
    t0 = time.time()
    while time.time() < t0 + timeout:
        mine = [p for p, b in ((p, running_binary(p)) for p in plugin_bridge_pids(cfg)) if b == rb]
        if mine and c.port_open(port):
            return True, 'pid %s' % ' '.join(map(str, mine))
        if not mine and time.time() - t0 > 3:
            return False, 'it exited (see %s)' % c.bridge_log_path()
        time.sleep(0.5)
    return False, 'its REST port did not open within %d s' % timeout


def _failed_switch_path():
    return os.path.join(c.state_dir(), 'bridge-switch-failed')


def switch_failed_before(target):
    """The automatic upgrade switched to this binary once and had to roll back: it does not try again by itself
    (every attempt interrupts WhatsApp for all sessions); `whatsapp-ctl upgrade-bridge` still does."""
    return (read(_failed_switch_path()) or '').strip() == target


def _mark_switch_failed(new_bin):
    try:
        with open(_failed_switch_path(), 'w') as f:
            f.write(new_bin + '\n')
    except OSError:
        pass


def try_binary(cfg, new_bin):
    """Start `new_bin` on the store (no bridge may run) WITHOUT changing config.env, and check it: a process
    of that binary must open the REST port within 120 s. Only then BRIDGE_BIN in config.env becomes `new_bin`,
    so config.env always names a binary that has worked (every plain start - session start, engine start,
    `whatsapp-ctl start` - uses it). A bridge started from config.env meanwhile by another process keeps
    running the previous binary. Returns (result, detail): 'ok'; 'failed' = the new binary ran and did not
    come up (stopped again); 'busy' = another process started the bridge first (nothing was tried)."""
    trial = dict(cfg, BRIDGE_BIN=new_bin)
    deadline = time.time() + 15
    while True:
        st = c.start_bridge(trial, wait=1)
        if st not in ('running', 'already-starting-or-running'):
            break
        # Port open or lock held: "busy" only when a bridge process really runs (started by another process);
        # otherwise it is what is left of the bridge stopped a moment ago - wait until it is released.
        others = sorted(set(plugin_bridge_pids(c.load_config()) + plugin_bridge_pids(trial)))
        if others:
            c.log('ctl', 'trial start of', new_bin, 'found the bridge already started:', st,
                  ['%d %s' % (p, running_binary(p)) for p in others])
            return 'busy', '%s (pid %s)' % (st, ' '.join(map(str, others)))
        if time.time() >= deadline:
            return 'busy', '%s, but no bridge process found for 15 s' % st
        wait_bridge_released(trial, 2)
    ok, detail = _wait_new_bridge(trial, new_bin, st, 120)
    if ok:
        _set_bridge_bin(new_bin)
        try:
            os.remove(_failed_switch_path())
        except OSError:
            pass
        c.log('ctl', 'bridge runs the new binary', new_bin, detail)
        return 'ok', detail
    rb = os.path.realpath(new_bin)
    pids = [p for p in plugin_bridge_pids(trial) if running_binary(p) == rb]
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    left = bridge_gone(trial, pids, 30)
    if left:
        return 'failed', '%s; it does not exit (pid %s)' % (detail, ' '.join(map(str, left)))
    return 'failed', detail


def start_previous(say):
    """Start the binary named in config.env (the last one that worked) and check that it comes up."""
    back = c.load_config()
    st = c.start_bridge(back, wait=1)
    ok, detail = _wait_new_bridge(back, back.get('BRIDGE_BIN', ''), st, 120)
    say('previous bridge started again: %s' % (detail if ok else 'FAILED (%s)' % detail))
    return ok


def _fallback(new_bin, detail, say):
    say('the new bridge did not come up (%s) - starting the previous binary again' % detail)
    c.log('ctl', 'new bridge binary failed:', new_bin, detail)
    if start_previous(say):
        # The old binary works here, so the new one is at fault: do not try it again automatically (every try
        # interrupts WhatsApp for all sessions). If the old one fails too (e.g. no network), it may be the
        # environment - the next session start tries again.
        _mark_switch_failed(new_bin)
    else:
        say('ERROR: no bridge is running now. Run `whatsapp-ctl status` and `whatsapp-ctl logs` and show them '
            'to the user')


def _after_busy(detail, say):
    """try_binary found a bridge started by another process (from config.env = the previous binary). Never
    leave it at that without checking: if no bridge process runs after all, start the previous binary."""
    if plugin_bridge_pids(c.load_config()) and c.wait_port(c.load_config().get('BRIDGE_PORT', '8080'), 60):
        say('another process started the bridge (previous binary) at the same moment (%s); the new binary was '
            'not tried - run `whatsapp-ctl upgrade-bridge` again' % detail)
        return
    say('the new binary was not started (%s) and no bridge runs - starting the previous binary' % detail)
    start_previous(say)


def start_new_or_fallback(cfg, new_bin, say):
    """No bridge runs: start `new_bin`; if it does not come up, start the previous binary again.
    Returns 0 only when the new binary runs and its REST API listens."""
    res, detail = try_binary(cfg, new_bin)
    if res == 'ok':
        say('bridge: started with the new binary (%s), REST API listening' % detail)
        return 0
    if res == 'busy':
        _after_busy(detail, say)
        return 1
    _fallback(new_bin, detail, say)
    return 1


def switch_bridge(cfg, old_pids, new_bin, say):
    """Stop the running bridge and start `new_bin` on the same store; back to the previous binary when the new
    one does not come up. Returns 0 (switched), 1 (rolled back or failed)."""
    port = cfg.get('BRIDGE_PORT', '8080')
    c.mark_bridge_restart(240)  # engines >= 0.3.1 hold new bridge calls until the switch is over
    try:
        if not wait_bridge_idle(port, 1.0, 30):  # let requests already sent finish
            say('a request to the bridge is still running after 30 s; switching anyway')
        c.log('ctl', 'bridge switch: SIGTERM', old_pids, cfg.get('BRIDGE_BIN'), '->', new_bin)
        for pid in old_pids:
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                pass
        left = bridge_gone(cfg, old_pids, 30)
        if left:
            if plugin_bridge_pids(cfg) and c.port_open(port):
                say('the old bridge %s did not exit within 30 s after SIGTERM; it keeps running (nothing switched)'
                    % left)
            else:
                say('the old bridge %s did not release its port / lock within 30 s after SIGTERM and does not '
                    'answer; starting the previous binary (nothing switched)' % left)
                start_previous(say)
            return 1
        res, detail = try_binary(cfg, new_bin)
        if res == 'ok':
            say('bridge: switched to the new binary (%s), REST API listening' % detail)
            return 0
        if res == 'busy':
            _after_busy(detail, say)
            return 1
        _fallback(new_bin, detail, say)
        return 1
    finally:
        c.clear_bridge_restart()


def upgrade_bridge(pdata, auto, say):
    """Build (if needed) the bridge of this plugin version and switch the running bridge to it.
    Returns 0 when the bridge runs the current binary and listens (or, unpaired / pairing in progress, when
    there is nothing to switch yet), 1 otherwise."""
    cfg = c.load_config()
    if cfg.get('MODE') != 'managed':
        say('External bridge (MODE external): the plugin never rebuilds or restarts it - its owner has to.')
        return 2
    lock = c.Lock(c.upgrade_lock_path())
    if not lock.acquire():
        if auto:
            return 0  # another upgrade runs
        say('a bridge upgrade is already running (started automatically by a session); waiting for it ...')
        deadline = time.time() + 1800
        while not lock.acquire():
            if time.time() > deadline:
                say('ERROR: still running after 30 min; check `whatsapp-ctl logs`')
                return 1
            time.sleep(1)

    def status(state, detail='', **extra):
        c.write_upgrade_status(state, detail, how='automatic' if auto else 'upgrade-bridge', **extra)

    try:
        target = bridge_target(pdata)
        if not os.path.isfile(target):
            probs = bridge_build_problems()
            if probs:
                status('failed', 'build tools missing: ' + ' | '.join(probs), no_auto=True)
                if auto:
                    c.log('ctl', 'bridge upgrade: cannot build -', ' | '.join(probs))
                else:
                    for p in probs:
                        say('ERROR: ' + p)
                    say('Then run `whatsapp-ctl upgrade-bridge` again. The current bridge keeps working.')
                return 1
            status('building', target)
            if auto:
                c.log('ctl', 'bridge upgrade: building', target)
            if not setup_bridge(pdata, nice=10 if auto else 0):
                status('failed', 'build failed (see ctl.log)', no_auto=True)
                return 1
        cfg = c.load_config()
        st = bridge_state(cfg, pdata)
        if not st['running']:
            if c.port_open(cfg.get('BRIDGE_PORT', '8080')):
                # Port in use, but no bridge process found (no /proc, e.g. macOS): never restart blindly.
                say('the bridge process cannot be identified on this system; to switch: `whatsapp-ctl stop`, '
                    'then `whatsapp-ctl upgrade-bridge` (starts the new binary, falls back to the old one)')
                status('failed', 'bridge process not identifiable; stop it, then upgrade-bridge', no_auto=True)
                return 1
            if not c.store_paired(cfg.get('STORE_DIR', '')):
                _set_bridge_bin(target)  # not paired: there is no working bridge to lose
                say('new bridge binary ready (%s); it is used when WhatsApp is paired' % target)
                status('done', target)
                return 0
            say('the bridge is not running; starting the new binary (back to the previous one if it fails) ...')
            code = start_new_or_fallback(cfg, target, say)
            if code == 0:
                status('done', target)
            else:
                status('failed', 'the new binary did not start; previous binary started again (see ctl.log)',
                       no_auto=True)
            return code
        if not st['outdated']:
            _set_bridge_bin(target)  # it runs and was found by its binary: it works
            status('done', target)
            say('bridge: up to date (running %s)' % target)
            return 0
        if not c.store_paired(cfg.get('STORE_DIR', '')):
            # Pairing in progress: never interrupt it. After pairing the next session start switches the bridge.
            say('the bridge is waiting for the pairing scan; the switch to the new binary happens after pairing')
            status('done', 'pending: after pairing')
            return 0
        port = cfg.get('BRIDGE_PORT', '8080')
        if not c.port_open(port) and not stuck_bridge_pids(cfg):
            c.wait_port(port, 90)  # a bridge started a moment ago connects to WhatsApp before opening its port
        if not c.port_open(port):
            stuck = stuck_bridge_pids(cfg)
            if stuck and not auto:
                say('the old bridge hangs without its REST API; stopping it and starting the new binary')
                for pid in stuck:
                    try:
                        os.kill(pid, signal.SIGTERM)
                    except OSError:
                        pass
                if bridge_gone(cfg, stuck, 20):
                    say('the hung bridge did not exit within 20 s; nothing switched')
                    return 1
                return start_new_or_fallback(c.load_config(), target, say)
            say('the bridge is starting (REST port not open yet); run `whatsapp-ctl upgrade-bridge` again in a '
                'minute')
            status('failed', 'bridge not listening yet; retried at the next session start')
            return 1
        if auto:
            if switch_failed_before(target):
                status('failed', 'the switch to this binary failed before (rolled back); not retried automatically',
                       no_auto=True)
                return 1
            if not c.bridge_health(cfg)['ok']:
                status('failed', 'WhatsApp not connected; retried at the next session start')
                c.log('ctl', 'bridge upgrade: WhatsApp not connected, not switching now')
                return 1
            status('waiting-idle', target)
            if not wait_bridge_idle(port, 5.0, 300):
                status('failed', 'the bridge was busy for 5 min; retried at the next session start')
                c.log('ctl', 'bridge upgrade: bridge busy for 5 min, not switching now')
                return 1
            if not current_version_ok():
                c.log('ctl', 'bridge upgrade: another plugin version became current; not switching')
                status('failed', 'another plugin version became current')
                return 1
        elif not wait_bridge_idle(port, 2.0, 60):
            say('the bridge has had open connections for 60 s (another client keeping a connection?); switching '
                'anyway')
        old_pids = [p for p, _b in st['outdated']]
        # The fallback is the binary that runs now (it works); config.env normally names it already.
        running_bin = next((b for _p, b in st['outdated'] if os.path.isfile(b)), None)
        if running_bin and os.path.realpath(cfg.get('BRIDGE_BIN') or '/nonexistent') != running_bin:
            cfg = _set_bridge_bin(running_bin)
        status('switching', target)
        say('switching the bridge to the new binary (sending pauses for a few seconds, no re-pairing) ...')
        code = switch_bridge(cfg, old_pids, target, say)
        if code == 0:
            status('done', target)
        else:
            status('failed', 'switch failed, previous bridge kept (see ctl.log)', no_auto=True)
        return code
    finally:
        lock.release()


def current_version_ok():
    """True when this plugin version is the current one (the most recently started session, current.json)."""
    try:
        with open(os.path.join(c.state_dir(), 'current.json')) as f:
            v = json.load(f).get('version')
    except (OSError, ValueError, AttributeError):
        return True
    return not v or v == c.plugin_version()


def auto_upgrade_enabled(cfg):
    return (cfg.get('BRIDGE_AUTO_UPGRADE') or 'yes').strip().lower() not in ('no', '0', 'false', 'off')


def auto_upgrade(cfg):
    """Called by ensure-bridge (detached, at session and engine start). Cheap when nothing is to do."""
    if not auto_upgrade_enabled(cfg):
        return
    pdata = resolve_plugin_data(None)
    if not pdata:
        return
    st = bridge_state(cfg, pdata)
    if st['built'] and st['config_current'] and not st['outdated']:
        return
    if not c.store_paired(cfg.get('STORE_DIR', '')):
        return  # first setup / pairing: `whatsapp-ctl setup` and `pair` take care of the binary
    # A session wrapper runs this before its stub records the session's version in current.json; give the stub
    # a moment, then act only as the current version (a still open session of an older version never
    # downgrades the bridge).
    time.sleep(3)
    if not current_version_ok():
        return
    upgrade_bridge(pdata, True, lambda *parts: c.log('ctl', 'bridge upgrade:', *parts))


def cmd_upgrade_bridge(a):
    pdata = resolve_plugin_data(a.plugin_data)
    if not pdata:
        out('ERROR: unknown plugin data directory. Pass --plugin-data "<${CLAUDE_PLUGIN_DATA} of the plugin>".')
        return 2
    def say(*parts):
        out(*parts)
        c.log('ctl', 'upgrade-bridge:', *parts)  # the user's command leaves the same trail as the automatic one
    code = upgrade_bridge(pdata, False, say)
    cfg = c.load_config()
    if code == 0 and cfg.get('MODE') == 'managed' and c.store_paired(cfg.get('STORE_DIR', '')):
        # Success only when the bridge really runs and answers its REST API.
        h = c.bridge_health(cfg) if c.port_open(cfg.get('BRIDGE_PORT', '8080')) else {'ok': False, 'http': None}
        if h.get('http') != 200:
            out('ERROR: the bridge does not answer its REST API (%s). Run `whatsapp-ctl status` and show it to the '
                'user.' % (h.get('error') or 'HTTP %s' % h.get('http')))
            return 1
        out('WhatsApp:', 'connected' if h['ok'] else 'bridge answers, WhatsApp not connected yet')
    return code


def daemon_version(pid):
    try:
        with open('/proc/%d/cmdline' % pid, 'rb') as f:
            argv = [x.decode(errors='replace') for x in f.read().split(b'\0')]
        return argv[argv.index('--version') + 1]
    except (OSError, ValueError, IndexError):
        return None


def vtuple(v):
    res = []
    for part in str(v or '0').split('.')[:3]:
        try:
            res.append(int(part))
        except ValueError:
            res.append(0)
    return tuple(res + [0] * (3 - len(res)))


def cmd_reload(a, quiet=False, wait=60.0):
    """Restart our mux daemon; the next tool call of any session starts a fresh one (current version and config).

    Daemons >= 0.2.0 are asked (mux/yield) to exit as soon as no call is in progress - a send_message in
    flight is never cut. Older daemons (0.1.x) do not know the request and get SIGTERM, as before.
    """
    force = bool(a is not None and getattr(a, 'force', False))
    pids = plugin_processes()['daemon']
    if not pids:
        if not quiet:
            out('mux daemon not running (nothing to do)')
        return 0
    graceful = [p for p in pids if not force and vtuple(daemon_version(p)) >= (0, 2, 0)]
    for pid in pids:
        if pid not in graceful:
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                pass
    if graceful:
        try:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(2)
            s.connect(os.path.join(c.state_dir(), 'mux.sock'))
            s.sendall(b'{"jsonrpc":"2.0","method":"mux/yield"}\n')
            s.close()
        except OSError as e:
            out('could not ask the daemon to restart (%s); sending SIGTERM' % e)
            for pid in graceful:
                try:
                    os.kill(pid, signal.SIGTERM)
                except OSError:
                    pass
    deadline = time.time() + wait
    while time.time() < deadline and any(os.path.exists('/proc/%d' % p) and not _zombie(p) for p in pids):
        time.sleep(0.2)
    left = [p for p in pids if os.path.exists('/proc/%d' % p) and not _zombie(p)]
    if left:
        out('mux daemon %s still busy after %ds (a call in progress); it exits when the call ends - or run '
            'whatsapp-ctl reload --force' % (left, wait))
        return 1
    out('mux daemon restarted (the next WhatsApp tool call starts a fresh one)')
    return 0


def _zombie(pid):
    try:
        with open('/proc/%d/stat' % pid) as f:
            return f.read().rsplit(')', 1)[1].split()[0] == 'Z'
    except (OSError, IndexError):
        return False


# ---- address book / signature ---------------------------------------------------------------------

def cmd_find_contact(a):
    import address_book
    cfg = c.load_config()
    db = os.path.join(cfg.get('STORE_DIR', ''), 'whatsapp.db')
    try:
        res = address_book.search(db, a.query)
    except (OSError, ValueError, sqlite3.Error) as e:
        out('ERROR: %s - do not send; ask the user for the number.' % e)
        return 1
    if a.json:
        out(json.dumps(res, ensure_ascii=False, indent=1))
        return 0
    out('database: %s' % db)
    out('\nIN THE ADDRESS BOOK (%d):' % len(res['in_address_book']))
    for e in res['in_address_book']:
        out('  %s\taddress book: %s\tprofile: %s%s' % (e['jid'], e['address_book_name'], e.get('profile_name') or '-',
                                                     ('\t' + e['warning']) if e.get('warning') else ''))
    out('\nONLY a profile name, NOT in the address book - do not send without confirmation (%d):'
        % len(res['profile_name_only']))
    for e in res['profile_name_only']:
        out('  %s\tprofile: %s' % (e['jid'], e.get('profile_name') or '-'))
    if res['saved_under_other_name']:
        out('\nProfile name matches, but saved in the address book under ANOTHER name - information only (%d):'
            % len(res['saved_under_other_name']))
        for e in res['saved_under_other_name']:
            out('  %s\taddress book: %s\tprofile: %s' % (e['jid'], e['address_book_name'], e.get('profile_name') or '-'))
    return 0


def cmd_signature(a):
    out(c.signature())
    return 0


# ---- migrate-store --------------------------------------------------------------------------------

DB_NAMES = ('messages.db', 'whatsapp.db')
DB_SIDE = ('-journal', '-wal', '-shm')


def _is_live_db_file(rel):
    """Top-level messages.db / whatsapp.db and their side files - copied only with the SQLite backup API."""
    return os.sep not in rel and any(rel == n or rel == n + sfx for n in DB_NAMES for sfx in DB_SIDE)


def _sync_tree(src, dst):
    """Copy files missing in dst or differing in size/mtime (mode and mtime kept). Returns number copied."""
    n = 0
    for root, dirs, files in os.walk(src):
        rel_root = os.path.relpath(root, src)
        droot = dst if rel_root == '.' else os.path.join(dst, rel_root)
        os.makedirs(droot, exist_ok=True)
        try:
            shutil.copymode(root, droot)
        except OSError:
            pass
        for name in files:
            rel = name if rel_root == '.' else os.path.join(rel_root, name)
            if _is_live_db_file(rel):
                continue
            sp, dp = os.path.join(root, name), os.path.join(droot, name)
            if os.path.islink(sp):
                continue
            try:
                ss, ds = os.stat(sp), (os.stat(dp) if os.path.exists(dp) else None)
            except OSError:
                continue
            if ds is not None and ds.st_size == ss.st_size and int(ds.st_mtime) == int(ss.st_mtime):
                continue
            shutil.copy2(sp, dp + '.part')
            os.replace(dp + '.part', dp)
            n += 1
    return n


def ro_uri(path):
    return 'file:%s?mode=ro' % urllib.parse.quote(os.path.abspath(path))


def _db_counts(path):
    queries = {'messages.db': ['SELECT COUNT(*) FROM messages', 'SELECT COUNT(*) FROM chats'],
               'whatsapp.db': ['SELECT COUNT(*) FROM whatsmeow_device', 'SELECT COUNT(*) FROM whatsmeow_contacts',
                               'SELECT COUNT(*) FROM whatsmeow_sessions']}[os.path.basename(path)]
    con = sqlite3.connect(ro_uri(path), uri=True, timeout=10)
    try:
        return [con.execute(q).fetchone()[0] for q in queries]
    finally:
        con.close()


def _backup_db(src, dst):
    """Consistent copy with SQLite's online backup API (the same as sqlite3's `.backup`), then checks."""
    if os.path.exists(dst):
        os.remove(dst)
    scon = sqlite3.connect(ro_uri(src), uri=True, timeout=30)
    dcon = sqlite3.connect(dst)
    try:
        scon.backup(dcon)
    finally:
        dcon.close()
        scon.close()
    shutil.copymode(src, dst)
    con = sqlite3.connect(dst)
    try:
        ok = con.execute('PRAGMA integrity_check').fetchone()[0]
    finally:
        con.close()
    if ok != 'ok':
        raise RuntimeError('integrity_check of %s: %s' % (dst, ok))
    a, b = _db_counts(src), _db_counts(dst)
    if a != b:
        raise RuntimeError('row counts differ after copying %s: %s vs %s' % (os.path.basename(src), a, b))
    return b


def _proc_info(pid):
    info = {'pid': pid}
    try:
        with open('/proc/%d/cmdline' % pid, 'rb') as f:
            info['argv'] = [x.decode() for x in f.read().split(b'\0') if x]
        info['cwd'] = os.readlink('/proc/%d/cwd' % pid)
        info['exe'] = os.readlink('/proc/%d/exe' % pid)
        try:
            with open('/proc/%d/environ' % pid, 'rb') as f:
                info['env'] = dict(x.decode(errors='replace').split('=', 1) for x in f.read().split(b'\0') if b'=' in x)
        except OSError:
            info['env'] = None
        try:
            log = os.readlink('/proc/%d/fd/1' % pid)
            info['log'] = log if log.startswith('/') and os.path.isfile(log) else None
        except OSError:
            info['log'] = None
    except OSError:
        return None
    return info


def _restart_old_bridge(info):
    """Rollback: start the bridge the user ran before, the same way (binary, arguments, directory, log)."""
    logp = info.get('log') or os.path.join(info['cwd'], 'bridge.log')
    exe = info['exe'] if os.path.isfile(info['exe']) else os.path.join(info['cwd'], info['argv'][0])
    with open(logp, 'ab') as lf:
        p = subprocess.Popen([exe] + info['argv'][1:], cwd=info['cwd'], env=info.get('env') or None,
                             stdin=subprocess.DEVNULL, stdout=lf, stderr=lf, start_new_session=True, close_fds=True)
    return p.pid


def _wait_gone(pid, port, timeout):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not os.path.exists('/proc/%d' % pid) or _zombie(pid):
            if not c.port_open(port):
                return True
        time.sleep(0.25)
    return False


def _du(path):
    total = 0
    for root, _dirs, files in os.walk(path):
        for n in files:
            try:
                total += os.lstat(os.path.join(root, n)).st_size
            except OSError:
                pass
    return total


def _file_state(path):
    """(size, mtime_ns, sha256) of a file, None when missing - to tell whether a process wrote to it."""
    try:
        st = os.stat(path)
        h = hashlib.sha256()
        with open(path, 'rb') as f:
            for chunk in iter(lambda: f.read(1 << 20), b''):
                h.update(chunk)
        return (st.st_size, st.st_mtime_ns, h.hexdigest())
    except OSError:
        return None


def _log_shows_connection(path, offset):
    """True when the part of the bridge log written after `offset` reports a WhatsApp connection."""
    try:
        with open(path, 'rb') as f:
            if os.path.getsize(path) >= offset:
                f.seek(offset)
            text = f.read().decode(errors='replace')
    except OSError:
        return False
    return any(m in text for m in ('Successfully connected', 'Connected to WhatsApp', 'Successfully authenticated'))


def cmd_migrate_store(a):
    """See the `migrate-store -h` epilog."""
    src = os.path.realpath(os.path.expanduser(a.store))
    cfg = c.load_config()
    port = str(cfg.get('BRIDGE_PORT') or 8080)
    tcwd = os.path.join(c.data_home(), 'bridge')
    target = os.path.join(tcwd, 'store')
    problems = []

    # --- checks (nothing is changed yet) ---
    for n in DB_NAMES + ('.bridge-token',):
        if not os.path.isfile(os.path.join(src, n)):
            problems.append('%s has no %s - not a paired bridge store' % (src, n))
    if not problems and not c.store_paired(src):
        problems.append('%s/whatsapp.db holds no paired device' % src)
    for n in DB_NAMES:
        if os.path.exists(os.path.join(src, n + '-wal')):
            problems.append('%s uses WAL (%s-wal present) - not supported by this command' % (src, n))
    if os.path.realpath(target) == src or src.startswith(os.path.realpath(c.data_home()) + os.sep):
        problems.append('%s is already the plugin store' % src)
    if os.path.isdir(target) and any(os.path.exists(os.path.join(target, n)) for n in DB_NAMES + ('.bridge-token',)):
        problems.append('%s already holds a bridge store - refusing to overwrite it' % target)
    elif os.path.isdir(target) and os.listdir(target):
        problems.append('%s is not empty - move its contents away first' % target)
    if cfg.get('MODE') == 'managed' and os.path.realpath(cfg.get('STORE_DIR', '')) != src:
        problems.append('config.env already has MODE=managed with another store (%s)' % cfg.get('STORE_DIR'))
    bridges = find_running_bridges()
    on_src = [b for b in bridges if os.path.realpath(b[1]) == src]
    others = [b for b in bridges if os.path.realpath(b[1]) != src]
    if len(on_src) > 1:
        problems.append('several bridges run on %s: %s' % (src, [b[0] for b in on_src]))
    if others:
        problems.append('another bridge runs on a different store: %s' % ['pid %d %s' % (b[0], b[1]) for b in others])
    old = _proc_info(on_src[0][0]) if on_src else None
    if on_src and not old:
        problems.append('cannot read /proc of bridge pid %d' % on_src[0][0])
    if not on_src and c.port_open(port):
        problems.append('port %s is in use but no bridge on %s was found' % (port, src))
    need = _du(src)
    os.makedirs(c.data_home(), exist_ok=True)
    st = os.statvfs(c.data_home())
    if st.f_bavail * st.f_frsize < need * 1.2 + 100 * 2**20:
        problems.append('not enough free space in %s (need ~%d MB)' % (c.data_home(), need * 1.2 // 2**20))
    pdata = resolve_plugin_data(a.plugin_data)
    if not pdata:
        problems.append('unknown plugin data directory - pass --plugin-data "${CLAUDE_PLUGIN_DATA}"')

    out('migrate-store plan')
    out('  from (left untouched)  %s  (%d MB)' % (src, need // 2**20))
    out('  to                     %s' % target)
    out('  running bridge         %s' % ('pid %d, %s, cwd %s, log %s' % (old['pid'], ' '.join(old['argv']), old['cwd'],
                                                                          old['log']) if old else 'none'))
    out('  port                   %s' % port)
    out('  steps: build/check the plugin bridge and engine venv -> copy media and other files while the old bridge '
        'runs -> stop the old bridge (SIGTERM, wait for exit) -> copy messages.db and whatsapp.db with the SQLite '
        'backup API + integrity_check + row counts -> config.env MODE=managed -> start the plugin bridge (POINT OF '
        'NO RETURN) -> wait for "WhatsApp connected" -> restart the mux daemon')
    if problems:
        for p in problems:
            out('ERROR: ' + p)
        return 2
    if a.dry_run:
        out('dry run: checks passed, nothing changed')
        return 0
    if not a.yes:
        out('Nothing changed. Run again with --yes to migrate (or --dry-run to only check).')
        return 2

    # --- preparation (old bridge keeps running) ---
    py = setup_venv(pdata)
    binp = setup_bridge(pdata)
    if not py or not binp:
        out('ERROR: engine venv or bridge binary missing (see above); nothing changed.')
        return 1
    ts = time.strftime('%Y%m%d-%H%M%S')
    staging = os.path.join(tcwd, 'store.migrating-' + ts)
    cfg_backup = c.config_path() + '.before-migration-' + ts
    state = {'config_written': False}
    os.makedirs(tcwd, exist_ok=True)
    out('copying files (old bridge still running) ...')
    n = _sync_tree(src, staging)
    out('  %d files copied to %s' % (n, staging))

    # --- stop the old bridge ---
    if old:
        out('stopping the old bridge pid %d (SIGTERM) ...' % old['pid'])
        # Never log old['env']: the old bridge's environment can hold tokens of the shell that started it.
        c.log('ctl', 'migrate-store: SIGTERM old bridge', old['pid'],
              json.dumps({k: v for k, v in old.items() if k != 'env'}))
        os.kill(old['pid'], signal.SIGTERM)
        if not _wait_gone(old['pid'], port, 30):
            shutil.rmtree(staging, ignore_errors=True)
            out('ERROR: the old bridge (pid %d) did not exit within 30 s after SIGTERM. Nothing was switched '
                '(config.env unchanged, partial copy removed). Check with `whatsapp-ctl status` whether it still '
                'runs; once it has exited (or restart it the way you ran it before), run migrate-store again.'
                % old['pid'])
            return 1
        out('  old bridge stopped')

    def rollback(reason):
        out('ERROR: %s' % reason)
        out('ROLLBACK: the old store was not modified by the migration.')
        if state['config_written'] and os.path.exists(cfg_backup):
            shutil.copy2(cfg_backup, c.config_path())
            out('  config.env restored (copy kept: %s)' % cfg_backup)
        elif state['config_written']:
            os.remove(c.config_path())
            out('  config.env removed (there was none before)')
        for p in (staging, target):
            if os.path.isdir(p):
                failed = os.path.join(tcwd, 'store.failed-' + ts)
                os.rename(p, failed)
                out('  incomplete copy kept for inspection: %s' % failed)
                break
        if old:
            out('  old bridge restarted, pid %d' % _restart_old_bridge(old))
        cmd_reload(None, quiet=True, wait=10)
        return 1

    # --- copy the databases ---
    try:
        for n_db in DB_NAMES:
            if os.path.exists(os.path.join(src, n_db + '-journal')):
                return rollback('%s-journal present (the bridge did not close cleanly)' % n_db)
        n = _sync_tree(src, staging)
        out('  %d files changed since the first copy, synced' % n)
        for n_db in DB_NAMES:
            counts = _backup_db(os.path.join(src, n_db), os.path.join(staging, n_db))
            out('  %s copied (backup API), integrity ok, rows %s' % (n_db, counts))
        if os.path.isdir(target):
            os.rmdir(target)  # empty (checked above)
        os.rename(staging, target)
    except Exception as e:
        return rollback('copying the databases failed: %s' % e)

    # --- config ---
    if os.path.exists(c.config_path()):
        shutil.copy2(c.config_path(), cfg_backup)
    new = dict(cfg)
    new.update({'MODE': 'managed', 'BRIDGE_CWD': tcwd, 'STORE_DIR': target, 'BRIDGE_BIN': binp, 'VENV_PYTHON': py,
                'BRIDGE_PORT': port, 'API_URL': 'http://localhost:%s/api' % port, 'MIGRATED_FROM': src})
    c.save_config(new)
    state['config_written'] = True
    out('config.env: MODE=managed, STORE_DIR=%s (previous config: %s)' % (target, cfg_backup))

    # --- POINT OF NO RETURN: the plugin bridge starts on the copy ---
    out('starting the plugin bridge on the copied store (point of no return) ...')
    wdb = os.path.join(target, 'whatsapp.db')
    db_before = _file_state(wdb)
    try:
        log_offset = os.path.getsize(c.bridge_log_path())
    except OSError:
        log_offset = 0
    st = c.start_bridge(new, wait=30)
    out('  bridge: %s' % st)
    if not st.startswith(('started', 'running')):
        # The bridge connects to WhatsApp BEFORE it opens its port, so it may have used (and changed) the
        # copied identity and then exited. Going back to the old store is safe only if it did not.
        used = []
        if _file_state(wdb) != db_before or any(os.path.exists(wdb + s) for s in ('-journal', '-wal')):
            used.append('the copied whatsapp.db was modified')
        if _log_shows_connection(c.bridge_log_path(), log_offset):
            used.append('the bridge log shows a WhatsApp connection')
        if used:
            c.log('ctl', 'migrate-store: new bridge exited after using the copy (%s); no automatic rollback'
                  % '; '.join(used))
            out('ERROR: the plugin bridge exited (%s), but %s - it may have changed the linked-device keys, so '
                'going back to the old store automatically is NOT safe. Nothing was rolled back: config.env '
                'stays MODE=managed with the copied store, the old bridge stays stopped. Do NOT start the old '
                'bridge. Check %s, fix the cause and start the plugin bridge with `whatsapp-ctl start`.'
                % (st, ' and '.join(used), c.bridge_log_path()))
            cmd_reload(None, quiet=True, wait=30)  # the engine re-reads config.env (copied store) when it starts
            return 1
        return rollback('the plugin bridge did not start (%s); see %s' % (st, c.bridge_log_path()))
    ok = False
    for _ in range(60):
        if c.bridge_health(new)['ok']:
            ok = True
            break
        time.sleep(1)
    cmd_reload(None, quiet=True, wait=30)
    if not ok:
        out('WARNING: the plugin bridge runs but did not report "WhatsApp connected" within 60 s. Do NOT start the '
            'old bridge again. Check `whatsapp-ctl status` and `whatsapp-ctl logs`.')
        return 1
    out('DONE: the plugin manages the bridge now (WhatsApp connected).')
    stale = old_mcp_servers()
    if stale:
        out('NOTE: %d process(es) of a standalone whatsapp-mcp-server still run (pids %s), probably from Claude '
            'sessions started before the plugin. They read the OLD store and show outdated messages: close or '
            'restart those sessions.' % (len(stale), ' '.join(str(p) for p in stale)))
    out('The old store %s is now an OUTDATED copy: never run the old bridge on it again (two clients with one '
        'linked-device identity). Keep it as a backup or remove it later - the plugin does not need it.' % src)
    return 0


# ---- status / logs --------------------------------------------------------------------------------

def cmd_status(a):
    cfg = c.load_config()
    out('plugin version  %s (%s)' % (c.plugin_version(), c.PLUGIN_ROOT))
    out('config          %s%s' % (c.config_path(), '' if cfg else '  (missing - run setup)'))
    for k in ('MODE', 'STORE_DIR', 'API_URL', 'BRIDGE_BIN', 'VENV_PYTHON'):
        if cfg.get(k):
            out('  %-12s  %s' % (k, cfg[k]))
    probs = c.readiness(cfg)
    out('engine ready    %s' % ('yes' if not probs else 'NO: ' + '; '.join(probs)))
    if cfg:
        port = cfg.get('BRIDGE_PORT', '8080')
        out('bridge port     %s %s' % (port, 'listening' if c.port_open(port) else 'NOT listening'))
        h = c.bridge_health(cfg) if c.port_open(port) else {'ok': False}
        out('WhatsApp        %s' % ('connected' if h['ok'] else 'not connected'))
        if cfg.get('MODE') == 'managed':
            out('paired          %s' % ('yes' if c.store_paired(cfg.get('STORE_DIR', '')) else 'no'))
            st = (read(os.path.join(c.pairing_dir(cfg), 'status.txt')) or '').strip()
            if st:
                out('pairing status  %s' % st)
            if not c.port_open(port):
                bp = plugin_bridge_pids(cfg)
                if bp:
                    out('bridge process  running (pid %s) without its REST API port%s' % (
                        ' '.join(map(str, bp)), '' if c.store_paired(cfg.get('STORE_DIR', '')) else
                        ' (waiting for the pairing scan)'))
                if stuck_bridge_pids(cfg):
                    out('  -> hung after pairing (bridge built by plugin <= 0.2.1): receiving works, sending does '
                        'not. Fix: whatsapp-ctl start (restarts it, no re-pairing; with the user\'s consent)')
            pdata = resolve_plugin_data(None)
            if pdata:
                bs = bridge_state(cfg, pdata)
                if bs['outdated']:
                    out('bridge binary   OUTDATED: the running bridge (pid %s) uses %s, this plugin version needs %s'
                        ' (%s)' % (' '.join(str(p) for p, _b in bs['outdated']), bs['outdated'][0][1], bs['target'],
                                   'built' if bs['built'] else 'not built yet'))
                    if c.upgrade_in_progress():
                        out('  -> being upgraded right now (automatically; a few seconds without sending, no '
                            're-pairing)')
                    else:
                        out('  -> new features (e.g. group tools) need it. Fix: whatsapp-ctl upgrade-bridge (with '
                            'the user\'s consent; sending pauses for a few seconds, no re-pairing)')
                elif bs['running']:
                    out('bridge binary   up to date')
                up = c.read_upgrade_status()
                if up.get('state'):
                    out('last upgrade    %s %s (%s, %s, plugin %s)' % (
                        up['state'], (up.get('detail') or '').splitlines()[0][:160] if up.get('detail') else '',
                        time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(up.get('at') or 0)), up.get('how', '?'),
                        up.get('version')))
    if cfg.get('MODE', 'managed') == 'managed' and not os.path.isfile(cfg.get('BRIDGE_BIN') or ''):
        probs = bridge_build_problems()
        out('bridge build    %s' % ('tools present (Go, C compiler, C headers)' if not probs
                                    else 'MISSING (needed by setup):'))
        for p in probs:
            out('  - ' + p)
    out('AI signature    %s' % c.signature())
    try:
        with open(os.path.join(c.state_dir(), 'current.json')) as f:
            rec = json.load(f)
        out('current version %s (last session started %s)' % (
            rec.get('version'), time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(rec.get('started_at') or 0))))
    except (OSError, ValueError):
        pass
    pp = plugin_processes()
    if any(pp.values()):
        out('processes       ' + '  '.join('%s=%d' % (k, len(v)) for k, v in pp.items()))
        for pid in pp['daemon']:
            out('  daemon pid %d version %s' % (pid, daemon_version(pid)))
    out('state/logs      %s' % c.state_dir())
    return 0


def cmd_logs(a):
    n = a.lines
    for name in ('ctl', 'engine', 'mux', 'stub', 'bridge'):
        p = os.path.join(c.state_dir(), name + '.log')
        if os.path.isfile(p):
            out('==> %s <==' % p)
            with open(p, 'rb') as f:
                f.seek(0, 2)
                f.seek(max(0, f.tell() - 200 * n))
                lines = f.read().decode(errors='replace').splitlines()[-n:]
            out('\n'.join(lines))
    return 0


def main():
    p = argparse.ArgumentParser(prog='whatsapp-ctl', description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest='cmd', required=True)
    s = sub.add_parser('setup')
    s.add_argument('--plugin-data')
    g = s.add_mutually_exclusive_group()
    g.add_argument('--external-store')
    g.add_argument('--managed', action='store_true')
    s.add_argument('--port', type=int)
    s.add_argument('--no-build', action='store_true')
    s = sub.add_parser('pair')
    s.add_argument('--phone')
    s.add_argument('--png', action='store_true')
    s.add_argument('--no-wait', action='store_true')
    s.add_argument('--timeout', type=int, default=300)
    sub.add_parser('status')
    sub.add_parser('start')
    sub.add_parser('stop')
    s = sub.add_parser('upgrade-bridge')
    s.add_argument('--plugin-data')
    s = sub.add_parser('reload')
    s.add_argument('--force', action='store_true')
    s = sub.add_parser('migrate-store', formatter_class=argparse.RawDescriptionHelpFormatter,
                       description='Move a bridge store this plugin did not create into the plugin data directory '
                       '(~/.local/share/whatsapp-plugin/bridge/store) and switch to MODE=managed, without re-pairing.',
                       epilog=MIGRATE_HELP)
    s.add_argument('store', help='the old store directory (with messages.db, whatsapp.db, .bridge-token)')
    s.add_argument('--plugin-data')
    g = s.add_mutually_exclusive_group()
    g.add_argument('--dry-run', action='store_true', help='only check, change nothing')
    g.add_argument('--yes', action='store_true', help='do it')
    s = sub.add_parser('find-contact')
    s.add_argument('query')
    s.add_argument('--json', action='store_true')
    sub.add_parser('signature')
    s = sub.add_parser('logs')
    s.add_argument('lines', nargs='?', type=int, default=40)
    s = sub.add_parser('ensure-bridge')
    s.add_argument('--quiet', action='store_true')
    s.add_argument('--no-upgrade', action='store_true')
    a = p.parse_args()
    if os.name == 'nt':
        sys.exit('Native Windows is not supported - run Claude Code and this plugin inside WSL 2 (Ubuntu/Debian).')
    c.ensure_dirs()
    fn = {'setup': cmd_setup, 'pair': cmd_pair, 'status': cmd_status, 'start': cmd_start, 'stop': cmd_stop,
          'reload': cmd_reload, 'logs': cmd_logs, 'ensure-bridge': cmd_ensure, 'migrate-store': cmd_migrate_store,
          'find-contact': cmd_find_contact, 'signature': cmd_signature, 'upgrade-bridge': cmd_upgrade_bridge}[a.cmd]
    sys.exit(fn(a) or 0)


if __name__ == '__main__':
    main()
