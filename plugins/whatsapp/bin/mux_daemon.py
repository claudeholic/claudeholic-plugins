#!/usr/bin/env python3
"""Wspólny demon multipleksera MCP — SZABLON (tylko biblioteka standardowa Pythona >= 3.8, Linux).

Jeden na użytkownika. Słucha na gnieździe unixowym <state-dir>/mux.sock, przyjmuje połączenia od
stubów (po jednym na sesję Claude Code, zob. mux_stub.py) i trzyma JEDEN proces silnika — dowolnego
serwera MCP mówiącego po stdio (JSON-RPC, jedna wiadomość na linię).

Uruchamia go stub (odczepiony, start_new_session), nie sesja wprost:
    mux_daemon.py --state-dir DIR --version 1.2.3 --fingerprint F [--engine-cwd DIR] -- <komenda silnika...>

Co robi i dlaczego (szczegóły: references/techniki.md w skillu):
- singleton przez flock na <state-dir>/daemon.lock — blokada znika razem z procesem, więc nie ma
  martwych plików PID ani wyścigu „dwa demony usuwają sobie nawzajem gniazdo”;
- silnik startuje leniwie, przy pierwszym żądaniu, które naprawdę go potrzebuje;
- id żądań przepisywane na globalne, odpowiedź wraca do właściwego stuba z jego id;
  notifications/cancelled i progressToken też są przepisywane;
- powiadomienia od klientów NIGDY nie uruchamiają silnika;
- żądania silnika do klienta (sampling, roots, elicitation) dostają błąd -32601 — demon nie wie,
  której sesji dotyczą; ping dostaje pustą odpowiedź;
- silnik usypiany po --idle-ms bez pracy (tylko metody spoza PASSIVE liczą się jako praca),
  nigdy z żądaniem w locie; żądanie wiszące dłużej niż --max-request-ms jest anulowane;
- demon kończy się sam, gdy nie ma żadnego stuba i silnik śpi od --daemon-idle-ms;
- przejęcie wersji (poprawka 0.2.0 pluginu WhatsApp): demon ustępuje wersji BIEŻĄCEJ = wersji ostatnio
  uruchomionego stuba (<state-dir>/current.json, zapisywany przez stub przy starcie; dla starszych stubów,
  które go nie piszą — czas startu procesu stuba z SO_PEERCRED + /proc). Działa w obie strony (aktualizacja
  i cofnięcie wersji). Ustępuje, gdy nic nie jest w toku — nie czeka na uśpienie silnika (dawniej do 2 h):
  zatrzymuje silnik i kończy się; następne żądanie uruchamia demona wersji bieżącej (stub bierze jego
  komendę z current.json). Sprawdza przy każdym mux/hello (stub nowej sesji ogłasza się zaraz po starcie,
  także bez wywołań narzędzi) i co tik zegara;
- silnik zatrzymywany zamknięciem stdin + SIGTERM, SIGKILL dopiero po 5 s (gdy silnik ignoruje oba);
- log z prostą rotacją (rozmiar > 1 MB -> .1).

Ograniczenia szablonu: silnik widzi jednego klienta z capabilities {} (bez roots/sampling); stan
silnika (np. „wybrana strona”) jest wspólny dla wszystkich sesji; obsługiwany tylko silnik
z handshake'iem initialize (serwery MCP sprzed wersji protokołu 2026-07-28 i dwuerowe).
"""
import argparse
import asyncio
import fcntl
import json
import os
import signal
import socket
import struct
import sys
import time

PASSIVE = {
    'initialize', 'ping', 'server/discover',
    'tools/list', 'prompts/list', 'resources/list', 'resources/templates/list',
}
LINE_LIMIT = 64 * 1024 * 1024  # domyślny limit linii asyncio to 64 KiB — za mało na obrazki base64
LOG_MAX = 1024 * 1024


