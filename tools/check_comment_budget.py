"""Keeps tracked code files under a comment budget (--limit, default 10%).
Run from a repo root: python check_comment_budget.py [--flags].
"""

import argparse
import io
import os
import re
import shutil
import subprocess
import sys
import tempfile
import token
import tokenize

DEFAULT_LIMIT = 0.10

EXT_LANG = {
    '.py': 'python',
    '.js': 'js', '.jsx': 'js', '.mjs': 'js', '.cjs': 'js',
    '.ts': 'ts', '.tsx': 'ts', '.as': 'as',
    '.java': 'java', '.cs': 'cs',
    '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.hpp': 'cpp',
    '.gdshader': 'shader', '.shader': 'shader', '.glsl': 'glsl',
    '.lua': 'lua', '.gd': 'gd',
    '.html': 'html', '.htm': 'html',
    '.css': 'css', '.scss': 'css',
    '.sh': 'sh', '.ps1': 'ps1',
}

SKIP_DIRS = (
    'node_modules', '.git', 'dist', 'build', 'out', 'target', 'vendor',
    'third_party', 'third-party', 'external', 'archive', 'scratchpad',
    'worktrees', '.scratch', '.tmp',
    'other games reference material', 'example games to learn from',
    'reference-material',
    'reference material-NOT LICENSE SAFE DONT COPY-grok bot',
    'official-docs-mirror-en-us',
)


def _nonspace(text):
    return sum(1 for ch in text if not ch.isspace())


def _line_end(text, pos):
    j = text.find('\n', pos)
    return len(text) if j < 0 else j


_DOCSTRING_PREV = frozenset((token.NEWLINE, token.INDENT, token.DEDENT, token.ENCODING))
_PY_STRING = re.compile(r"[A-Za-z]{0,2}('''|\"\"\"|'|\")")


def _docstring_body(source):
    m = _PY_STRING.match(source)
    if m is None:
        return source
    quote = m.group(1)
    body = source[m.end():]
    if body.endswith(quote):
        body = body[:-len(quote)]
    return body


def _hash_fallback(text):
    total = 0
    for line in text.splitlines():
        pos = line.find('#')
        if pos >= 0:
            total += _nonspace(line[pos + 1:])
    return total


def scan_python(text):
    comment = 0
    prev = None
    try:
        for tok in tokenize.generate_tokens(io.StringIO(text).readline):
            if tok.type == token.COMMENT:
                comment += _nonspace(tok.string[1:])
            elif tok.type == token.STRING and (
                    prev is None or prev.type in _DOCSTRING_PREV):
                comment += _nonspace(_docstring_body(tok.string))
            if tok.type != token.NL and tok.type != token.COMMENT:
                prev = tok
    except (tokenize.TokenError, SyntaxError, ValueError):
        return _hash_fallback(text)
    return comment


_JS_REGEX_KEYWORDS = frozenset((
    'return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void',
    'instanceof', 'do', 'else', 'yield', 'await',
))
_JS_REGEX_PUNCT = frozenset('(,=:[]!&|?{};+-*%<>~^')


def _regex_allowed(prev):
    return (prev == ''
            or prev in _JS_REGEX_KEYWORDS
            or (len(prev) == 1 and prev in _JS_REGEX_PUNCT))


def _skip_quoted(text, pos, escapes):
    quote = text[pos]
    n = len(text)
    pos += 1
    while pos < n:
        c = text[pos]
        if c in escapes and pos + 1 < n:
            pos += 2
        elif c == quote or c == '\n':
            return pos + 1
        else:
            pos += 1
    return n


def _skip_cs_verbatim(text, pos):
    n = len(text)
    pos += 1
    while pos < n:
        if text.startswith('""', pos):
            pos += 2
        elif text[pos] == '"':
            return pos + 1
        else:
            pos += 1
    return n


def _skip_regex(text, pos):
    n = len(text)
    pos += 1
    in_class = False
    while pos < n:
        c = text[pos]
        if c == '\\':
            pos += 2
        elif c == '\n':
            return pos
        elif in_class:
            in_class = c != ']'
            pos += 1
        elif c == '[':
            in_class = True
            pos += 1
        elif c == '/':
            return pos + 1
        else:
            pos += 1
    return n


