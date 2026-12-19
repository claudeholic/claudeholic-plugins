#!/usr/bin/env python3
"""Stub sesji multipleksera MCP — SZABLON (tylko biblioteka standardowa Pythona >= 3.8, Linux).

To JEST serwer MCP, którego uruchamia Claude Code (przez wrapper z `exec`). Jeden na sesję, mały.
Rozmawia z Claude Code po stdio, a pracę przekazuje wspólnemu demonowi (mux_daemon.py) przez
gniazdo unixowe <state-dir>/mux.sock.

    mux_stub.py --state-dir DIR --version 1.2.3 --fingerprint F --daemon /ścieżka/mux_daemon.py \
                [--name nazwa] [--engine-cwd DIR] -- <komenda silnika...>

Sam, bez budzenia demona i silnika, odpowiada na:
- server/discover  -> błąd -32601 (serwer „starej ery”; Claude Code przechodzi na initialize),
- initialize       -> z init-cache.<odcisk>.json (zapisuje go demon po starcie silnika) albo ogólnie,
- ping             -> {},
- tools/list, prompts/list, resources/list, resources/templates/list -> z list-cache.<odcisk>.json;
  gdy go nie ma, pyta demona i zapisuje wynik. Osobny plik na odcisk (wersję): dwie wersje pluginu
  działające naraz nie nadpisują sobie cache i nie budzą silnika na zmianę.
Powiadomienia (np. notifications/cancelled) idą do demona tylko, gdy połączenie już jest —
powiadomienie nigdy nie uruchamia demona ani silnika.

Wersje (od 0.2.0 pluginu WhatsApp; poprawka do szablonu):
- przy starcie stub zapisuje <state-dir>/current.json = {wersja, czas startu, komenda demona}. Ostatnio
  uruchomiony stub (nowa sesja albo /reload-plugins po aktualizacji LUB cofnięciu wersji) wyznacza wersję
  bieżącą — nie „najwyższy numer”, więc cofnięcie wersji też działa;
- zaraz potem, jeśli demon już działa, stub łączy się z nim na chwilę i wysyła mux/hello z announce=true
  (nie uruchamia demona ani silnika) — demon innej wersji wie o zmianie od razu, nawet gdy nowa sesja
  jeszcze nie wywołała żadnego narzędzia;
- gdy stub musi uruchomić demona, bierze komendę z current.json (jeśli plik demona istnieje), nie swoją:
  stara sesja bez /reload-plugins uruchamia demona wersji bieżącej, a nie swojej.

Ponowienie „Unknown tool” (0.3.1): tuż po przełączeniu wersji stub nowej wersji może trafić jeszcze do demona
starej, który przekazuje wywołanie staremu silnikowi i dopiero potem ustępuje — narzędzie dodane w nowej wersji
dostaje wtedy „Unknown tool: X”. Gdy X jest na liście narzędzi tej wersji (list-cache), stub nie oddaje tego
błędu, tylko po chwili wysyła wywołanie jeszcze raz (do ~40 s łącznie; nowy demon startuje, gdy stary ustąpi).
To bezpieczne: nieznane narzędzie niczego nie wykonało.

Kończy się, gdy: stdin się zamknie (normalny koniec sesji), przyjdzie SIGINT/SIGTERM/SIGHUP
(Claude Code na Linuksie: SIGINT, po 100 ms SIGTERM, po kolejnych 400 ms SIGKILL), albo zmieni się
rodzic (sesja zginęła, a stdin trzyma ktoś inny). Gdy demon padnie, stub NIE kończy się — oddaje błąd
na żądania w locie i przy następnym żądaniu uruchamia demona od nowa (w sesji interaktywnej Claude
Code nie wznawia sam serwera stdio, który się zakończył).
"""
import argparse
import json
import os
import queue
import re
import signal
import socket
import subprocess
import sys
import threading
import time

LIST_METHODS = ('tools/list', 'prompts/list', 'resources/list', 'resources/templates/list')


