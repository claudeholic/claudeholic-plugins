<?php
// SPDX-License-Identifier: GPL-3.0-only
// CREK REST API (part of the crek plugin for Claude Code). Contract: skills/apply/references/schema.sql §API.
// Works on MySQL / MariaDB and on SQLite (the connection is chosen in config.php).
// Requires PHP >= 7.4; tested on PHP 8.3. Access control: crek-auth.php.

// Nothing but JSON leaves this script: a PHP warning in the body could name paths or credentials.
ini_set('display_errors', '0');
header('Content-Type: application/json; charset=utf-8');
header('X-Content-Type-Options: nosniff');
header('Cache-Control: no-store');

function fail($code, $message, $extra = []) {
    http_response_code($code);
    echo json_encode(['error' => $message] + $extra);
    exit;
}

/** JSON request body as an array; 400 unless it is a JSON object. */
function body() {
    $data = json_decode(file_get_contents('php://input'), true);
    if (!is_array($data)) fail(400, 'request body must be a JSON object');
    return $data;
}

require __DIR__ . '/crek-auth.php';

// config.php sets $api_token and opens the database. A failed connection must not reach the
// client: the exception carries the DSN (host, database, user), so it goes to the server log only.
$dbError = null;
try {
    require __DIR__ . '/config.php';
    if (!isset($db) || !($db instanceof PDO)) throw new RuntimeException('config.php did not set $db to a PDO connection');
} catch (Throwable $e) {
    $dbError = $e;
}

$route = $_GET['route'] ?? '';
$method = $_SERVER['REQUEST_METHOD'];
$extraHosts = array_map('strtolower', isset($allowed_hosts) && is_array($allowed_hosts) ? $allowed_hosts : []);

// ---------------------------------------------------------------- authentication
// Every request needs the API token ($api_token in config.php) in the X-Crek-Token header —
// its own header, because Authorization belongs to the web server's basic auth when there is
// one. The plugin's scripts send it from db.token, a browser through a header extension (see
// crek-auth.php). Without a configured token the API refuses to work at all.
$apiToken = crek_token($api_token ?? null);
if ($apiToken === '') {
    error_log('crek api.php: ' . crek_token_problem($api_token ?? null) . ' — refusing every request');
    fail(503, 'api.php is not configured: ' . crek_token_problem($api_token ?? null)
        . ' — set it to 32 random bytes in hex (openssl rand -hex 32), see config.php.example; the API refuses to run unprotected');
}
$tokenState = crek_request_token($apiToken);
if ($tokenState === 'missing') fail(401, 'missing X-Crek-Token header (db.token in crek.config.json)', ['auth' => 'token']);
if ($tokenState !== 'ok') fail(401, 'invalid token', ['auth' => 'token']);
if ($dbError) {
    error_log('crek api.php: cannot open the database: ' . $dbError->getMessage());
    fail(500, 'database unavailable (details in the server log)');
}

// ---------------------------------------------------------------- request hygiene
// Cross-site requests and DNS rebinding: a page on another site must not be able to drive this API
// through the user's browser.
// 1. Writes must carry Content-Type: application/json, which a plain HTML form cannot send and which
//    makes a cross-origin fetch() preflight (and this API answers no preflight).
// 2. A browser's Origin, when present, must be this host.
// 3. Under PHP's built-in server (php -S 127.0.0.1:8080, the local setup) a request from this
//    machine must name a loopback host, or one listed in $allowed_hosts in config.php: a DNS
//    rebinding attack arrives on 127.0.0.1 with the attacker's host name. A hosted install is
//    routed by its web server's virtual hosts, so this check stays out of its way (a reverse proxy
//    there may well connect from 127.0.0.1).
$hostHeader = strtolower($_SERVER['HTTP_HOST'] ?? '');
$hostName = preg_match('/^\[([^\]]+)\](:\d+)?$/', $hostHeader, $hm) ? $hm[1] : preg_replace('/:\d+$/', '', $hostHeader);
$loopbackNames = ['localhost', '127.0.0.1', '::1'];
$remote = $_SERVER['REMOTE_ADDR'] ?? '';
$fromLoopback = $remote === '::1' || strpos($remote, '127.') === 0;
if (PHP_SAPI === 'cli-server' && $fromLoopback && !in_array($hostName, $loopbackNames, true) && !in_array($hostName, $extraHosts, true)) {
    fail(403, 'unexpected Host header');
}
if (!crek_origin_ok($extraHosts)) fail(403, 'cross-origin request refused');
if (in_array($method, ['POST', 'PUT'], true)) {
    $ctype = strtolower($_SERVER['CONTENT_TYPE'] ?? $_SERVER['HTTP_CONTENT_TYPE'] ?? '');
    if (strpos($ctype, 'application/json') !== 0) fail(415, 'send the body as Content-Type: application/json');
}