def scan_cfamily(text, flavor):
    n = len(text)
    comment = 0
    pos = 0
    prev = ''
    in_template = False
    template_braces = []
    while pos < n:
        c = text[pos]
        if in_template:
            if c == '\\':
                pos += 2
                continue
            if c == '`':
                in_template = False
                prev = '`'
                pos += 1
                continue
            if c == '$' and text.startswith('${', pos):
                template_braces.append(0)
                prev = ''
                in_template = False
                pos += 2
                continue
            pos += 1
            continue
        if c in ' \t\r\n\f\v':
            pos += 1
            continue
        if c == '/' and text.startswith('//', pos):
            j = _line_end(text, pos)
            comment += _nonspace(text[pos + 2:j])
            pos = j
            continue
        if c == '/' and text.startswith('/*', pos):
            j = text.find('*/', pos + 2)
            if j < 0:
                comment += _nonspace(text[pos + 2:])
                return comment
            comment += _nonspace(text[pos + 2:j])
            pos = j + 2
            continue
        if flavor == 'cs' and c == '@' and text.startswith('"@', pos):
            pos = _skip_cs_verbatim(text, pos + 1)
            prev = '"'
            continue
        if c == '"' or c == "'":
            pos = _skip_quoted(text, pos, '\\')
            prev = '"'
            continue
        if flavor == 'js' and c == '`':
            in_template = True
            pos += 1
            continue
        if c == '/' and _regex_allowed(prev):
            pos = _skip_regex(text, pos)
            prev = '"'
            continue
        if c == '}' and template_braces:
            if template_braces[-1] == 0:
                template_braces.pop()
                in_template = True
            else:
                template_braces[-1] -= 1
            prev = '`'
            pos += 1
            continue
        if c == '{' and template_braces:
            template_braces[-1] += 1
            prev = c
            pos += 1
            continue
        if c.isalpha() or c == '_' or c == '$':
            j = pos + 1
            while j < n and (text[j].isalnum() or text[j] in '_$'):
                j += 1
            prev = text[pos:j]
            pos = j
            continue
        if c.isdigit():
            j = pos + 1
            while j < n and (text[j].isalnum() or text[j] in '._'):
                j += 1
            prev = '0'
            pos = j
            continue
        prev = c
        pos += 1
    return comment


_LUA_LONG_OPEN = re.compile(r"\[=*\[")


def _lua_close(level):
    return ']' + '=' * level + ']'


def scan_lua(text):
    comment = 0
    n = len(text)
    pos = 0
    while pos < n:
        c = text[pos]
        if c == '-' and text.startswith('--', pos):
            m = _LUA_LONG_OPEN.match(text, pos + 2)
            if m is None:
                j = _line_end(text, pos)
                comment += _nonspace(text[pos + 2:j])
                pos = j
                continue
            level = m.end() - m.start() - 2
            close = _lua_close(level)
            j = text.find(close, m.end())
            if j < 0:
                comment += _nonspace(text[m.end():])
                return comment
            comment += _nonspace(text[m.end():j])
            pos = j + level + 2
            continue
        if c == '"' or c == "'":
            pos = _skip_quoted(text, pos, '\\')
            continue
        if c == '[':
            m = _LUA_LONG_OPEN.match(text, pos)
            if m is not None:
                level = m.end() - m.start() - 2
                close = _lua_close(level)
                j = text.find(close, m.end())
                pos = n if j < 0 else j + level + 2
                continue
        pos += 1
    return comment


# in sh a # opens a comment only where a word could start
_SH_WORD_START = frozenset(' \t\r\n;&(){}|<>`')


def _skip_ps1_single(text, pos):
    n = len(text)
    pos += 1
    while pos < n:
        if text.startswith("''", pos):
            pos += 2
        elif text[pos] == "'" or text[pos] == '\n':
            return pos + 1
        else:
            pos += 1
    return n


def scan_hash(text, flavor):
    comment = 0
    n = len(text)
    pos = 0
    prev = '\n'
    while pos < n:
        c = text[pos]
        if flavor == 'ps1' and c == '<' and text.startswith('<#', pos):
            j = text.find('#>', pos + 2)
            if j < 0:
                comment += _nonspace(text[pos + 2:])
                return comment
            comment += _nonspace(text[pos + 2:j])
            pos = j + 2
            prev = '\n'
            continue
        if c == '#':
            if flavor == 'sh' and prev not in _SH_WORD_START:
                prev = c
                pos += 1
                continue
            j = _line_end(text, pos)
            comment += _nonspace(text[pos + 1:j])
            pos = j
            prev = '\n'
            continue
        if flavor == 'gd' and text.startswith('"""', pos):
            j = text.find('"""', pos + 3)
            pos = n if j < 0 else j + 3
            prev = '"'
            continue
        if c == '"':
            pos = _skip_quoted(text, pos, '`' if flavor == 'ps1' else '\\')
            prev = '"'
            continue
        if c == "'":
            if flavor == 'ps1':
                pos = _skip_ps1_single(text, pos)
            elif flavor == 'sh':
                pos = _skip_quoted(text, pos, '')
            else:
                pos = _skip_quoted(text, pos, '\\')
            prev = '"'
            continue
        prev = c
        pos += 1
    return comment


