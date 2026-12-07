"""Find a lock taken twice along one call path in a PHP file.

Two bugs in this project were the same shape: a function took a lock, called
another function, and that function took the same lock again. flock() is per file
description, so the inner attempt fails and the outer code silently does nothing
(or, with a blocking lock, deadlocks).

Static approximation: functions are split by brace matching, lock variables are
resolved through their fopen() assignment, and the call graph is walked for
reachable functions that take the same lock.
"""
import re
import sys
import tempfile
import os


def strip_comments(src):
    out = []
    i, n = 0, len(src)
    state = 'code'
    while i < n:
        c = src[i]
        if state == 'code':
            if c == '/' and i + 1 < n and src[i + 1] == '/':
                state = 'line'
                i += 2
                continue
            if c == '#':
                state = 'line'
                i += 1
                continue
            if c == '/' and i + 1 < n and src[i + 1] == '*':
                state = 'block'
                i += 2
                continue
            if c == "'":
                state = 'single'
            elif c == '"':
                state = 'double'
            out.append(c)
        elif state == 'line':
            if c == '\n':
                state = 'code'
                out.append(c)
        elif state == 'block':
            if c == '*' and i + 1 < n and src[i + 1] == '/':
                state = 'code'
                i += 2
                continue
        elif state in ('single', 'double'):
            out.append(c)
            if c == '\\':
                if i + 1 < n:
                    out.append(src[i + 1])
                    i += 2
                    continue
            elif (state == 'single' and c == "'") or (state == 'double' and c == '"'):
                state = 'code'
        i += 1
    return ''.join(out)


def find_functions(src):
    funcs = {}
    for m in re.finditer(r'function\s+([A-Za-z_]\w*)\s*\(', src):
        name = m.group(1)
        brace = src.find('{', m.end())
        if brace < 0:
            continue
        depth = 0
        i = brace
        while i < len(src):
            if src[i] == '{':
                depth += 1
            elif src[i] == '}':
                depth -= 1
                if depth == 0:
                    break
            i += 1
        funcs[name] = src[brace:i + 1]
    return funcs


FOPEN_RE = re.compile(r"(\$[A-Za-z_]\w*)\s*=\s*@?fopen\(([^;]*)\)")
FLOCK_RE = re.compile(r"flock\s*\(\s*(\$[A-Za-z_]\w*)\s*,\s*([^)]*)\)")
LOCK_LITERAL = re.compile(r"'[^']*?([A-Za-z0-9_.-]+\.lock)'")
CALL_RE = re.compile(r'\b([A-Za-z_]\w*)\s*\(')

KEYWORDS = {
    'if', 'for', 'foreach', 'while', 'switch', 'function', 'return', 'array',
    'isset', 'empty', 'unset', 'list', 'echo', 'print', 'json_encode',
    'json_decode', 'preg_match', 'preg_replace', 'sprintf', 'count', 'max',
    'min', 'strlen', 'substr', 'strpos', 'trim', 'explode', 'implode', 'in_array',
    'file_exists', 'is_file', 'is_dir', 'file_get_contents', 'file_put_contents',
    'fopen', 'fclose', 'fread', 'fwrite', 'fsockopen', 'usleep', 'sleep',
    'microtime', 'time', 'date', 'hash_file', 'hash_equals', 'bin2hex',
    'random_bytes', 'chmod', 'rename', 'unlink', 'copy', 'mkdir', 'exec',
    'function_exists', 'ini_get', 'getenv', 'strtoupper', 'str_replace',
    'strtolower', 'array_map', 'array_slice', 'array_diff', 'array_values',
    'array_intersect_key', 'array_flip', 'array_filter', 'array_key_exists',
    'htmlspecialchars', 'header', 'http_response_code', 'set_time_limit',
    'ignore_user_abort', 'fastcgi_finish_request', 'flock', 'feof', 'trim',
    'is_array', 'is_string', 'json_last_error', 'preg_split', 'array_splice',
}


def analyse(src):
    src = strip_comments(src)
    funcs = find_functions(src)
    locks, calls = {}, {}
    for name, body in funcs.items():
        varmap = {}
        for m in FOPEN_RE.finditer(body):
            lm = LOCK_LITERAL.search(m.group(2))
            if lm:
                varmap[m.group(1)] = lm.group(1)
        held = set()
        for m in FLOCK_RE.finditer(body):
            if 'LOCK_UN' in m.group(2):
                continue
            var = m.group(1)
            if var in varmap:
                held.add(varmap[var])
        locks[name] = held
        calls[name] = {c for c in CALL_RE.findall(body) if c in funcs and c not in KEYWORDS}

    problems = []

    def walk(fn, want, chain, seen):
        for callee in sorted(calls.get(fn, ())):
            if callee in seen:
                continue
            if want in locks.get(callee, ()):
                problems.append((fn, want, chain + [callee]))
            walk(callee, want, chain + [callee], seen | {callee})

    for fn, held in locks.items():
        for lock in held:
            walk(fn, lock, [fn], {fn})
    return problems, len(funcs), sum(len(v) for v in locks.values())


BAD = """<?php
function handle() {
    $lock = fopen($dir . '/rotate.lock', 'c');
    if (!flock($lock, LOCK_EX | LOCK_NB)) { return; }
    rotate();
    flock($lock, LOCK_UN); fclose($lock);
}
function rotate() {
    $lock = fopen($dir . '/rotate.lock', 'c');
    flock($lock, LOCK_EX | LOCK_NB);
    fclose($lock);
}
"""


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else 'php-relay/index.php'
    problems, nfuncs, nlocks = analyse(open(path, encoding='utf-8').read())

    # Self-test: the historical shape must be caught, or this check is worthless.
    with tempfile.NamedTemporaryFile('w', suffix='.php', delete=False, encoding='utf-8') as fh:
        fh.write(BAD)
        bad_path = fh.name
    try:
        bad, _, _ = analyse(open(bad_path, encoding='utf-8').read())
    finally:
        os.unlink(bad_path)
    if not bad:
        print('SELF-TEST FAILED: the known-bad sample was not detected')
        return 2

    if problems:
        print('NESTED LOCKS')
        for fn, lock, chain in problems:
            print(f'  {fn} holds {lock}, reaches ' + ' -> '.join(chain))
        return 1
    print(f'no nested locks ({nfuncs} functions, {nlocks} locks; self-test ok)')
    return 0


if __name__ == '__main__':
    sys.exit(main())