def parse_args():
    argv = sys.argv[1:]
    if '--' not in argv:
        sys.exit('usage: mux_daemon.py [opcje] -- <komenda silnika...>')
    i = argv.index('--')
    own, engine = argv[:i], argv[i + 1:]
    p = argparse.ArgumentParser()
    p.add_argument('--state-dir', required=True)
    p.add_argument('--version', required=True)
    p.add_argument('--fingerprint', required=True)
    p.add_argument('--engine-cwd', default=None)
    p.add_argument('--idle-ms', type=int, default=int(os.environ.get('MUX_ENGINE_IDLE_MS', '7200000')))
    p.add_argument('--daemon-idle-ms', type=int, default=int(os.environ.get('MUX_DAEMON_IDLE_MS', '600000')))
    p.add_argument('--max-request-ms', type=int, default=int(os.environ.get('MUX_MAX_REQUEST_MS', '3600000')))
    a = p.parse_args(own)
    if not engine:
        sys.exit('brak komendy silnika po --')
    a.engine = engine
    return a


def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def proc_start_time(pid):
    """Czas startu procesu (epoch) z /proc — Linux; None gdzie indziej."""
    try:
        with open('/proc/%d/stat' % pid) as f:
            fields = f.read().rsplit(')', 1)[1].split()
        ticks = int(fields[19])  # pole 22 stat; po ')' indeks 19
        with open('/proc/stat') as f:
            btime = next(int(l.split()[1]) for l in f if l.startswith('btime '))
        return btime + ticks / os.sysconf('SC_CLK_TCK')
    except (OSError, ValueError, IndexError, StopIteration):
        return None


def peer_pid(writer):
    sock = writer.get_extra_info('socket')
    so = getattr(socket, 'SO_PEERCRED', None)
    if sock is None or so is None:
        return None
    try:
        pid, _uid, _gid = struct.unpack('3i', sock.getsockopt(socket.SOL_SOCKET, so, struct.calcsize('3i')))
        return pid
    except OSError:
        return None


def vtuple(v):
    out = []
    for part in str(v).split('.')[:3]:
        try:
            out.append(int(part))
        except ValueError:
            out.append(0)
    return tuple(out + [0] * (3 - len(out)))


