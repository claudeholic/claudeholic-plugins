"""Shared helpers of the WhatsApp plugin (Python >= 3.8, standard library only, Linux incl. WSL 2).

Used by: whatsapp_ctl.py (user/agent command), engine_launcher.py (engine entry run by the mux daemon),
engine_main.py (the engine itself).

Locations (overridable for tests):
  data home  WAPLUGIN_HOME   ~/.local/share/whatsapp-plugin
             config.env, the bridge store of a plugin-managed bridge (bridge/store) - survives plugin uninstall,
             because a paired WhatsApp session and the message history cannot be recreated.
  state dir  WAPLUGIN_STATE  ~/.cache/whatsapp-plugin
             mux socket, locks, tool-list cache, logs (all with a size limit).
  plugin data  ${CLAUDE_PLUGIN_DATA} (passed explicitly): venv and built bridge binaries - recreatable,
             deleted by `claude plugin uninstall`.

config.env (KEY=VALUE per line, written by `whatsapp-ctl setup`):
  MODE=external|managed   external = a bridge this plugin did not start (never started/stopped by the plugin)
  STORE_DIR=...           bridge store with messages.db, whatsapp.db, .bridge-token
  API_URL=http://localhost:8080/api
  BRIDGE_PORT=8080
  BRIDGE_BIN=...          (managed) bridge executable
  BRIDGE_CWD=...          (managed) bridge working directory = parent of STORE_DIR (the bridge uses ./store)
  VENV_PYTHON=...         interpreter of the engine venv
"""
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

NAME = 'whatsapp-plugin'
LIB_DIR = os.path.dirname(os.path.abspath(__file__))
PLUGIN_ROOT = os.path.dirname(LIB_DIR)
SERVER_DIR = os.path.join(PLUGIN_ROOT, 'server')
BRIDGE_SRC = os.path.join(PLUGIN_ROOT, 'bridge')
LOG_MAX = 1024 * 1024
BRIDGE_LOG_MAX = 10 * 1024 * 1024


def data_home():
    return os.environ.get('WAPLUGIN_HOME') or os.path.join(os.path.expanduser('~'), '.local', 'share', NAME)


def state_dir():
    return os.environ.get('WAPLUGIN_STATE') or os.path.join(os.path.expanduser('~'), '.cache', NAME)


def is_wsl():
    if os.environ.get('WSL_DISTRO_NAME'):
        return True
    try:
        with open('/proc/version') as f:
            return 'microsoft' in f.read().lower()
    except OSError:
        return False


def config_path():
    return os.path.join(data_home(), 'config.env')


DEFAULT_SIGNATURE = 'Claude'


def signature_path():
    return os.path.join(state_dir(), 'signature')


def clean_signature(value):
    """The userConfig value as the MCP server received it; None when unset/unsubstituted/unusable."""
    v = (value or '').strip()
    if not v or v.startswith('${') or '\n' in v or len(v) > 64:
        return None
    return v


def signature():
    """Signature for messages sent by the AI: userConfig `ai_signature`, recorded by the session wrapper in
    <state>/signature (bin/whatsapp-mcp); 'Claude' when not set."""
    try:
        with open(signature_path(), encoding='utf-8') as f:
            return clean_signature(f.read()) or DEFAULT_SIGNATURE
    except OSError:
        return DEFAULT_SIGNATURE