def parse_args():
    argv = sys.argv[1:]
    if '--' not in argv:
        sys.exit('usage: mux_stub.py [opcje] -- <komenda silnika...>')
    i = argv.index('--')
    own, engine = argv[:i], argv[i + 1:]
    p = argparse.ArgumentParser()
    p.add_argument('--state-dir', required=True)
    p.add_argument('--version', required=True)
    p.add_argument('--fingerprint', required=True)
    p.add_argument('--daemon', required=True)
    p.add_argument('--name', default='mcp-mux')
    p.add_argument('--engine-cwd', default=None)
    p.add_argument('--python', default=sys.executable)
    a = p.parse_args(own)
    a.engine = engine
    return a


A = parse_args()
os.makedirs(A.state_dir, mode=0o700, exist_ok=True)
SOCK = os.path.join(A.state_dir, 'mux.sock')
FP = ''.join(ch if ch.isalnum() or ch in '.-_' else '_' for ch in A.fingerprint)
INIT_CACHE = os.path.join(A.state_dir, 'init-cache.%s.json' % FP)
LIST_CACHE = os.path.join(A.state_dir, 'list-cache.%s.json' % FP)
LOG = os.path.join(A.state_dir, 'stub.log')
RECORD = os.path.join(A.state_dir, 'current.json')
STARTED_AT = time.time()
OUT = sys.stdout.buffer
out_lock = threading.Lock()
client_init = {}


def log(*parts):
    try:
        if os.path.getsize(LOG) > 1024 * 1024:
            os.replace(LOG, LOG + '.1')
    except OSError:
        pass
    try:
        with open(LOG, 'a') as f:
            f.write('%s [stub %s:%d] %s\n' % (time.strftime('%Y-%m-%dT%H:%M:%S'), A.version, os.getpid(),
                                              ' '.join(str(p) for p in parts)))
    except OSError:
        pass


def send_out(msg):
    data = (json.dumps(msg, separators=(',', ':')) + '\n').encode()
    with out_lock:
        try:
            OUT.write(data)
            OUT.flush()
        except (BrokenPipeError, OSError):
            os._exit(0)


def reply(mid, result):
    send_out({'jsonrpc': '2.0', 'id': mid, 'result': result})


def reply_error(mid, code, text):
    send_out({'jsonrpc': '2.0', 'id': mid, 'error': {'code': code, 'message': text}})


def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def write_json(path, data):
    tmp = '%s.%d.tmp' % (path, os.getpid())
    try:
        with open(tmp, 'w') as f:
            json.dump(data, f)
        os.replace(tmp, path)  # atomowo: inna sesja nigdy nie przeczyta połowy pliku
    except OSError as e:
        log('cache write failed:', e)


def own_launch():
    cmd = [A.python, A.daemon, '--state-dir', A.state_dir, '--version', A.version,
           '--fingerprint', A.fingerprint]
    if A.engine_cwd:
        cmd += ['--engine-cwd', A.engine_cwd]
    return cmd + ['--'] + A.engine


def launch_ok(cmd):
    return (isinstance(cmd, list) and len(cmd) > 2 and all(isinstance(x, str) for x in cmd)
            and os.path.isfile(cmd[0]) and os.path.isfile(cmd[1]))


def announce():
    """Zapisz siebie jako wersję bieżącą i powiadom działającego demona. Nigdy nie uruchamia demona."""
    write_json(RECORD, {'version': A.version, 'started_at': STARTED_AT, 'pid': os.getpid(),
                        'launch': own_launch()})
    if not os.path.exists(SOCK):
        return
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(1)
    try:
        s.connect(SOCK)
        s.sendall((json.dumps({'jsonrpc': '2.0', 'method': 'mux/hello', 'params': {
            'version': A.version, 'started_at': STARTED_AT, 'announce': True}}) + '\n').encode())
    except OSError:
        pass
    finally:
        s.close()


def cached_list(method):
    c = read_json(LIST_CACHE)
    if c and c.get('fingerprint') == A.fingerprint:
        return (c.get('lists') or {}).get(method)
    return None


def save_list(method, result):
    c = read_json(LIST_CACHE)
    if not c or c.get('fingerprint') != A.fingerprint:
        c = {'fingerprint': A.fingerprint, 'lists': {}}
    c['lists'][method] = result
    write_json(LIST_CACHE, c)