// ---------------------------------------------------------------- status vocabulary
// One list for the plugin, this API and the UI: the ui.status.* keys of the plugin's i18n.json.
// Read from i18n.json next to this file when it was deployed, else from the copy inlined in
// index.php (deployed with this file anyway).
function crek_statuses() {
    $json = null;
    if (is_readable(__DIR__ . '/i18n.json')) {
        $json = file_get_contents(__DIR__ . '/i18n.json');
    } elseif (is_readable(__DIR__ . '/index.php')) {
        $php = file_get_contents(__DIR__ . '/index.php');
        $start = strpos($php, "json_decode(<<<'JSON'\n");
        $end = $start === false ? false : strpos($php, "\nJSON, true);", $start);
        if ($start !== false && $end !== false) {
            $from = $start + strlen("json_decode(<<<'JSON'\n");
            $json = substr($php, $from, $end - $from);
        }
    }
    $dict = $json === null ? null : json_decode($json, true);
    $out = [];
    foreach (array_keys($dict['en'] ?? []) as $k) {
        if (strpos($k, 'ui.status.') === 0) $out[] = substr($k, strlen('ui.status.'));
    }
    return $out;
}

/** 400 unless $value is a known status. A status is never cleared: '' / null is refused too. */
function check_status($value) {
    $allowed = crek_statuses();
    if (!$allowed) fail(500, 'the status list is unavailable: deploy index.php (or the plugin\'s i18n.json) next to api.php');
    if ($value === '' || $value === null) fail(400, 'status cannot be cleared — give one of: ' . implode(', ', $allowed));
    if (!is_string($value) || !in_array($value, $allowed, true)) {
        fail(400, 'unknown status ' . json_encode($value) . ' — allowed: ' . implode(', ', $allowed));
    }
}

// ---------------------------------------------------------------- column types
// The same checks as crek-db.mjs, so SQLite (which stores anything) and MySQL agree: whole numbers
// for scores, rates and ids (a number or a string of digits), real YYYY-MM-DD dates. '' and null
// pass (skipped on insert, NULL on update).
const CREK_INT_FIELDS = ['salary_min_hour', 'salary_max_hour', 'salary_min_month', 'salary_max_month',
                         'match_score', 'my_rate_min', 'my_rate_max', 'duplicate_of_id'];
const CREK_DATE_FIELDS = ['applied_date', 'response_date'];

/** 400 for the first field of the wrong type. */
function check_types(array $data) {
    foreach (CREK_INT_FIELDS as $f) {
        if (!array_key_exists($f, $data) || $data[$f] === '' || $data[$f] === null) continue;
        $v = $data[$f];
        if (!is_int($v) && !(is_string($v) && preg_match('/^\s*-?\d{1,15}\s*$/', $v))) {
            fail(400, $f . ' must be a whole number, got ' . json_encode($v));
        }
    }
    foreach (CREK_DATE_FIELDS as $f) {
        if (!array_key_exists($f, $data) || $data[$f] === '' || $data[$f] === null) continue;
        $v = $data[$f];
        if (!is_string($v) || !preg_match('/^(\d{4})-(\d{2})-(\d{2})$/', $v, $m) || !checkdate((int)$m[2], (int)$m[3], (int)$m[1])) {
            fail(400, $f . ' must be a date as YYYY-MM-DD, got ' . json_encode($v));
        }
    }
}