def plugin_version():
    try:
        with open(os.path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json')) as f:
            return json.load(f).get('version', '0.0.0')
    except (OSError, ValueError):
        return '0.0.0'


def ensure_dirs():
    for d in (data_home(), state_dir()):
        os.makedirs(d, exist_ok=True)
        try:
            os.chmod(d, 0o700)
        except OSError:
            pass


def log(name, *parts):
    """Append to <state>/<name>.log with a 1 MB limit (rotated to .1)."""
    path = os.path.join(state_dir(), name + '.log')
    try:
        if os.path.getsize(path) > LOG_MAX:
            os.replace(path, path + '.1')
    except OSError:
        pass
    try:
        with open_private_append(path, 'a', encoding='utf-8') as f:
            f.write('%s [%s %d] %s\n' % (time.strftime('%Y-%m-%dT%H:%M:%S'), name, os.getpid(),
                                         ' '.join(str(p) for p in parts)))
    except OSError:
        pass


def open_private_append(path, mode='ab', **kw):
    """open(path, mode) for appending; a file created here gets mode 0600 (logs are private)."""
    return open(path, mode, opener=lambda p, flags: os.open(p, flags, 0o600), **kw)


# ---- config ---------------------------------------------------------------------------------------

def load_config():
    cfg = {}
    try:
        with open(config_path(), encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#') or '=' not in line:
                    continue
                k, v = line.split('=', 1)
                cfg[k.strip()] = v.strip()
    except OSError:
        pass
    return cfg


def save_config(cfg):
    ensure_dirs()
    order = ['MODE', 'STORE_DIR', 'API_URL', 'BRIDGE_PORT', 'BRIDGE_BIN', 'BRIDGE_CWD', 'VENV_PYTHON']
    lines = ['# WhatsApp plugin configuration - written by `whatsapp-ctl setup`, read at every start.']
    for k in order + sorted(k for k in cfg if k not in order):
        if cfg.get(k):
            if '\n' in cfg[k]:
                raise ValueError('newline in config value %s' % k)
            lines.append('%s=%s' % (k, cfg[k]))
    path = config_path()
    tmp = '%s.%d.tmp' % (path, os.getpid())
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write('\n'.join(lines) + '\n')
    os.replace(tmp, path)


def engine_env(cfg, base=None):
    """Environment for the original server (whatsapp.py reads these at import time)."""
    env = dict(os.environ if base is None else base)
    store = cfg.get('STORE_DIR', '')
    env['WHATSAPP_DB_PATH'] = os.path.join(store, 'messages.db')
    env['WHATSMEOW_DB_PATH'] = os.path.join(store, 'whatsapp.db')
    env['WHATSAPP_API_URL'] = cfg.get('API_URL') or 'http://localhost:%s/api' % cfg.get('BRIDGE_PORT', '8080')
    env['WHATSAPP_MCP_TRANSPORT'] = 'stdio'
    env['PYTHONUNBUFFERED'] = '1'
    return env


def readiness(cfg=None):
    """List of problems that keep the engine from running; empty = ready."""
    cfg = load_config() if cfg is None else cfg
    problems = []
    if not cfg:
        problems.append('plugin not set up (no %s)' % config_path())
        return problems
    vp = cfg.get('VENV_PYTHON', '')
    if not vp or not os.path.isfile(vp):
        problems.append('engine Python environment missing (%s)' % (vp or 'VENV_PYTHON not set'))
    store = cfg.get('STORE_DIR', '')
    if not store or not os.path.isdir(store):
        problems.append('bridge store directory missing (%s)' % (store or 'STORE_DIR not set'))
    elif not os.path.isfile(os.path.join(store, 'messages.db')):
        # Checked so the engine does not create an empty messages.db (sqlite3.connect creates files).
        problems.append('WhatsApp not paired yet - the bridge has not created %s/messages.db '
                        '(run: whatsapp-ctl pair)' % store)
    elif store_unpaired_for_sure(store):
        problems.append('WhatsApp not paired yet - no linked device in %s/whatsapp.db '
                        '(run: whatsapp-ctl pair)' % store)
    return problems


def store_unpaired_for_sure(store_dir):
    """True only when whatsapp.db was read and holds no device. Any read error (e.g. a locked database)
    gives False, so a busy paired store never blocks the engine."""
    db = os.path.join(store_dir, 'whatsapp.db')
    if not os.path.isfile(db):
        return True
    try:
        import sqlite3
        con = sqlite3.connect('file:%s?mode=ro' % db, uri=True, timeout=2)
        try:
            return con.execute('SELECT COUNT(*) FROM whatsmeow_device').fetchone()[0] == 0
        finally:
            con.close()
    except Exception:
        return False


# ---- bridge state (never wakes or starts anything) -----------------------------------------------

def port_open(port, timeout=0.5):
    try:
        with socket.create_connection(('127.0.0.1', int(port)), timeout=timeout):
            return True
    except (OSError, ValueError):
        return False


def bridge_token(cfg):
    env = os.environ.get('WHATSAPP_BRIDGE_TOKEN', '').strip()
    if env:
        return env
    try:
        with open(os.path.join(cfg.get('STORE_DIR', ''), '.bridge-token'), encoding='utf-8') as f:
            return f.read().strip() or None
    except OSError:
        return None


def bridge_health(cfg, timeout=2):
    """GET /api/health. Returns dict with 'ok' (bridge connected to WhatsApp) and details."""
    url = (cfg.get('API_URL') or 'http://localhost:%s/api' % cfg.get('BRIDGE_PORT', '8080')).rstrip('/') + '/health'
    req = urllib.request.Request(url)
    tok = bridge_token(cfg)
    if tok:
        req.add_header('Authorization', 'Bearer ' + tok)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = json.loads(r.read().decode() or '{}')
            return {'ok': bool(body.get('connected')), 'http': r.status, 'body': body}
    except urllib.error.HTTPError as e:
        try:
            body = json.loads(e.read().decode() or '{}')
        except ValueError:
            body = {}
        return {'ok': False, 'http': e.code, 'body': body}
    except (OSError, ValueError) as e:
        return {'ok': False, 'http': None, 'error': str(e)}


def store_paired(store_dir):
    """True when whatsapp.db holds a device (read-only; never writes the database)."""
    db = os.path.join(store_dir, 'whatsapp.db')
    if not os.path.isfile(db):
        return False
    try:
        import sqlite3
        uri = 'file:%s?mode=ro' % db
        con = sqlite3.connect(uri, uri=True, timeout=2)
        try:
            n = con.execute('SELECT COUNT(*) FROM whatsmeow_device').fetchone()[0]
        finally:
            con.close()
        return n > 0
    except Exception:
        return False


def pairing_dir(cfg):
    return os.path.join(cfg.get('BRIDGE_CWD', ''), 'pairing')


def wait_port(port, timeout):
    """Wait until 127.0.0.1:port accepts connections; True when it does within `timeout` seconds."""
    deadline = time.time() + timeout
    while True:
        if port_open(port):
            return True
        if time.time() >= deadline:
            return False
        time.sleep(0.25)


# ---- planned bridge restart (switch to a rebuilt bridge binary, 0.3.1) ------------------------------
# While whatsapp_ctl.py switches the plugin-managed bridge to a new binary, its REST port is closed for a few
# seconds. The marker tells the engine (engine_main.py) that this is planned: a bridge call that gets
# "connection refused" (nothing was sent) waits for the port and is repeated instead of failing.

def bridge_restart_marker():
    return os.path.join(state_dir(), 'bridge-restart')


def mark_bridge_restart(seconds):
    try:
        with open(bridge_restart_marker(), 'w') as f:
            f.write('%d\n' % int(time.time() + seconds))
    except OSError:
        pass


def clear_bridge_restart():
    try:
        os.remove(bridge_restart_marker())
    except OSError:
        pass


def bridge_restarting():
    """True while a planned bridge restart is in progress (marker present and not expired)."""
    try:
        with open(bridge_restart_marker()) as f:
            return time.time() < int(f.read().strip() or 0)
    except (OSError, ValueError):
        return False


def upgrade_status_path():
    return os.path.join(state_dir(), 'bridge-upgrade.json')


def read_upgrade_status():
    """Last state of the bridge upgrade ({'state', 'detail', 'at', ...}) or {}."""
    try:
        with open(upgrade_status_path(), encoding='utf-8') as f:
            st = json.load(f)
        return st if isinstance(st, dict) else {}
    except (OSError, ValueError):
        return {}


def write_upgrade_status(state, detail='', **extra):
    data = dict(extra, state=state, detail=detail, at=time.time(), version=plugin_version())
    path = upgrade_status_path()
    tmp = '%s.%d.tmp' % (path, os.getpid())
    try:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(data, f)
        os.replace(tmp, path)
    except OSError:
        pass


def upgrade_lock_path():
    return os.path.join(state_dir(), 'bridge-upgrade.lock')


def upgrade_in_progress():
    """True while a bridge upgrade (build or switch, automatic or `whatsapp-ctl upgrade-bridge`) runs: its
    process holds <state>/bridge-upgrade.lock (released by the kernel when it dies, so never stale)."""
    probe = Lock(upgrade_lock_path())
    if probe.acquire():
        probe.release()
        return False
    return True


# ---- bridge singleton start (managed mode only) ---------------------------------------------------

class Lock:
    """Non-blocking exclusive flock on a file. Released when the last holder of the descriptor dies."""

    def __init__(self, path):
        self.path = path
        self.f = None

    def acquire(self):
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        f = open(self.path, 'a+')
        try:
            import fcntl
            fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            f.close()
            return False
        self.f = f
        return True

    def fileno(self):
        return self.f.fileno()

    def release(self):
        if self.f is not None:
            try:
                self.f.close()
            except OSError:
                pass
            self.f = None


def rotate_bridge_log(path):
    """Copy-truncate: the bridge keeps its O_APPEND descriptor, so truncating in place is safe."""
    try:
        if os.path.getsize(path) <= BRIDGE_LOG_MAX:
            return
        with open(path, 'rb') as src, open(path + '.1', 'wb') as dst:
            while True:
                chunk = src.read(1 << 20)
                if not chunk:
                    break
                dst.write(chunk)
        with open(path, 'r+b') as f:
            f.truncate(0)
    except OSError:
        pass


def bridge_log_path():
    return os.path.join(state_dir(), 'bridge.log')


def start_bridge(cfg, extra_args=(), allow_unpaired=False, wait=0.0):
    """Start the plugin-managed bridge as a detached singleton.

    Returns a short status string. Never touches an external bridge. <state>/bridge.lock is flock'ed and
    the descriptor is inherited by the bridge, so the lock lives exactly as long as the bridge (singleton
    without a PID file; skill rule R6).
    """
    if cfg.get('MODE') != 'managed':
        return 'not-managed'
    port = cfg.get('BRIDGE_PORT', '8080')
    if port_open(port):
        return 'running'
    store = cfg.get('STORE_DIR', '')
    if not allow_unpaired and not store_paired(store):
        return 'not-paired'
    binp = cfg.get('BRIDGE_BIN', '')
    cwd = cfg.get('BRIDGE_CWD', '')
    if not binp or not os.path.isfile(binp):
        return 'no-binary'
    lock = Lock(os.path.join(state_dir(), 'bridge.lock'))
    if not lock.acquire():
        return 'already-starting-or-running'
    try:
        if port_open(port):
            return 'running'
        os.makedirs(os.path.join(cwd, 'store'), exist_ok=True)
        logp = bridge_log_path()
        rotate_bridge_log(logp)
        env = dict(os.environ)
        env['WHATSAPP_BRIDGE_PORT'] = str(port)
        args = [binp] + list(extra_args)
        with open_private_append(logp) as out:
            p = subprocess.Popen(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=out,
                                 start_new_session=True, close_fds=True, pass_fds=(lock.fileno(),))
        log('ctl', 'started bridge pid', p.pid, 'args', ' '.join(args[1:]))
        deadline = time.time() + wait
        while time.time() < deadline and p.poll() is None and not port_open(port):
            time.sleep(0.5)
        if p.poll() is not None:
            return 'exited (code %s), see %s' % (p.returncode, logp)
        return 'started pid %d' % p.pid
    finally:
        lock.release()


def spawn_detached_helper(argv, logname='ctl'):
    """Run a short helper (e.g. `whatsapp_ctl.py ensure-bridge`) without tying it to the caller."""
    logp = os.path.join(state_dir(), logname + '.log')
    try:
        out = open_private_append(logp)
    except OSError:
        out = subprocess.DEVNULL
    try:
        # Double fork: the caller may exec() right after this (engine_launcher), and a direct child
        # would stay a zombie under the new program, which never reaps it.
        pid = os.fork()
        if pid == 0:
            try:
                subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=out, stderr=out, cwd=state_dir(),
                                 start_new_session=True, close_fds=True)
            finally:
                os._exit(0)
        os.waitpid(pid, 0)
    finally:
        if out is not subprocess.DEVNULL:
            out.close()


# ---- not-ready MCP server (stdlib) -----------------------------------------------------------------

def bundled_lists():
    try:
        with open(os.path.join(SERVER_DIR, 'mcp-lists.json'), encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def serve_not_ready(problems, how_to_fix):
    """Minimal MCP server over stdio: same tool list, every call returns setup instructions."""
    lists = bundled_lists()
    text = ('WhatsApp plugin is not ready: %s. %s' % ('; '.join(problems), how_to_fix))

    def send(msg):
        sys.stdout.write(json.dumps(msg) + '\n')
        sys.stdout.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        mid, method = msg.get('id'), msg.get('method')
        if mid is None or method is None:
            continue
        if method == 'initialize':
            res = dict(lists.get('initialize') or {})
            res['protocolVersion'] = (msg.get('params') or {}).get('protocolVersion', '2025-06-18')
            res.setdefault('capabilities', {'tools': {'listChanged': False}})
            res.setdefault('serverInfo', {'name': 'whatsapp', 'version': plugin_version()})
            send({'jsonrpc': '2.0', 'id': mid, 'result': res})
        elif method == 'ping':
            send({'jsonrpc': '2.0', 'id': mid, 'result': {}})
        elif method in lists:
            send({'jsonrpc': '2.0', 'id': mid, 'result': lists[method]})
        elif method == 'tools/call':
            if not readiness():
                # Setup/pairing finished while this stub was running: answer once and exit, so the mux
                # daemon starts the real engine for the next call.
                send({'jsonrpc': '2.0', 'id': mid, 'result': {'isError': True, 'content': [{
                    'type': 'text', 'text': 'WhatsApp plugin has just become ready - repeat the call once.'}]}})
                return
            send({'jsonrpc': '2.0', 'id': mid, 'result': {
                'content': [{'type': 'text', 'text': text}], 'isError': True}})
        else:
            send({'jsonrpc': '2.0', 'id': mid, 'error': {'code': -32601, 'message': 'Method not found'}})