class Mux:
    def __init__(self, a):
        self.a = a
        self.dir = a.state_dir
        self.sock_path = os.path.join(self.dir, 'mux.sock')
        fp = ''.join(ch if ch.isalnum() or ch in '.-_' else '_' for ch in a.fingerprint)
        self.init_cache = os.path.join(self.dir, 'init-cache.%s.json' % fp)
        self.list_cache = os.path.join(self.dir, 'list-cache.%s.json' % fp)
        self.log_path = os.path.join(self.dir, 'mux.log')
        self.stubs = {}            # sid -> StreamWriter
        self.peers = {}            # sid -> pid procesu stuba (SO_PEERCRED) albo None
        self.stub_seq = 0
        self.req_seq = 0
        self.engine = None         # asyncio.subprocess.Process
        self.engine_task = None    # Task uruchamiania + handshake
        self.internal = {}         # id wewnętrznych żądań demona -> Future
        self.pending = {}          # gid -> (sid, orig_id, t0)
        self.by_orig = {}          # (sid, json(orig_id)) -> gid
        self.progress = {}         # gtoken -> (sid, orig_token, gid)
        self.client_init = {}      # params initialize ostatniego stuba (z mux/hello)
        self.last_work = time.time()
        self.no_stubs_since = time.time()
        self.record_path = os.path.join(self.dir, 'current.json')
        self.legacy = None         # (czas startu, wersja) najmłodszego stuba bez started_at (starsze wersje)
        self.yield_to = None       # wersja, której ustępujemy, gdy nic nie będzie w toku
        self.forwarding = 0        # żądania przyjęte, a jeszcze nie przekazane silnikowi
        self.last_stub_msg = 0.0   # czas ostatniej wiadomości od stuba (żądanie może być jeszcze w gnieździe)
        self.server = None

    # ---- log -------------------------------------------------------------
    def log(self, *parts):
        try:
            if os.path.getsize(self.log_path) > LOG_MAX:
                os.replace(self.log_path, self.log_path + '.1')
        except OSError:
            pass
        line = '%s [mux-daemon %s:%d] %s\n' % (
            time.strftime('%Y-%m-%dT%H:%M:%S'), self.a.version, os.getpid(), ' '.join(str(p) for p in parts))
        try:
            with open(self.log_path, 'a') as f:
                f.write(line)
        except OSError:
            pass

    # ---- zapis -----------------------------------------------------------
    @staticmethod
    def encode(msg):
        return (json.dumps(msg, separators=(',', ':')) + '\n').encode()

    def to_stub(self, sid, msg):
        w = self.stubs.get(sid)
        if w is None or w.is_closing():
            return
        try:
            w.write(self.encode(msg))
        except Exception:
            pass

    def to_engine(self, msg):
        e = self.engine
        if e is None or e.stdin is None or e.stdin.is_closing():
            return False
        try:
            e.stdin.write(self.encode(msg))
            return True
        except Exception:
            return False

    def error_to_stub(self, sid, orig_id, text, code=-32603):
        self.to_stub(sid, {'jsonrpc': '2.0', 'id': orig_id, 'error': {'code': code, 'message': text}})

    # ---- silnik ----------------------------------------------------------
    async def ensure_engine(self):
        if self.engine_task is None:
            self.engine_task = asyncio.ensure_future(self._start_engine())
        await asyncio.shield(self.engine_task)

    async def _start_engine(self):
        err_path = os.path.join(self.dir, 'engine.log')
        try:
            if os.path.getsize(err_path) > 5 * LOG_MAX:
                os.replace(err_path, err_path + '.1')
        except OSError:
            pass
        self.log('starting engine:', ' '.join(self.a.engine))
        try:
            with open(err_path, 'ab') as err:
                proc = await asyncio.create_subprocess_exec(
                    *self.a.engine, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                    stderr=err, cwd=self.a.engine_cwd or self.dir, limit=LINE_LIMIT)
        except OSError as e:
            # Np. katalog starej wersji pluginu już usunięty. Demon nie ma czego pilnować — kończy się,
            # a następny stub uruchomi demona ze swojej (aktualnej) wersji.
            self.log('engine spawn failed:', e, '- exiting so a current stub can start a fresh daemon')
            self.engine_task = None
            asyncio.get_running_loop().call_later(0.5, self.shutdown)
            raise RuntimeError('engine spawn failed: %s' % e)
        self.engine = proc
        asyncio.ensure_future(self._read_engine(proc))
        asyncio.ensure_future(self._wait_engine(proc))
        init_id = '__mux_init_%d' % time.time_ns()
        fut = asyncio.get_running_loop().create_future()
        self.internal[init_id] = fut
        params = dict(self.client_init or {})
        params.setdefault('protocolVersion', '2025-06-18')
        params['capabilities'] = {}  # demon nie przekaże silnikowi roots/sampling konkretnej sesji
        params['clientInfo'] = {'name': 'mcp-mux', 'version': self.a.version}
        self.to_engine({'jsonrpc': '2.0', 'id': init_id, 'method': 'initialize', 'params': params})
        try:
            res = await asyncio.wait_for(fut, 60)
        except Exception as e:
            self.internal.pop(init_id, None)
            self.log('engine initialize failed:', repr(e))
            self._kill(proc)
            if self.engine is proc:
                self.engine = None
            self.engine_task = None
            raise RuntimeError('engine initialize failed')
        if 'error' in res:
            self.log('engine initialize error:', json.dumps(res['error']))
            self._kill(proc)
            if self.engine is proc:
                self.engine = None
            self.engine_task = None
            raise RuntimeError('engine initialize error: %s' % res['error'].get('message'))
        self.to_engine({'jsonrpc': '2.0', 'method': 'notifications/initialized'})
        self._save_init_cache(res.get('result') or {})
        self.log('engine ready, pid', proc.pid)

    def _save_init_cache(self, result):
        path = self.init_cache
        tmp = '%s.%d.tmp' % (path, os.getpid())
        try:
            with open(tmp, 'w') as f:
                json.dump({'fingerprint': self.a.fingerprint, 'result': result}, f)
            os.replace(tmp, path)
        except OSError as e:
            self.log('init cache write failed:', e)

    def _kill(self, proc):
        try:
            if proc.stdin is not None and not proc.stdin.is_closing():
                proc.stdin.close()  # EOF: serwer stdio kończy się sam
        except Exception:
            pass
        try:
            proc.terminate()
        except ProcessLookupError:
            return

        def hard():
            if proc.returncode is None:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
        asyncio.get_running_loop().call_later(5, hard)

    async def _wait_engine(self, proc):
        code = await proc.wait()
        self.log('engine exited, code', code)
        if self.engine is not proc:
            return  # stary silnik po uśpieniu — stan już wyczyszczony, nie ruszaj nowego
        self.engine = None
        self.engine_task = None
        for gid, (sid, orig, _t) in list(self.pending.items()):
            self.error_to_stub(sid, orig, 'engine process exited')
        self.pending.clear()
        self.by_orig.clear()
        self.progress.clear()
        for fut in self.internal.values():
            if not fut.done():
                fut.set_result({'error': {'code': -32603, 'message': 'engine exited'}})
        self.internal.clear()

    async def _read_engine(self, proc):
        while True:
            try:
                line = await proc.stdout.readline()
            except (ValueError, asyncio.LimitOverrunError) as e:
                self.log('engine line too long, dropped:', e)
                continue
            if not line:
                return
            if proc is not self.engine:
                continue  # wyjście silnika, który już został zastąpiony
            try:
                msg = json.loads(line)
            except ValueError:
                self.log('engine wrote non-JSON to stdout (bug in engine):', line[:200])
                continue
            self._from_engine(msg)

    def _from_engine(self, msg):
        method, mid = msg.get('method'), msg.get('id')
        if method is not None and mid is not None:
            # Żądanie serwera do klienta. Demon nie wie, której sesji dotyczy.
            if method == 'ping':
                self.to_engine({'jsonrpc': '2.0', 'id': mid, 'result': {}})
            else:
                self.to_engine({'jsonrpc': '2.0', 'id': mid,
                                'error': {'code': -32601, 'message': 'not supported through mcp-mux: ' + method}})
            return
        if method is not None:
            if method == 'notifications/progress':
                tok = (msg.get('params') or {}).get('progressToken')
                hit = self.progress.get(tok)
                if hit:
                    sid, orig_tok, _gid = hit
                    m = json.loads(json.dumps(msg))
                    m['params']['progressToken'] = orig_tok
                    self.to_stub(sid, m)
                return
            if method == 'notifications/message':
                self.log('engine log:', json.dumps(msg.get('params'))[:500])
                return
            if method.endswith('/list_changed'):
                try:
                    os.unlink(self.list_cache)
                except OSError:
                    pass
            for sid in list(self.stubs):
                self.to_stub(sid, msg)
            return
        if mid in self.internal:
            fut = self.internal.pop(mid)
            if not fut.done():
                fut.set_result(msg)
            return
        hit = self.pending.pop(mid, None)
        if hit is None:
            self.log('response for unknown or cancelled request:', json.dumps(mid))
            return
        sid, orig, _t = hit
        self.by_orig.pop((sid, json.dumps(orig)), None)
        for tok in [t for t, v in self.progress.items() if v[2] == mid]:
            del self.progress[tok]
        out = dict(msg)
        out['id'] = orig
        self.to_stub(sid, out)
        if self.yield_to and not self.pending:
            asyncio.get_running_loop().call_soon(self.maybe_yield)

    # ---- stuby -----------------------------------------------------------
    async def handle_stub(self, reader, writer):
        self.stub_seq += 1
        sid = self.stub_seq
        self.stubs[sid] = writer
        self.peers[sid] = peer_pid(writer)
        self.log('stub', sid, 'connected')
        try:
            while True:
                try:
                    line = await reader.readline()
                except (ValueError, asyncio.LimitOverrunError):
                    self.log('stub', sid, 'line too long, dropped')
                    continue
                if not line:
                    break
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                self._from_stub(sid, msg)
        except ConnectionError:
            pass
        finally:
            self.stubs.pop(sid, None)
            self.peers.pop(sid, None)
            for gid, (s, orig, _t) in list(self.pending.items()):
                if s == sid:
                    del self.pending[gid]
                    self.to_engine({'jsonrpc': '2.0', 'method': 'notifications/cancelled',
                                    'params': {'requestId': gid, 'reason': 'session gone'}})
            self.by_orig = {k: v for k, v in self.by_orig.items() if k[0] != sid}
            self.progress = {k: v for k, v in self.progress.items() if v[0] != sid}
            if not self.stubs:
                self.no_stubs_since = time.time()
            self.log('stub', sid, 'disconnected')
            try:
                writer.close()
            except Exception:
                pass

    def _from_stub(self, sid, msg):
        self.last_stub_msg = time.time()
        method, mid = msg.get('method'), msg.get('id')
        if method == 'mux/hello':
            p = msg.get('params') or {}
            if p.get('initialize'):
                self.client_init = p['initialize']
            v = p.get('version')
            if v and 'started_at' not in p and v != self.a.version:
                # Stub sprzed 0.2.0: nie zapisuje current.json — czas startu bierzemy z procesu.
                pid = self.peers.get(sid)
                t = proc_start_time(pid) if pid else None
                if t is None:
                    t = time.time() if vtuple(v) > vtuple(self.a.version) else 0.0
                if self.legacy is None or t > self.legacy[0]:
                    self.legacy = (t, v)
            if self.check_version() and p.get('announce'):
                # Tylko ogłoszenie nowej sesji (stub zaraz się rozłącza). Zwykłe hello poprzedza żądanie
                # tego stuba — ustąpimy po jego obsłużeniu (_forward), inaczej żądanie by przepadło.
                asyncio.get_running_loop().call_soon(self.maybe_yield)
            return
        if method == 'mux/yield':
            self.yield_to = 'reload'
            self.log('asked to restart (whatsapp-ctl reload); will exit when nothing is in progress')
            self.maybe_yield()
            return
        if method is None:
            return  # odpowiedź klienta na żądanie serwera — nie przekazujemy takich żądań
        if mid is None:
            self._client_notification(sid, msg)
            return
        if method not in PASSIVE:
            self.last_work = time.time()
        self.forwarding += 1
        asyncio.ensure_future(self._forward(sid, msg))

    def _client_notification(self, sid, msg):
        method = msg['method']
        if method in ('notifications/initialized', 'notifications/roots/list_changed'):
            return
        if self.engine is None:
            return  # powiadomienie nigdy nie budzi silnika
        if method == 'notifications/cancelled':
            rid = (msg.get('params') or {}).get('requestId')
            gid = self.by_orig.pop((sid, json.dumps(rid)), None)
            if gid is None:
                return
            self.pending.pop(gid, None)
            m = json.loads(json.dumps(msg))
            m['params']['requestId'] = gid
            self.to_engine(m)
            return
        self.to_engine(msg)

    async def _forward(self, sid, msg):
        try:
            await self._forward_inner(sid, msg)
        finally:
            self.forwarding -= 1
            self.maybe_yield()

    async def _forward_inner(self, sid, msg):
        orig = msg['id']
        try:
            await self.ensure_engine()
        except Exception as e:
            self.error_to_stub(sid, orig, 'engine unavailable: %s' % e)
            return
        if sid not in self.stubs:
            return
        self.req_seq += 1
        gid = 'm%d' % self.req_seq
        out = json.loads(json.dumps(msg))
        out['id'] = gid
        meta = (out.get('params') or {}).get('_meta') if isinstance(out.get('params'), dict) else None
        if isinstance(meta, dict) and 'progressToken' in meta:
            gtok = 'p%d' % self.req_seq
            self.progress[gtok] = (sid, meta['progressToken'], gid)
            meta['progressToken'] = gtok
        self.pending[gid] = (sid, orig, time.time())
        self.by_orig[(sid, json.dumps(orig))] = gid
        if not self.to_engine(out):
            self.pending.pop(gid, None)
            self.by_orig.pop((sid, json.dumps(orig)), None)
            self.error_to_stub(sid, orig, 'engine unavailable')

    # ---- zegar: usypianie, wiszące żądania, własne wyjście ----------------
    async def ticker(self):
        period = max(1.0, min(60.0, self.a.idle_ms / 2000.0 if self.a.idle_ms > 0 else 60.0))
        while True:
            await asyncio.sleep(period)
            now = time.time()
            if self.a.max_request_ms > 0:
                for gid, (sid, orig, t0) in list(self.pending.items()):
                    if (now - t0) * 1000 > self.a.max_request_ms:
                        del self.pending[gid]
                        self.by_orig.pop((sid, json.dumps(orig)), None)
                        self.error_to_stub(sid, orig, 'request timed out in mcp-mux')
                        self.to_engine({'jsonrpc': '2.0', 'method': 'notifications/cancelled',
                                        'params': {'requestId': gid, 'reason': 'timeout'}})
            self.check_version()
            if self.maybe_yield():
                return
            busy = self.busy()
            if (self.engine is not None and not busy and self.a.idle_ms > 0
                    and (now - self.last_work) * 1000 >= self.a.idle_ms):
                proc = self.engine
                self.log('engine idle-shutdown after %ds without work' % (now - self.last_work))
                self.engine = None
                self.engine_task = None
                self._kill(proc)
            asleep = self.engine is None and self.engine_task is None and not busy
            if asleep and not self.stubs and (now - self.no_stubs_since) * 1000 >= self.a.daemon_idle_ms:
                self.log('no stubs and engine asleep for %ds, exiting' % (now - self.no_stubs_since))
                self.shutdown()
                return

    # ---- przejęcie wersji ------------------------------------------------
    def busy(self):
        starting = self.engine_task is not None and not self.engine_task.done()
        return bool(self.pending) or bool(self.internal) or self.forwarding > 0 or starting

    def check_version(self):
        """Ustal, czy jest wersja bieżąca inna niż nasza (ostatnio uruchomiony stub)."""
        rec = read_json(self.record_path)
        best_t, best_v, ok = None, None, False
        if isinstance(rec, dict) and rec.get('version'):
            launch = rec.get('launch')
            best_t, best_v = float(rec.get('started_at') or 0), rec['version']
            ok = (isinstance(launch, list) and len(launch) > 2 and os.path.isfile(str(launch[1])))
        if self.legacy and (best_t is None or self.legacy[0] > best_t):
            best_t, best_v, ok = self.legacy[0], self.legacy[1], True  # stary stub uruchomi swojego demona
        if best_v and best_v != self.a.version and ok:
            if self.yield_to != best_v and self.yield_to != 'reload':
                self.log('current plugin version is now', best_v, '(last started session); handing over as soon '
                         'as nothing is in progress')
                self.yield_to = best_v
        elif self.yield_to and self.yield_to != 'reload':
            self.log('version', self.yield_to, 'is no longer current; staying')
            self.yield_to = None
        return self.yield_to

    def maybe_yield(self):
        if not self.yield_to or self.busy():
            return False
        quiet = time.time() - self.last_stub_msg
        if quiet < 0.5:
            # Stub właśnie coś przysłał (np. hello przed żądaniem) — dalsze linie mogą czekać w gnieździe.
            asyncio.get_running_loop().call_later(0.5 - quiet + 0.05, self.maybe_yield)
            return False
        self.log('restarting on request (reload)' if self.yield_to == 'reload' else 'handing over to version',
                 '' if self.yield_to == 'reload' else self.yield_to)
        self.shutdown()
        return True

    def shutdown(self, *_):
        self.log('shutting down')
        try:
            os.unlink(self.sock_path)  # wolno: trzymamy blokadę, więc to na pewno nasze gniazdo
        except OSError:
            pass
        if self.engine is not None:
            try:
                self.engine.terminate()  # silnik dostaje też EOF, gdy demon zniknie
            except ProcessLookupError:
                pass
        os._exit(0)

    async def main(self):
        self.server = await asyncio.start_unix_server(self.handle_stub, path=self.sock_path, limit=LINE_LIMIT)
        os.chmod(self.sock_path, 0o600)
        loop = asyncio.get_running_loop()
        for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            loop.add_signal_handler(s, self.shutdown)
        self.log('listening on', self.sock_path, 'idle-ms', self.a.idle_ms)
        await self.ticker()


def main():
    a = parse_args()
    os.makedirs(a.state_dir, mode=0o700, exist_ok=True)
    lock = open(os.path.join(a.state_dir, 'daemon.lock'), 'w')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return 0  # inny demon już działa albo właśnie startuje — to on obsłuży stuby
    # Trzymamy blokadę: plik gniazda, jeśli jest, należy do martwego demona — można go usunąć.
    try:
        os.unlink(os.path.join(a.state_dir, 'mux.sock'))
    except FileNotFoundError:
        pass
    os.chdir(a.state_dir)  # nie trzymaj katalogu sesji, która nas uruchomiła
    asyncio.run(Mux(a).main())
    return 0


if __name__ == '__main__':
    sys.exit(main())