// ---------------------------------------------------------------- dialects

$driver = $db->getAttribute(PDO::ATTR_DRIVER_NAME);
$sqlite = $driver === 'sqlite';
// GROUP_CONCAT separator syntax, INSERT IGNORE and the contact upsert differ between engines.
$concatNames = $sqlite ? "GROUP_CONCAT(c.name, '||')" : "GROUP_CONCAT(c.name SEPARATOR '||')";
$insertIgnore = $sqlite ? 'INSERT OR IGNORE' : 'INSERT IGNORE';
$contactUpsert = $sqlite
    ? "ON CONFLICT(name, company_name) DO UPDATE SET role=excluded.role, phone=excluded.phone, email=excluded.email, linkedin_url=excluded.linkedin_url, notes=excluded.notes"
    : "ON DUPLICATE KEY UPDATE role=VALUES(role), phone=VALUES(phone), email=VALUES(email), linkedin_url=VALUES(linkedin_url), notes=VALUES(notes)";

$jobFields = ['title','agency','hiring_company','source','source_url','apply_url','location',
              'work_mode','salary_min_hour','salary_max_hour','salary_min_month','salary_max_month',
              'salary_currency','seniority','technologies','description','match_score','cv_dir','status',
              'applied_date','response_date','my_rate_min','my_rate_max','my_rate_unit',
              'my_rate_currency','duplicate_of_id','notes','communication','meetings','posting_text'];
// The append-only logs (POST jobs/{id}/append). posting_text is not one of them.
$appendFields = ['notes', 'communication', 'meetings', 'description'];
$jobsSelect = "SELECT j.*, GROUP_CONCAT(c.id) as contact_ids, " . $concatNames . " as contact_names
               FROM jobs j
               LEFT JOIN job_contacts jc ON j.id = jc.job_id
               LEFT JOIN contacts c ON jc.contact_id = c.id";

/** The jobs table's own columns (whatever an older install has), posting_text left out. */
function crek_job_columns($db, $sqlite) {
    static $cols = null;
    if ($cols !== null) return $cols;
    $cols = [];
    if ($sqlite) {
        foreach ($db->query("PRAGMA table_info(jobs)")->fetchAll() as $c) $cols[] = $c['name'];
    } else {
        foreach ($db->query("SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'jobs' ORDER BY ORDINAL_POSITION")->fetchAll() as $c) $cols[] = $c['name'];
    }
    $cols = array_values(array_filter($cols, function ($c) { return $c !== 'posting_text' && preg_match('/^[A-Za-z0-9_]+$/', $c); }));
    return $cols;
}

/** The list's SELECT: posting_text read only when asked for — a list never carries the copies. */
function crek_jobs_select($db, $sqlite, $concatNames, $withPosting, $flags) {
    $q = $sqlite ? '"' : '`'; // a user's own column may be called `order` or `key`
    $cols = array_map(function ($c) use ($q) { return "j.$q$c$q"; }, crek_job_columns($db, $sqlite));
    $has = crek_has_posting($db, $sqlite);
    // No column list (no rights on information_schema, an odd driver): read the row as before
    // 1.13 and drop posting_text afterwards (the list's caller does) — never an empty SELECT.
    if (!$cols) $cols = ['j.*'];
    if ($withPosting && $has && $cols !== ['j.*']) $cols[] = 'j.posting_text';
    if ($flags) $cols[] = ($has ? "CASE WHEN j.posting_text IS NOT NULL AND j.posting_text <> '' THEN 1 ELSE 0 END" : '0') . ' AS has_posting_text';
    return "SELECT " . implode(', ', $cols) . ", GROUP_CONCAT(c.id) as contact_ids, " . $concatNames . " as contact_names
               FROM jobs j
               LEFT JOIN job_contacts jc ON j.id = jc.job_id
               LEFT JOIN contacts c ON jc.contact_id = c.id";
}

// ---------------------------------------------------------------- posting_text (crek 1.13)
// The posting's own text in the CREK posting text format (crek-posting-format.mjs): the same limit
// and the same HTML check as crek-db.mjs. GET jobs leaves it out unless with=posting_text — the web
// UI loads the whole list on every refresh.
const CREK_POSTING_LIMIT = 100000;
const CREK_POSTING_MARK = '[… truncated by CREK at 100000 characters]';