RETRY_DELAYS = (1, 1, 2, 2, 3, 3, 4, 5, 5, 6, 8)  # ~40 s łącznie; pierwsze po 1 s: stary demon ustępuje po 0,5 s ciszy
retries = {}       # json(id) -> liczba ponowień „Unknown tool”
cancelled = set()  # json(id) anulowanych przez klienta w czasie oczekiwania na ponowienie
retry_lock = threading.Lock()


def own_tools():
    lst = cached_list('tools/list') or {}
    return {t.get('name') for t in lst.get('tools') or [] if isinstance(t, dict)}


def unknown_tool(msg, name):
    """True, gdy odpowiedź na tools/call mówi „Unknown tool: <name>” (FastMCP: wynik isError z takim tekstem)."""
    pat = re.compile(r'Unknown tool:?\s*[\'"]?%s\b' % re.escape(name))
    err = msg.get('error')
    if isinstance(err, dict) and pat.search(str(err.get('message', ''))):
        return True
    res = msg.get('result')
    if isinstance(res, dict) and res.get('isError'):
        return any(isinstance(c, dict) and pat.search(str(c.get('text', ''))) for c in res.get('content') or [])
    return False


def maybe_retry(req, resp):
    """Zaplanuj ponowienie tools/call po „Unknown tool” na narzędzie tej wersji. True = odpowiedź połknięta."""
    name = ((req.get('params') or {}).get('name')) if isinstance(req.get('params'), dict) else None
    if not name or not unknown_tool(resp, name) or name not in own_tools():
        return False
    key = json.dumps(req['id'])
    with retry_lock:
        n = retries.get(key, 0)
        if n >= len(RETRY_DELAYS):
            retries.pop(key, None)
            return False
        retries[key] = n + 1
    log('Unknown tool %s (version hand-over in progress?) - retry %d in %ss' % (name, n + 1, RETRY_DELAYS[n]))

    def again():
        with retry_lock:
            if key in cancelled:
                cancelled.discard(key)
                retries.pop(key, None)
                return
        work.put(req)
    t = threading.Timer(RETRY_DELAYS[n], again)
    t.daemon = True
    t.start()
    return True


class Link:
    """Połączenie z demonem. Odtwarzane przy następnym żądaniu, gdy demon padnie."""

    def __init__(self):
        self.sock = None
        self.lock = threading.Lock()
        self.wlock = threading.Lock()
        self.pending = {}   # json(id) -> (metoda, żądanie albo None)
        self.plock = threading.Lock()

    def _connect(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(2)
        try:
            s.connect(SOCK)
        except OSError:
            s.close()
            raise
        s.settimeout(None)
        self.sock = s
        hello = {'jsonrpc': '2.0', 'method': 'mux/hello',
                 'params': {'version': A.version, 'started_at': STARTED_AT, 'initialize': client_init}}
        s.sendall((json.dumps(hello) + '\n').encode())
        threading.Thread(target=self._reader, args=(s,), daemon=True).start()

    def _start_daemon(self):
        cmd = own_launch()
        rec = read_json(RECORD)
        if (isinstance(rec, dict) and rec.get('version') != A.version and launch_ok(rec.get('launch'))):
            cmd = rec['launch']  # wersja bieżąca (ostatnio uruchomiony stub), nie wersja tej sesji
            log('starting daemon of the current version', rec.get('version'))
        else:
            log('starting daemon')
        p = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True,
                             cwd=A.state_dir)
        threading.Thread(target=p.wait, daemon=True).start()  # bez zombie, gdy demon skończy się przed stubem

    def ensure(self):
        with self.lock:
            if self.sock is not None:
                return
            try:
                self._connect()
                return
            except OSError:
                pass
            self._start_daemon()
            deadline = time.time() + 10
            while time.time() < deadline:
                time.sleep(0.1)
                try:
                    self._connect()
                    return
                except OSError:
                    continue
            raise RuntimeError('mux daemon did not come up (see %s/mux.log)' % A.state_dir)

    def send(self, msg):
        s = self.sock
        if s is None:
            raise OSError('not connected')
        with self.wlock:
            s.sendall((json.dumps(msg, separators=(',', ':')) + '\n').encode())

    def _reader(self, s):
        f = s.makefile('rb')
        try:
            for line in f:
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if 'method' not in msg and 'id' in msg:
                    key = json.dumps(msg['id'])
                    with self.plock:
                        method, req = self.pending.pop(key, (None, None))
                    if method in LIST_METHODS and 'result' in msg:
                        save_list(method, msg['result'])
                    if method == 'tools/call' and req is not None and maybe_retry(req, msg):
                        continue
                    with retry_lock:
                        retries.pop(key, None)
                        cancelled.discard(key)
                send_out(msg)
        except OSError:
            pass
        with self.lock:
            if self.sock is s:
                self.sock = None
        try:
            s.close()
        except OSError:
            pass
        with self.plock:
            lost, self.pending = self.pending, {}
        for key in lost:
            reply_error(json.loads(key), -32603, 'mux daemon connection lost; retry the call')
        log('daemon connection closed')

    def forward_request(self, msg):
        try:
            self.ensure()
            with self.plock:
                self.pending[json.dumps(msg['id'])] = (msg.get('method'),
                                                       msg if msg.get('method') == 'tools/call' else None)
            self.send(msg)
        except (OSError, RuntimeError) as e:
            with self.plock:
                self.pending.pop(json.dumps(msg['id']), None)
            reply_error(msg['id'], -32603, 'request failed: %s' % e)

    def forward_notification(self, msg):
        if self.sock is None:
            return  # nie budzimy demona powiadomieniem
        try:
            self.send(msg)
        except OSError:
            pass

    def close(self):
        s = self.sock
        if s is not None:
            try:
                s.close()
            except OSError:
                pass


