"""Recipient lookup in the PHONE'S ADDRESS BOOK (not in WhatsApp profile names) - stdlib only.

Used by the engine (tool `search_address_book`, registered in engine_main.py) and by
`whatsapp-ctl find-contact` (same logic from a terminal / the Bash tool).

Source: the bridge's whatsmeow database (store/whatsapp.db), opened READ-ONLY (mode=ro), table
whatsmeow_contacts:
  full_name / first_name  - the name the account owner saved in the phone's address book,
  push_name               - the name the other person set in their own WhatsApp profile (anyone can
                            call themselves anything - never a basis for choosing a recipient),
  business_name           - business profile name (also self-chosen).
WhatsApp adds everyone met in groups to whatsmeow_contacts with only a push_name; those are NOT the
owner's contacts although other tools (search_contacts, get_contact, list_chats) show them the same way.

The same person can appear twice: as <phone>@s.whatsapp.net and as <id>@lid (WhatsApp's internal id,
not a phone number). whatsmeow_lid_map (lid -> pn) joins the two, so each person is reported once,
under the phone-number jid when it is known.
"""
import os
import sqlite3
import unicodedata
import urllib.parse

_EXTRA_FOLD = str.maketrans({'ł': 'l', 'Ł': 'L', 'ø': 'o', 'Ø': 'O', 'ß': 'ss', 'đ': 'd', 'Đ': 'D'})


def fold(text):
    """Lower case without diacritics: 'Łukasz' -> 'lukasz', 'Żaneta' -> 'zaneta'."""
    text = (text or '').translate(_EXTRA_FOLD)
    text = unicodedata.normalize('NFKD', text)
    return ''.join(ch for ch in text if not unicodedata.combining(ch)).lower()


def _phone(jid):
    if jid and jid.endswith('@s.whatsapp.net'):
        return jid.split('@', 1)[0].split(':', 1)[0]
    return None


def search(db_path, query, limit=50):
    """Return {'in_address_book': [...], 'profile_name_only': [...], 'saved_under_other_name': [...]}.

    Matching: case- and diacritics-insensitive substring of the address-book name (in_address_book) or of
    the profile/business name of someone NOT in the address book (profile_name_only); people who ARE in the
    address book under a name that does not match, but whose profile name matches, go to
    saved_under_other_name (shown for the user's information, never a basis for sending). A query of digits
    (spaces, +, - ignored) also matches phone numbers.
    Raises FileNotFoundError / sqlite3.Error - callers turn them into a readable message.
    """
    q = (query or '').strip()
    if not q:
        raise ValueError('empty query - give a name fragment, e.g. "Ann" for Anna/Annie')
    if not os.path.isfile(db_path):
        raise FileNotFoundError('bridge database not found: %s' % db_path)
    fq = fold(q)
    digits = ''.join(ch for ch in q if ch.isdigit())
    is_number = bool(digits) and all(ch.isdigit() or ch in ' +-()' for ch in q)

    con = sqlite3.connect('file:%s?mode=ro' % urllib.parse.quote(os.path.abspath(db_path)), uri=True, timeout=5)
    try:
        rows = con.execute(
            "SELECT their_jid, COALESCE(first_name,''), COALESCE(full_name,''), COALESCE(push_name,''), "
            "COALESCE(business_name,'') FROM whatsmeow_contacts").fetchall()
        try:
            lid_to_pn = {lid: pn for lid, pn in con.execute('SELECT lid, pn FROM whatsmeow_lid_map')}
        except sqlite3.Error:
            lid_to_pn = {}  # older whatsmeow schema without the map
    finally:
        con.close()

    # One record per person: key = phone-number jid when known, otherwise the jid itself.
    people = {}
    for jid, first, full, push, business in rows:
        key = jid
        if jid.endswith('@lid'):
            pn = lid_to_pn.get(jid.split('@', 1)[0].split(':', 1)[0])
            if pn:
                key = pn.split('@', 1)[0] + '@s.whatsapp.net'
        p = people.setdefault(key, {'jid': key, 'jids': set(), 'book': '', 'first': '', 'profile': '',
                                    'business': ''})
        p['jids'].add(jid)
        if full and not p['book']:
            p['book'] = full
        if first and not p['first']:
            p['first'] = first
        if push and not p['profile']:
            p['profile'] = push
        if business and not p['business']:
            p['business'] = business

    in_book, profile_only, other_name = [], [], []
    for p in people.values():
        book_name = p['book'] or p['first']
        phone = _phone(p['jid'])
        number_hit = is_number and len(digits) >= 3 and any(
            digits in j.split('@', 1)[0] for j in p['jids'] | {p['jid']})
        book_hit = bool(book_name) and (fq in fold(p['book']) or fq in fold(p['first']) or number_hit)
        profile_hit = fq in fold(p['profile']) or fq in fold(p['business']) or number_hit
        if book_hit:
            group = in_book
        elif profile_hit:
            group = other_name if book_name else profile_only
        else:
            continue
        entry = {'jid': p['jid'], 'phone': phone}
        if book_name:
            entry['address_book_name'] = book_name
        entry['profile_name'] = p['profile'] or p['business'] or None
        other = sorted(j for j in p['jids'] if j != p['jid'])
        if other:
            entry['other_jids'] = other
        if not phone:
            entry['warning'] = ('no phone number known - %s is an internal WhatsApp id (@lid), not a phone '
                                'number; show it to the user and ask before sending' % p['jid'])
        group.append(entry)

    in_book.sort(key=lambda e: fold(e['address_book_name']))
    profile_only.sort(key=lambda e: fold(e.get('profile_name') or ''))
    other_name.sort(key=lambda e: fold(e['address_book_name']))
    return {'in_address_book': in_book[:limit], 'profile_name_only': profile_only[:limit],
            'saved_under_other_name': other_name[:limit],
            'truncated': max(len(in_book), len(profile_only), len(other_name)) > limit}


DECISION = ('Choose the recipient ONLY from in_address_book (names the phone owner saved). '
            'in_address_book: exactly 1 -> that person; 0 -> do not send, tell the user nobody with that name '
            'is in the address book and show profile_name_only; 2 or more -> do not send, list them '
            '(number + address-book name) and let the user pick; the query only appears in the description of '
            'someone else\'s entry (e.g. "John Smith wife Anna" for "Anna") -> do not send, ask. '
            'profile_name_only entries are NOT the owner\'s contacts (self-chosen profile names, e.g. people from '
            'groups). saved_under_other_name: people saved in the address book under a different name whose '
            'profile name matches - for information only, never send to them on the strength of that match. '
            'A jid ending in @lid is not a phone number - ask before sending to it.')