def scan_html(text):
    comment = 0
    n = len(text)
    pos = 0
    while pos < n:
        if text.startswith('<!--', pos):
            j = text.find('-->', pos + 4)
            if j < 0:
                comment += _nonspace(text[pos + 4:])
                return comment
            comment += _nonspace(text[pos + 4:j])
            pos = j + 3
            continue
        pos += 1
    return comment


def scan_css(text):
    comment = 0
    n = len(text)
    pos = 0
    while pos < n:
        c = text[pos]
        if c == '/' and text.startswith('/*', pos):
            j = text.find('*/', pos + 2)
            if j < 0:
                comment += _nonspace(text[pos + 2:])
                return comment
            comment += _nonspace(text[pos + 2:j])
            pos = j + 2
            continue
        if c == '/' and text.startswith('//', pos) and (pos == 0 or text[pos - 1] != ':'):
            j = _line_end(text, pos)
            comment += _nonspace(text[pos + 2:j])
            pos = j
            continue
        if c == '"' or c == "'":
            pos = _skip_quoted(text, pos, '\\')
            continue
        pos += 1
    return comment


def measure_text(text, ext):
    lang = EXT_LANG[ext]
    if lang == 'python':
        comment = scan_python(text)
    elif lang in ('js', 'ts', 'as'):
        comment = scan_cfamily(text, 'js')
    elif lang == 'cs':
        comment = scan_cfamily(text, 'cs')
    elif lang in ('java', 'c', 'cpp', 'shader', 'glsl'):
        comment = scan_cfamily(text, 'c')
    elif lang == 'lua':
        comment = scan_lua(text)
    elif lang in ('gd', 'sh', 'ps1'):
        comment = scan_hash(text, lang)
    elif lang == 'html':
        comment = scan_html(text)
    else:
        comment = scan_css(text)
    return comment, _nonspace(text)


def _in_skip_dirs(path):
    parts = path.lower().split('/')
    for name in SKIP_DIRS:
        segs = name.lower().split('/')
        width = len(segs)
        for start in range(len(parts) - width + 1):
            if parts[start:start + width] == segs:
                return True
    return False


def _has_generated_marker(data):
    head = data[:65536].decode('utf-8-sig', 'replace')
    for line in head.splitlines()[:5]:
        if 'generated file' in line.lower():
            return True
    return False


def _read_exclude_list(path):
    entries = []
    with open(path, 'r', encoding='utf-8-sig') as fh:
        for line in fh:
            entry = line.strip()
            if entry and not entry.startswith('#'):
                entries.append(entry)
    return entries


