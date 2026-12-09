"""Unit test for the pure-PHP tar.gz extractor inside php-relay/index.php.

PHP-only hosts may have no `tar` and no `phar`, so the relay ships its own
gzopen + 512-byte-header extractor. This test does not trust a reimplementation:
it slices the shipped function out of index.php, runs it under the real PHP CLI
against a fixture tarball built here, and checks the extracted bytes.

Requires `php` on PATH (CI installs php-cli). Exits non-zero on any mismatch.
"""
import io
import os
import subprocess
import sys
import tarfile
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INDEX = os.path.join(ROOT, 'php-relay', 'index.php')
MEMBER = 'opencode2api_v1.5.2_linux_amd64/opencode2api'


def extract_function(src):
    begin = src.index('// BEGIN tar_extract_single')
    end = src.index('// END tar_extract_single')
    body = src[begin:end]
    return body


def build_tar(path, target_bytes, include_target=True, trailing=True):
    with tarfile.open(path, 'w:gz', format=tarfile.USTAR_FORMAT) as tf:
        decoy = b'this is not the binary\n' * 37
        info = tarfile.TarInfo('opencode2api_v1.5.2_linux_amd64/README.md')
        info.size = len(decoy)
        info.mode = 0o644
        tf.addfile(info, io.BytesIO(decoy))

        if include_target:
            info = tarfile.TarInfo(MEMBER)
            info.size = len(target_bytes)
            info.mode = 0o755
            tf.addfile(info, io.BytesIO(target_bytes))

        if trailing:
            tail = b'trailing member\n' * 11
            info = tarfile.TarInfo('opencode2api_v1.5.2_linux_amd64/LICENSE')
            info.size = len(tail)
            info.mode = 0o644
            tf.addfile(info, io.BytesIO(tail))


def run_php(php, harness, tgz, member, dest):
    return subprocess.run(
        [php, harness, tgz, member, dest],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=60,
    )


def main():
    php = os.environ.get('PHP_BIN', 'php')
    src = open(INDEX, encoding='utf-8').read()
    function_src = extract_function(src)
    if 'function tar_extract_single' not in function_src:
        print('FAIL: tar_extract_single markers are missing')
        return 2

    failures = []

    with tempfile.TemporaryDirectory() as tmp:
        harness = os.path.join(tmp, 'harness.php')
        open(harness, 'w', encoding='utf-8', newline='\n').write(
            '<?php\n' + function_src + '\n'
            + '$ok = tar_extract_single($argv[1], $argv[2], $argv[3]);\n'
            + 'echo $ok ? "OK" : "FAIL";\n'
            + 'exit($ok ? 0 : 3);\n'
        )

        # 1. A 200 KB payload that is not a multiple of 512 exercises tar padding.
        target = bytes((i * 131 + 7) & 0xFF for i in range(200007))
        tgz = os.path.join(tmp, 'fixture.tar.gz')
        build_tar(tgz, target)
        dest = os.path.join(tmp, 'out.bin')
        r = run_php(php, harness, tgz, MEMBER, dest)
        if r.returncode != 0 or r.stdout.strip() != b'OK':
            failures.append('target member was not extracted: rc=%d out=%r err=%r'
                            % (r.returncode, r.stdout[:80], r.stderr[:200]))
        elif not os.path.isfile(dest) or open(dest, 'rb').read() != target:
            failures.append('extracted bytes differ from the target member')
        elif os.path.exists(dest + '.part'):
            failures.append('a .part file was left behind')

        # 2. A member that is not in the tarball must be refused, not guessed.
        missing = os.path.join(tmp, 'missing.bin')
        r = run_php(php, harness, tgz, 'opencode2api_v1.5.2_linux_amd64/nope', missing)
        if r.returncode == 0 or r.stdout.strip() != b'FAIL':
            failures.append('missing member returned success: rc=%d out=%r'
                            % (r.returncode, r.stdout[:80]))
        if os.path.isfile(missing):
            failures.append('missing member still created a destination file')

        # 3. A truncated stream must fail cleanly.
        trunc = os.path.join(tmp, 'trunc.tar.gz')
        with open(tgz, 'rb') as fh:
            blob = fh.read()
        with open(trunc, 'wb') as fh:
            fh.write(blob[: max(16, len(blob) // 3)])
        dest3 = os.path.join(tmp, 'trunc.bin')
        r = run_php(php, harness, trunc, MEMBER, dest3)
        if r.returncode == 0:
            failures.append('truncated tarball returned success')

    if failures:
        print('FAIL')
        for f in failures:
            print('  ' + f)
        return 1

    print('ok: extractor round-trips the target, refuses missing members and truncation')
    return 0


if __name__ == '__main__':
    sys.exit(main())
