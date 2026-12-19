"""The engine: the original WhatsApp MCP server (server/main.py), run in this process.

Exec'ed by engine_launcher.py (with paths from config.env in the environment) under the engine venv
interpreter; the shared mux daemon keeps exactly one of these for all sessions.

Adjustments, without changing server/*.py:
1. whatsapp.py and audio.py report errors with print() to STDOUT, which on stdio corrupts the MCP channel
   (the mux daemon drops such lines, but the error text would be lost). Their module-level `print` is
   redirected to stderr (-> engine.log) before main.py runs.
2. One extra tool, `search_address_book` (lib/address_book.py): recipient lookup in the phone's address
   book, as opposed to search_contacts, which mixes address-book names with self-chosen profile names.
2a. Two group tools (0.3.0), `create_group` and `add_group_participants` (lib/groups.py), which call the
   bridge endpoints /api/create-group and /api/group-add-participants (bridge/groups.go).
3. SIGTERM/SIGINT end the process at once. Upstream main.py installs a handler that calls sys.exit(0),
   which under the stdio FastMCP server only raises SystemExit in the main thread while the server keeps
   running in its worker - the process ignored SIGTERM and the daemon had to SIGKILL it after 5 s. The
   engine only reads SQLite (read-only queries) and calls the bridge's REST API, so there is nothing to
   flush: os._exit is safe.
2, 2a and 3 hook FastMCP.run, which main.py calls last, after registering its tools and handlers.
4. (0.3.1) Planned bridge restart: while `whatsapp-ctl` switches the bridge to a rebuilt binary (marker
   <state>/bridge-restart, waplugin_common.mark_bridge_restart), calls to the bridge's REST API wait until the
   switch is over instead of failing; a call refused at connect during the switch (nothing was sent) is made
   again once the port is back. Hooked into requests.Session.request (requests.post/get use it).
"""
import functools
import json
import os
import runpy
import signal
import sys

LIB_DIR = os.path.dirname(os.path.abspath(__file__))
SERVER_DIR = os.path.join(os.path.dirname(LIB_DIR), 'server')


def _exit_now(_signum, _frame):
    os._exit(0)


def search_address_book(query: str) -> str:
    """Find the recipient of a WhatsApp message in the phone's ADDRESS BOOK (contacts saved by the account
    owner) - use this, not search_contacts/get_contact/list_chats, whenever the user names a person
    ("send it to Anna"). Returns two groups: in_address_book (address-book name + profile name) and
    profile_name_only (self-chosen WhatsApp profile names - NOT the owner's contacts), each with jid and
    phone number, plus the decision rule and the message signature.

    Args:
        query: part of the name as the user would save it, short stem in the nominative ("Ann" finds Anna,
               Annie); case and diacritics are ignored ("Lukasz" finds "Łukasz"). Digits search phone numbers.
    """
    import address_book
    import waplugin_common as c
    db = os.environ.get('WHATSMEOW_DB_PATH', '')
    try:
        res = address_book.search(db, query)
    except (OSError, ValueError) as e:
        return json.dumps({'error': str(e), 'what_to_do': 'Do not send and do not pick a recipient from other '
                           'tools; tell the user the address book cannot be checked and ask for the number.'},
                          ensure_ascii=False)
    except Exception as e:  # sqlite3.Error and anything unexpected: a readable message, not a traceback
        return json.dumps({'error': 'reading the address book failed: %s' % e, 'what_to_do': 'Do not send; ask '
                           'the user for the number.'}, ensure_ascii=False)
    res['query'] = query
    res['decision_rule'] = address_book.DECISION
    sig = c.signature()
    res['signature'] = sig
    res['signature_rule'] = ('Every message you send ends with a separate last line "%s". In the first message '
                             'to a person who has not had one from you yet, introduce yourself at the start '
                             '(AI assistant writing on behalf of the phone owner).' % sig)
    return json.dumps(res, ensure_ascii=False, indent=1)


RESTART_WAIT = 180  # longer than a switch normally takes (old bridge exit + new bridge connect), see whatsapp_ctl.py


def _hold_during_bridge_restart(base_url):
    import time
    import urllib.parse
    import requests
    import waplugin_common as c
    base = base_url.rstrip('/')
    port = urllib.parse.urlsplit(base).port or 80
    original = requests.Session.request

    def wait_switch():
        deadline = time.time() + RESTART_WAIT
        while c.bridge_restarting() and time.time() < deadline:
            time.sleep(0.25)
        c.wait_port(port, 15)

    def request(self, method, url, *args, **kwargs):
        ours = isinstance(url, str) and url.startswith(base)
        if ours and c.bridge_restarting():
            wait_switch()
        try:
            return original(self, method, url, *args, **kwargs)
        except requests.ConnectionError as e:
            refused = 'NewConnectionError' in repr(e) or 'Connection refused' in str(e)
            if not (ours and refused and c.bridge_restarting()):
                raise
            wait_switch()
            return original(self, method, url, *args, **kwargs)

    requests.Session.request = request


def main():
    sys.path.insert(0, SERVER_DIR)
    sys.path.insert(0, LIB_DIR)
    import audio  # noqa: E402
    import whatsapp  # noqa: E402
    from mcp.server.fastmcp import FastMCP  # noqa: E402
    to_stderr = functools.partial(print, file=sys.stderr)
    whatsapp.print = to_stderr
    audio.print = to_stderr
    _hold_during_bridge_restart(whatsapp.WHATSAPP_API_BASE_URL)

    original_run = FastMCP.run

    def run(self, *args, **kwargs):
        self.add_tool(search_address_book, name='search_address_book')
        import groups
        self.add_tool(groups.create_group, name='create_group')
        self.add_tool(groups.add_group_participants, name='add_group_participants')
        signal.signal(signal.SIGTERM, _exit_now)
        signal.signal(signal.SIGINT, _exit_now)
        return original_run(self, *args, **kwargs)

    FastMCP.run = run
    sys.argv = [os.path.join(SERVER_DIR, 'main.py')]
    runpy.run_path(sys.argv[0], run_name='__main__')


if __name__ == '__main__':
    main()
