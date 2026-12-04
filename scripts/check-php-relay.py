"""Static checks for the PHP relay.

PHP is not installed on the build host, so this does what can be done without a
runtime: verify bracket balance with a real scanner and confirm the pieces the
relay must contain are present.

The first versions of this file tried to strip strings and comments with regexes
and reported two false "UNBALANCED" results on a file that was fine -- `//`
inside `https://` swallowed the rest of the line, including real closing braces.
Hence the explicit character scanner below.
"""
import sys

path = sys.argv[1] if len(sys.argv) > 1 else 'php-relay/index.php'
src = open(path, encoding='utf-8').read()

OPEN = {'{': '}', '(': ')', '[': ']'}
CLOSE = {v: k for k, v in OPEN.items()}

stack = []
problems = []
state = 'code'          # code | line | block | single | double
escaped = False
line = 1
i = 0
n = len(src)

while i < n:
    ch = src[i]

    if state == 'line':
        if ch == '\n':
            state = 'code'
        i += 1
        continue

    if state == 'block':
        if ch == '*' and i + 1 < n and src[i + 1] == '/':
            state = 'code'
            i += 2
            continue
        if ch == '\n':
            line += 1
        i += 1
        continue

    if state in ('single', 'double'):
        if escaped:
            escaped = False
        elif ch == '\\':
            escaped = True
        elif (state == 'single' and ch == "'") or (state == 'double' and ch == '"'):
            state = 'code'
        elif ch == '\n':
            line += 1
        i += 1
        continue

    # state == 'code'
    if ch == '/' and i + 1 < n and src[i + 1] == '*':
        state = 'block'
        i += 2
        continue
    if ch == '/' and i + 1 < n and src[i + 1] == '/':
        state = 'line'
        i += 2
        continue
    if ch == '#':
        state = 'line'
        i += 1
        continue
    if ch == "'":
        state = 'single'
        i += 1
        continue
    if ch == '"':
        state = 'double'
        i += 1
        continue
    if ch in OPEN:
        stack.append((ch, line))
    elif ch in CLOSE:
        if not stack:
            problems.append(f'line {line}: unmatched {ch}')
        else:
            open_ch, open_line = stack.pop()
            if open_ch != CLOSE[ch]:
                problems.append(f'line {line}: {ch} closes {open_ch} opened on line {open_line}')
    elif ch == '\n':
        line += 1
    i += 1

for open_ch, open_line in stack:
    problems.append(f'line {open_line}: unclosed {open_ch}')

if problems:
    print('BRACKET PROBLEMS')
    for p in problems[:10]:
        print('  ' + p)
    sys.exit(1)
print('brackets balanced')

CHECKS = {
    'opens with <?php': src.lstrip().startswith('<?php'),
    'healthz answered locally': "'/healthz'" in src,
    'v1 relay route': "'/v1'" in src,
    'no short echo tag': '<?=' not in src,
    'no closing tag': not src.rstrip().endswith('?>'),
}

# Two shapes exist under php-relay/ and they are checked for different things:
#   index.php    forwards to an external upstream over curl
#   zen-node.php runs zen-direct locally and talks to it over a raw socket
if 'curl_init' in src:
    CHECKS.update({
        'curl used': True,
        'streams the body': 'CURLOPT_WRITEFUNCTION' in src,
        'passes upstream headers': 'CURLOPT_HEADERFUNCTION' in src,
        'TLS verification on': 'CURLOPT_SSL_VERIFYPEER => true' in src,
    })
if 'zen_ensure_running' in src:
    CHECKS.update({
        'spawns a background process': 'nohup' in src,
        'guards against double start': 'flock' in src,
        'waits for the local port': 'zen_alive' in src,
        'reports host caps': 'zen_can_spawn' in src,
    })

bad = 0
for name, ok in CHECKS.items():
    print(('ok   ' if ok else 'MISS ') + name)
    if not ok:
        bad = 1

sys.exit(1 if bad else 0)