def run_check(limit, excludes, show_all, by_dir, only_files):
    try:
        proc = subprocess.run(['git', 'ls-files', '-z'],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except OSError:
        print('error: git is not available; run inside a repository.', file=sys.stderr)
        return 2
    if proc.returncode != 0:
        print('error: not a git repository (run from the repo root).', file=sys.stderr)
        return 2
    if only_files:
        rels = [p.replace('\\', '/') for p in only_files]
        for rel in rels:
            if not os.path.isfile(rel):
                print(f'error: --file {rel} does not exist.', file=sys.stderr)
                return 2
    else:
        rels = [os.fsdecode(raw).replace('\\', '/')
                for raw in proc.stdout.split(b'\x00') if raw]
    exclude_lower = [x.lower() for x in excludes if x]
    results = []
    skipped_dirs = skipped_generated = skipped_binary = skipped_blank = 0
    for rel in rels:
        ext = os.path.splitext(rel)[1].lower()
        if ext not in EXT_LANG:
            continue
        low = rel.lower()
        if _in_skip_dirs(rel) or any(x in low for x in exclude_lower):
            skipped_dirs += 1
            continue
        try:
            with open(rel, 'rb') as fh:
                data = fh.read()
        except OSError:
            continue
        if b'\x00' in data[:8192]:
            skipped_binary += 1
            continue
        if _has_generated_marker(data):
            skipped_generated += 1
            continue
        text = data.decode('utf-8-sig', 'replace')
        comment, total = measure_text(text, ext)
        if total == 0:
            skipped_blank += 1
            continue
        results.append((rel, comment / total, comment, total))
    results.sort(key=lambda item: (-item[1], item[0]))
    violations = [item for item in results if item[1] > limit]
    for rel, ratio, comment, total in (results if show_all else violations):
        print(f'{rel}  {ratio * 100:.2f}%  ({comment} / {total})')
    if by_dir and violations:
        per_dir = {}
        for rel, _ratio, _c, _t in violations:
            top = rel.split('/', 1)[0] if '/' in rel else '(root)'
            per_dir[top] = per_dir.get(top, 0) + 1
        print()
        for top, count in sorted(per_dir.items(), key=lambda kv: (-kv[1], kv[0])):
            print(f'  {top}: {count}')
    langs = len({EXT_LANG[os.path.splitext(item[0])[1].lower()] for item in results})
    print(f'checked {len(results)} files ({langs} by language), skipped '
          f'{skipped_generated} generated, {skipped_dirs} in skipped dirs, '
          f'{skipped_binary} binary, {len(violations)} over {limit * 100:.2f}%')
    return 1 if violations else 0


_PY_SAMPLE = (
    '"""Module doc.\n'
    'Line two."""\n'
    'class A:\n'
    '    """Class doc."""\n'
    '    def f(self):\n'
    '        s = "has # not comment"\n'
    '        # real comment\n'
    '        return s\n'
)
_JS_SAMPLE = (
    '// x\n'
    'const s = "a // b";\n'
    'const re = /a\\/\\/b/;\n'
    'const t = `/* not a comment */ ${n /* real comment */} end`;\n'
    '/* y */\n'
)
_TS_SAMPLE = 'const r = a / b // c\n'
_LUA_SAMPLE = (
    '-- x\n'
    'local s = "has -- not comment"\n'
    'local t = [[str]]\n'
    '--[[ y ]]\n'
    '--[==[ deep ]==]\n'
)
_SH_SAMPLE = (
    '#!/bin/sh\n'
    'echo "has # not comment"\n'
    '# x\n'
)
_PS1_SAMPLE = '<# a #>\n$x = 1\n$y = 2 # t\n'
_HTML_SAMPLE = '<p>hi</p>\n<!-- a -->\n'
_CSS_SAMPLE = 'a { color: red } /* x */\n'
_GD_SAMPLE = '"""doc"""\n# c\n'

SELFTEST_CASES = (
    ('sample.py', _PY_SAMPLE, 38, 94),
    ('sample.js', _JS_SAMPLE, 13, 86),
    ('sample.ts', _TS_SAMPLE, 1, 13),
    ('sample.lua', _LUA_SAMPLE, 6, 62),
    ('sample.sh', _SH_SAMPLE, 9, 31),
    ('sample.ps1', _PS1_SAMPLE, 2, 15),
    ('sample.html', _HTML_SAMPLE, 1, 17),
    ('sample.css', _CSS_SAMPLE, 1, 17),
    ('sample.gd', _GD_SAMPLE, 1, 11),
)


def run_selftest():
    tmp = tempfile.mkdtemp(prefix='ccb_selftest_')
    failures = 0
    try:
        for name, sample, want_comment, want_total in SELFTEST_CASES:
            path = os.path.join(tmp, name)
            with open(path, 'w', encoding='utf-8', newline='') as fh:
                fh.write(sample)
            with open(path, 'rb') as fh:
                data = fh.read()
            got = measure_text(data.decode('utf-8-sig', 'replace'),
                               os.path.splitext(name)[1])
            if got != (want_comment, want_total):
                failures += 1
                print(f'FAIL {name}: expected comment={want_comment} total={want_total}, '
                      f'got comment={got[0]} total={got[1]}')
                print(sample)
        if failures:
            print(f'selftest: {failures}/{len(SELFTEST_CASES)} samples failed')
            return 1
        print(f'selftest: {len(SELFTEST_CASES)} samples ok')
        return 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def build_parser():
    ap = argparse.ArgumentParser(
        description='Fail when a tracked code file is more than --limit comments by characters.')
    ap.add_argument('--limit', type=float, default=DEFAULT_LIMIT,
                    help=f'max comment share (default {DEFAULT_LIMIT * 100:.2f}%%)')
    ap.add_argument('--exclude', action='append', default=[], metavar='DIR',
                    help='extra skip substring on the path, repeatable')
    ap.add_argument('--exclude-file', action='append', default=[], metavar='PATH',
                    help='skip this path substring, repeatable')
    ap.add_argument('--exclude-list', metavar='FILE',
                    help='skip path substrings read from FILE, one per line, # comments')
    ap.add_argument('--file', action='append', default=[], metavar='PATH',
                    help='check only these files, repeatable, relative to the repo root')
    ap.add_argument('--all', action='store_true',
                    help='print every checked file, not just violators')
    ap.add_argument('--by-dir', action='store_true',
                    help='print violation counts per top-level directory')
    ap.add_argument('--selftest', action='store_true',
                    help='run the built-in self-test and exit')
    return ap


def main(argv=None):
    args = build_parser().parse_args(argv)
    if args.selftest:
        return run_selftest()
    if not args.limit >= 0:
        print('error: --limit must be >= 0', file=sys.stderr)
        return 2
    excludes = list(args.exclude) + list(args.exclude_file)
    if args.exclude_list:
        try:
            excludes += _read_exclude_list(args.exclude_list)
        except OSError:
            print(f'error: cannot read --exclude-list {args.exclude_list}',
                  file=sys.stderr)
            return 2
    return run_check(args.limit, excludes, args.all, args.by_dir, args.file)


if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(errors='replace')
    sys.stderr.reconfigure(errors='replace')


if __name__ == '__main__':
    sys.exit(main())