function crek_has_posting($db, $sqlite) {
    static $has = null;
    if ($has !== null) return $has;
    if ($sqlite) {
        $has = false;
        foreach ($db->query("PRAGMA table_info(jobs)")->fetchAll() as $c) {
            if (($c['name'] ?? null) === 'posting_text') $has = true;
        }
    } else {
        $has = (int)$db->query("SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'jobs' AND COLUMN_NAME = 'posting_text'")->fetchColumn() > 0;
    }
    return $has;
}

function crek_looks_like_html($text) {
    // HTML structure, not a tag named in a sentence ("semantic <header>, <nav>"): closing tags,
    // tags with attributes, line breaks, a script / style / iframe element with its end.
    $tags = 'p|div|br|li|ul|ol|strong|b|em|i|u|span|a|h[1-6]|table|thead|tbody|tr|td|th|section|article|header|footer|nav|main|img|font|blockquote|pre|code|hr|dl|dt|dd';
    if (preg_match('/<(script|style|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/i', $text)) return true;
    $closing = preg_match_all('/<\/(?:' . $tags . ')\s*>/i', $text);
    $attrs = preg_match_all('/<(?:' . $tags . ')\s+[a-z-]+\s*=\s*["\']?[^<>]*>/i', $text);
    $breaks = preg_match_all('/<br\s*\/?>/i', $text);
    if ($closing >= 2 || $attrs >= 3 || $breaks >= 3 || ($closing >= 1 && $closing + $attrs + $breaks >= 3)) return true;
    return $closing + $attrs + $breaks >= 1 && preg_match_all('/&(?:nbsp|amp|lt|gt|quot|#\d{2,5}|#x[0-9a-f]{2,4});/i', $text) >= 2;
}

/** The stored value of posting_text, or a 400. Normalised like crek-db.mjs does (whitespace only). */
function crek_posting_value($value) {
    if ($value === null || $value === '') return null;
    if (!is_string($value)) fail(400, 'posting_text must be a string (CREK posting text)');
    if (crek_looks_like_html($value)) fail(400, 'posting_text must be CREK posting text, not HTML — copy it with crek-posting-text.mjs capture');
    $s = str_replace(["\r\n", "\r", "\t"], ["\n", "\n", '  '], $value);
    if (class_exists('Normalizer')) $s = Normalizer::normalize($s, Normalizer::FORM_C);
    $s = preg_replace('/[\x{00a0}\x{2000}-\x{200a}\x{202f}\x{205f}\x{3000}]/u', ' ', $s);
    $s = preg_replace('/[\x00-\x09\x0b-\x1f\x7f\x{200b}\x{feff}]/u', '', $s);
    $s = preg_replace('/[ ]+$/m', '', $s);
    $s = preg_replace('/\n{3,}/', "\n\n", $s);
    $s = trim($s, "\n");
    if ($s === '') return null;
    if (!function_exists('mb_strlen')) {
        if (strlen($s) > CREK_POSTING_LIMIT * 4) fail(400, 'posting_text is longer than ' . CREK_POSTING_LIMIT . ' characters (this server has no mbstring to cut it)');
        return $s;
    }
    if (mb_strlen($s, 'UTF-8') > CREK_POSTING_LIMIT) {
        $room = CREK_POSTING_LIMIT - mb_strlen(CREK_POSTING_MARK, 'UTF-8') - 2;
        $cut = mb_substr($s, 0, $room, 'UTF-8');
        // As crek-posting-format.mjs: at a line, else a word boundary, and no unpaired "**".
        $nl = mb_strrpos($cut, "\n", 0, 'UTF-8');
        if ($nl !== false && $nl > $room * 0.9) $cut = mb_substr($cut, 0, $nl, 'UTF-8');
        else {
            $sp = mb_strrpos($cut, ' ', 0, 'UTF-8');
            if ($sp !== false && $sp > $room * 0.9) $cut = mb_substr($cut, 0, $sp, 'UTF-8');
        }
        $lines = explode("\n", $cut);
        $last = array_pop($lines);
        if (substr_count($last, '**') % 2 === 1) {
            $i = strrpos($last, '**');
            $last = substr($last, 0, $i) . substr($last, $i + 2);
        }
        $lines[] = $last;
        $s = rtrim(implode("\n", $lines)) . "\n\n" . CREK_POSTING_MARK;
    }
    return $s;
}

