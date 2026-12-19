"""Group tools added by the plugin (0.3.0; bridge upgrade messages 0.3.1): create_group and add_group_participants.

They call the bridge endpoints POST /api/create-group and POST /api/group-add-participants
(bridge/groups.go) with the same URL and bearer token as the original server's tools
(server/whatsapp.py: WHATSAPP_API_URL, <store>/.bridge-token). Registered by engine_main.py.
"""
import requests

# The bridge gives WhatsApp 45 s per request and answers within its 60 s write timeout.
HTTP_TIMEOUT = 75

NOTHING_DONE = {
    'create': 'No group was created.',
    'add': 'Nobody was added.',
}


def _bridge():
    import whatsapp  # server/whatsapp.py, already imported by the engine
    return whatsapp.WHATSAPP_API_BASE_URL.rstrip('/'), whatsapp._bridge_headers()


UPGRADE_CMD = ('ask the user for consent (sending pauses for a few seconds, no re-pairing) and run '
               '`whatsapp-ctl upgrade-bridge` - one command: it builds the new bridge (or says what is missing, '
               'e.g. Go) and switches to it.')


def _old_bridge_message(kind):
    """The bridge answered 404: it runs a binary of plugin 0.2.x (or an external bridge). Since 0.3.1 the plugin
    switches a bridge it manages to the new binary by itself (whatsapp_ctl.py auto_upgrade); this message says
    what is happening and, only when that cannot work, the one command to run."""
    head = ('%s The running WhatsApp bridge is an older version without group support.' % NOTHING_DONE[kind])
    try:
        import os
        import sys
        import waplugin_common as c
        cfg = c.load_config()
        if cfg.get('MODE') != 'managed':
            return ('%s It is an external bridge (started outside the plugin): only its owner can update it. Tell '
                    'the user.' % head)
        if c.upgrade_in_progress():
            return ('%s The plugin is updating the bridge right now (automatically; usually 1-3 minutes, then a '
                    'few seconds without sending, no re-pairing). Tell the user, wait about a minute and repeat '
                    'the call once.' % head)
        st = c.read_upgrade_status()
        auto = (cfg.get('BRIDGE_AUTO_UPGRADE') or 'yes').strip().lower() not in ('no', '0', 'false', 'off')
        if auto and not (st.get('state') == 'failed' and st.get('no_auto')):
            c.spawn_detached_helper([sys.executable, os.path.join(c.LIB_DIR, 'whatsapp_ctl.py'), 'ensure-bridge',
                                     '--quiet'])
            return ('%s The plugin has just started updating it in the background (automatic; usually 1-3 '
                    'minutes, then a few seconds without sending, no re-pairing). Tell the user, wait about 2 '
                    'minutes and repeat the call once. If this message comes back, %s' % (head, UPGRADE_CMD))
    except Exception:  # noqa: BLE001 - fall back to the plain instruction
        pass
    return '%s To fix it, %s' % (head, UPGRADE_CMD)


def _call(kind, path, payload):
    try:
        base, headers = _bridge()
    except Exception as e:  # noqa: BLE001 - a readable message, not a traceback
        return {'success': False, 'message': 'cannot load the bridge settings (%s). %s' % (e, NOTHING_DONE[kind])}
    url = base + path
    try:
        resp = requests.post(url, json=payload, headers=headers, timeout=HTTP_TIMEOUT)
    except requests.Timeout:
        return {'success': False, 'message': (
            'the WhatsApp bridge did not answer within %d s. It MAY have been done anyway - check with '
            'list_chats / get_chat before trying again; do not retry blindly.' % HTTP_TIMEOUT)}
    except requests.ConnectionError as e:
        if 'NewConnectionError' in repr(e) or 'Connection refused' in str(e):
            return {'success': False, 'message': (
                'cannot reach the WhatsApp bridge at %s (not running?). %s Run `whatsapp-ctl status` and show '
                'the user the result.' % (base, NOTHING_DONE[kind]))}
        # The connection broke after the request was sent: the bridge may have acted on it.
        return {'success': False, 'message': (
            'the connection to the WhatsApp bridge broke during the request (%s). It MAY have been done anyway '
            '- check with list_chats / get_chat before trying again; do not retry blindly.' % e.__class__.__name__)}
    except requests.RequestException as e:
        return {'success': False, 'message': 'request to the WhatsApp bridge failed: %s. %s' % (
            e, NOTHING_DONE[kind])}
    try:
        body = resp.json()
    except ValueError:
        body = None
    if isinstance(body, dict) and 'success' in body and 'message' in body:
        return body
    text = (resp.text or '').strip()[:300]
    if resp.status_code == 404:
        return {'success': False, 'message': _old_bridge_message(kind)}
    if resp.status_code == 401:
        return {'success': False, 'message': 'the WhatsApp bridge rejected the access token (401). %s Run '
                '`whatsapp-ctl status`.' % NOTHING_DONE[kind]}
    return {'success': False, 'message': 'unexpected answer from the WhatsApp bridge (HTTP %d: %s). %s' % (
        resp.status_code, text, NOTHING_DONE[kind])}


def _participants(value):
    return [str(p).strip() for p in (value or []) if str(p).strip()]


def create_group(name: str, participants: list[str]) -> dict:
    """Create a WhatsApp group (this account becomes its admin) with the given participants.

    IRREVERSIBLE for other people: every participant is notified at once and sees the group, its name and
    the other members' numbers. Call it ONLY when the user explicitly asked to create a group, and ONLY
    after you showed the user the group name and the numbered list of participants (address-book name +
    phone number) and the user confirmed exactly that list. Take every participant ONLY from
    search_address_book (group in_address_book) or from a number the user typed - never from
    search_contacts, get_contact, list_chats, chat names or WhatsApp profile names. Read the `whatsapp`
    skill first. Nothing is created when any entry is invalid or not registered on WhatsApp (the answer
    lists them). After success tell the user the group name, its JID and who was NOT added (not_added).
    Do not call it again after an error that says the group MAY have been created.

    Args:
        name: group name, at most 25 characters (whatsmeow documents a 406 error for longer names)
        participants: phone numbers with country code, digits only (e.g. "48600100200"), or JIDs
                      ("48600100200@s.whatsapp.net"; "<id>@lid" only when the user confirmed that person).
                      Do not include this account's own number - WhatsApp adds the creator by itself.

    Returns:
        success, message, group_jid, name, added, not_added (with error_code), skipped, and on refusal
        invalid / not_registered.
    """
    return _call('create', '/create-group', {'name': name, 'participants': _participants(participants)})


def add_group_participants(group_jid: str, participants: list[str]) -> dict:
    """Add people to an existing WhatsApp group of which this account is a member (usually as admin).

    IRREVERSIBLE for other people: the added persons and the group are notified at once. Same rules as
    create_group: ONLY on the user's explicit instruction, participants ONLY from search_address_book
    (in_address_book) or numbers the user typed, and ONLY after the user confirmed the group (name + JID)
    and the numbered list of people to add. People already in the group are skipped. Nobody is added when
    any entry is invalid or not registered on WhatsApp.

    Args:
        group_jid: the group's JID ending in @g.us (from list_chats / get_chat, or create_group's answer)
        participants: phone numbers with country code, digits only, or JIDs (as in create_group)

    Returns:
        success, message, group_jid, name, added, not_added (with error_code), skipped (already members),
        and on refusal invalid / not_registered.
    """
    return _call('add', '/group-add-participants', {'group_jid': (group_jid or '').strip(),
                                                    'participants': _participants(participants)})