link = Link()
work = queue.Queue()


def worker():
    # Jedna kolejka: kolejność wiadomości do demona zostaje zachowana, a wątek stdin nie czeka na start demona.
    while True:
        msg = work.get()
        if 'id' in msg and 'method' in msg:
            link.forward_request(msg)
        else:
            link.forward_notification(msg)


def bye(*_):
    link.close()
    os._exit(0)


def handle(msg):
    global client_init
    method, mid = msg.get('method'), msg.get('id')
    if method is None:
        work.put(msg)  # odpowiedź klienta na żądanie serwera
        return
    if mid is None:
        if method == 'notifications/cancelled':
            key = json.dumps((msg.get('params') or {}).get('requestId'))
            with retry_lock:
                if key in retries:
                    cancelled.add(key)  # czeka na ponowienie: nie wysyłaj go już
        if method != 'notifications/initialized':
            work.put(msg)
        return
    if method == 'server/discover':
        reply_error(mid, -32601, 'Method not found')
        return
    if method == 'initialize':
        client_init = msg.get('params') or {}
        c = read_json(INIT_CACHE)
        if c and c.get('fingerprint') == A.fingerprint and c.get('result'):
            reply(mid, c['result'])
        else:
            reply(mid, {'protocolVersion': client_init.get('protocolVersion', '2025-06-18'),
                        'capabilities': {'tools': {'listChanged': True}},
                        'serverInfo': {'name': A.name, 'version': A.version}})
        return
    if method == 'ping':
        reply(mid, {})
        return
    if method in LIST_METHODS:
        cached = cached_list(method)
        if cached is not None:
            reply(mid, cached)
            return
    work.put(msg)


def watch_parent():
    parent = os.getppid()
    while True:
        time.sleep(30)
        if os.getppid() != parent:
            log('session process', parent, 'is gone, exiting')
            bye()


def main():
    for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, bye)
    threading.Thread(target=worker, daemon=True).start()
    threading.Thread(target=watch_parent, daemon=True).start()
    threading.Thread(target=announce, daemon=True).start()
    log('stub started')
    for line in sys.stdin.buffer:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            log('unparseable stdin:', line[:200])
            continue
        if isinstance(msg, dict):
            handle(msg)
    bye()  # EOF na stdin = koniec sesji


if __name__ == '__main__':
    main()