function exists($db, $table, $id) {
    $stmt = $db->prepare("SELECT 1 FROM $table WHERE id = ?");
    $stmt->execute([$id]);
    return (bool)$stmt->fetchColumn();
}

function linkContacts($db, $insertIgnore, $jobId, $ids) {
    if (!is_array($ids)) return;
    $stmt = $db->prepare("$insertIgnore INTO job_contacts (job_id, contact_id) VALUES (?, ?)");
    foreach ($ids as $cid) {
        if (is_numeric($cid)) $stmt->execute([$jobId, (int)$cid]);
    }
}

try {
    if ($route === 'jobs' && $method === 'GET') {
        $status = $_GET['status'] ?? null;
        $search = $_GET['search'] ?? null;
        $withPosting = ($_GET['with'] ?? '') === 'posting_text';
        $flags = ($_GET['flags'] ?? '') === '1';
        $sql = crek_jobs_select($db, $sqlite, $concatNames, $withPosting, $flags);
        $where = [];
        $params = [];
        if ($status && $status !== 'all') {
            $where[] = "j.status = ?";
            $params[] = $status;
        }
        if ($search) {
            // Also search description and notes: what identifies a role reposted by another
            // agency (undisclosed client, scope, reference number) is written there in prose,
            // not in the title. Searching titles alone made such duplicates invisible. The URLs
            // too: a board's posting number (LinkedIn's) is only there. in_posting=1 adds the
            // posting's own text.
            $cols = ['j.title', 'j.hiring_company', 'j.agency', 'j.technologies',
                     'j.description', 'j.notes', 'j.source_url', 'j.apply_url'];
            if (($_GET['in_posting'] ?? '') === '1' && crek_has_posting($db, $sqlite)) $cols[] = 'j.posting_text';
            $where[] = '(' . implode(' OR ', array_map(function ($c) { return "$c LIKE ?"; }, $cols)) . ')';
            $s = "%$search%";
            $params = array_merge($params, array_fill(0, count($cols), $s));
        }
        if ($where) $sql .= " WHERE " . implode(" AND ", $where);
        $sql .= " GROUP BY j.id ORDER BY j.found_at DESC, j.id DESC";
        // Pages (limit / offset, whole numbers only): the copies travel 200 rows at a time, so
        // the answer never depends on the PHP memory limit.
        if (isset($_GET['limit']) && preg_match('/^\d{1,5}$/', (string)$_GET['limit'])) {
            $sql .= ' LIMIT ' . max(1, (int)$_GET['limit']);
            if (isset($_GET['offset']) && preg_match('/^\d{1,9}$/', (string)$_GET['offset'])) $sql .= ' OFFSET ' . (int)$_GET['offset'];
        }
        $stmt = $db->prepare($sql);
        $stmt->execute($params);
        $list = $stmt->fetchAll();
        if (!$withPosting) {
            foreach ($list as &$row) unset($row['posting_text']);
            unset($row);
        }
        echo json_encode($list);

    } elseif (preg_match('#^jobs/(\d+)$#', $route, $m) && $method === 'GET') {
        $stmt = $db->prepare("$jobsSelect WHERE j.id = ? GROUP BY j.id");
        $stmt->execute([$m[1]]);
        $row = $stmt->fetch();
        if (!$row) fail(404, 'no such job');
        echo json_encode($row);

    } elseif ($route === 'jobs' && $method === 'POST') {
        $data = body();
        if (array_key_exists('posting_text', $data)) {
            $data['posting_text'] = crek_posting_value($data['posting_text']);
            if ($data['posting_text'] !== null && !crek_has_posting($db, $sqlite)) {
                fail(409, 'column posting_text missing — run the ALTER from assets/crek-php/README.md');
            }
        }
        $cols = []; $placeholders = []; $vals = [];
        foreach ($jobFields as $f) {
            if (isset($data[$f]) && $data[$f] !== '') {
                $cols[] = $f;
                $placeholders[] = '?';
                $vals[] = $data[$f];
            }
        }
        if (!$cols) fail(400, 'nothing to insert: give at least one job field');
        if (isset($data['status']) && $data['status'] !== '') check_status($data['status']);
        check_types($data);
        $db->beginTransaction();
        $stmt = $db->prepare("INSERT INTO jobs (" . implode(',', $cols) . ") VALUES (" . implode(',', $placeholders) . ")");
        $stmt->execute($vals);
        $jobId = $db->lastInsertId();
        if (!empty($data['contact_ids'])) linkContacts($db, $insertIgnore, $jobId, $data['contact_ids']);
        $db->commit();
        echo json_encode(['id' => (int)$jobId]);

    } elseif (preg_match('#^jobs/(\d+)$#', $route, $m) && $method === 'PUT') {
        $id = $m[1];
        $data = body();
        if (array_key_exists('posting_text', $data)) {
            $data['posting_text'] = crek_posting_value($data['posting_text']);
            if (!crek_has_posting($db, $sqlite)) fail(409, 'column posting_text missing — run the ALTER from assets/crek-php/README.md');
        }
        if (array_key_exists('status', $data)) check_status($data['status']);
        check_types($data);
        if (!exists($db, 'jobs', $id)) fail(404, 'no such job');
        $sets = []; $vals = [];
        foreach ($jobFields as $f) {
            if (array_key_exists($f, $data)) {
                $sets[] = "$f = ?";
                $vals[] = $data[$f] === '' ? null : $data[$f];
            }
        }
        $db->beginTransaction();
        if ($sets) {
            $vals[] = $id;
            $db->prepare("UPDATE jobs SET " . implode(',', $sets) . " WHERE id = ?")->execute($vals);
        }
        if (array_key_exists('contact_ids', $data)) {
            $db->prepare("DELETE FROM job_contacts WHERE job_id = ?")->execute([$id]);
            if (!empty($data['contact_ids'])) linkContacts($db, $insertIgnore, $id, $data['contact_ids']);
        }
        $db->commit();
        echo json_encode(['ok' => true]);

    } elseif (preg_match('#^jobs/(\d+)/append$#', $route, $m) && $method === 'POST') {
        // Appends a line to one of the logs in a single UPDATE, so two writers appending at the
        // same moment both keep their line (a read-modify-write PUT would lose one).
        $data = body();
        $field = $data['field'] ?? null;
        $text = is_string($data['text'] ?? null) ? trim($data['text']) : '';
        if (!in_array($field, $appendFields, true)) fail(400, 'field must be one of: ' . implode(', ', $appendFields));
        if ($text === '') fail(400, 'text must be a non-empty string');
        $joined = $sqlite
            ? "CASE WHEN $field IS NULL OR $field = '' THEN ? ELSE rtrim($field, char(32, 9, 10, 13)) || char(10) || ? END"
            : "IF($field IS NULL OR $field = '', ?, CONCAT(RTRIM(TRIM(TRAILING CHAR(10 USING utf8mb4) FROM RTRIM($field))), CHAR(10 USING utf8mb4), ?))";
        $stmt = $db->prepare("UPDATE jobs SET $field = $joined WHERE id = ?");
        $stmt->execute([$text, $text, $m[1]]);
        if ($stmt->rowCount() === 0) fail(404, 'no such job');
        echo json_encode(['ok' => true]);

    } elseif (preg_match('#^jobs/(\d+)$#', $route, $m) && $method === 'DELETE') {
        $stmt = $db->prepare("DELETE FROM jobs WHERE id = ?");
        $stmt->execute([$m[1]]);
        if ($stmt->rowCount() === 0) fail(404, 'no such job');
        echo json_encode(['ok' => true]);

    } elseif ($route === 'contacts' && $method === 'GET') {
        $stmt = $db->query("SELECT c.*, COUNT(jc.job_id) as job_count FROM contacts c LEFT JOIN job_contacts jc ON c.id = jc.contact_id GROUP BY c.id ORDER BY c.name");
        echo json_encode($stmt->fetchAll());

    } elseif ($route === 'contacts' && $method === 'POST') {
        $data = body();
        if (empty($data['name']) || empty($data['company_name'])) fail(400, 'a contact needs name and company_name');
        $stmt = $db->prepare("INSERT INTO contacts (name, company_name, role, phone, email, linkedin_url, notes) VALUES (?,?,?,?,?,?,?) $contactUpsert");
        $stmt->execute([$data['name'], $data['company_name'], $data['role'] ?? null, $data['phone'] ?? null,
                        $data['email'] ?? null, $data['linkedin_url'] ?? null, $data['notes'] ?? null]);
        // lastInsertId() says nothing useful after an upsert that updated: look the row up.
        $find = $db->prepare("SELECT id FROM contacts WHERE name = ? AND company_name = ?");
        $find->execute([$data['name'], $data['company_name']]);
        echo json_encode(['id' => (int)$find->fetchColumn()]);

    } elseif (preg_match('#^contacts/(\d+)$#', $route, $m) && $method === 'PUT') {
        $data = body();
        if (empty($data['name']) || empty($data['company_name'])) fail(400, 'a contact needs name and company_name');
        if (!exists($db, 'contacts', $m[1])) fail(404, 'no such contact');
        $db->prepare("UPDATE contacts SET name=?, company_name=?, role=?, phone=?, email=?, linkedin_url=?, notes=? WHERE id=?")
           ->execute([$data['name'], $data['company_name'], $data['role'] ?? null, $data['phone'] ?? null,
                      $data['email'] ?? null, $data['linkedin_url'] ?? null, $data['notes'] ?? null, $m[1]]);
        echo json_encode(['ok' => true]);

    } elseif (preg_match('#^contacts/(\d+)$#', $route, $m) && $method === 'DELETE') {
        $stmt = $db->prepare("DELETE FROM contacts WHERE id = ?");
        $stmt->execute([$m[1]]);
        if ($stmt->rowCount() === 0) fail(404, 'no such contact');
        echo json_encode(['ok' => true]);

    } elseif ($route === 'stats' && $method === 'GET') {
        $stats = [];
        $stats['total'] = $db->query("SELECT COUNT(*) FROM jobs")->fetchColumn();
        $stats['by_status'] = $db->query("SELECT status, COUNT(*) as count FROM jobs GROUP BY status")->fetchAll();
        $stats['by_source'] = $db->query("SELECT source, COUNT(*) as count FROM jobs GROUP BY source ORDER BY count DESC")->fetchAll();
        $stats['avg_match'] = $db->query("SELECT ROUND(AVG(CASE WHEN match_score > 10 THEN match_score / 10.0 ELSE match_score END), 1) FROM jobs WHERE match_score IS NOT NULL")->fetchColumn();
        $stats['contacts_count'] = $db->query("SELECT COUNT(*) FROM contacts")->fetchColumn();
        // What this API can do (crek-db.mjs reads it): an older api.php has no features, so the
        // plugin searches on its side and never sends it posting_text.
        $hasPosting = crek_has_posting($db, $sqlite);
        $stats['features'] = array_merge(['append', 'search_urls', 'paging', 'flags'], $hasPosting ? ['search_posting', 'posting_text'] : []);
        $stats['posting_text'] = ['column' => $hasPosting,
            'rows_with_text' => $hasPosting ? (int)$db->query("SELECT COUNT(*) FROM jobs WHERE posting_text IS NOT NULL AND posting_text <> ''")->fetchColumn() : 0];
        echo json_encode($stats);

    } else {
        fail(404, 'Not found');
    }
} catch (Throwable $e) {
    if ($db->inTransaction()) $db->rollBack();
    // The details go to the server log, not to the client: they can name tables, columns and paths.
    error_log('crek api.php: ' . $method . ' ' . $route . ': ' . $e->getMessage());
    fail(500, 'database error (details in the server log)');
}
