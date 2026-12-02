"""Small helpers shared by the distill-and-archive scripts (standard library only).

Every script that reads or writes shelves goes through `nb` instead of touching shelf files, so the
notebook tool keeps owning its format, caps and locks. The one exception is archive_shelves.py, which
must copy and delete the shelf files themselves and therefore needs the notebooks directory.
"""
import json, os, subprocess

DEFAULT_STATE = '~/.kookr/playbook-state/oss-pr-lessons-to-notebooks'


def expand(p):
    return os.path.abspath(os.path.expanduser(p))


def notebooks_dir(arg=None):
    """The notebooks directory: --notebooks-dir, else $NB_DIR, else what `nb path` reports, else ~/.kookr/notebooks."""
    if arg:
        return expand(arg)
    if os.environ.get('NB_DIR'):
        return expand(os.environ['NB_DIR'])
    try:
        out = subprocess.run(['nb', 'path'], capture_output=True, text=True).stdout.strip()
        if out:
            return expand(out)
    except OSError:
        pass
    return expand('~/.kookr/notebooks')


def nb_env(nbdir_arg):
    """Environment for `nb` calls. --notebooks-dir is passed through NB_DIR so nb and the script agree."""
    env = dict(os.environ)
    if nbdir_arg:
        env['NB_DIR'] = expand(nbdir_arg)
    return env


def nb_show(shelf, env=None, strict=False):
    """Returns the parsed `nb show <shelf> --json` object, or {'entries': [], 'exists': False} when unreadable.

    With strict=True a failing `nb` or unreadable output raises RuntimeError instead, so a caller that
    must not mistake a broken `nb` for an empty shelf can stop.
    """
    r = subprocess.run(['nb', 'show', shelf, '--json'], capture_output=True, text=True, env=env)
    if strict and r.returncode != 0:
        raise RuntimeError(f'nb show {shelf} failed (exit {r.returncode}): {(r.stderr or r.stdout).strip()[:100]}')
    try:
        d = json.loads(r.stdout)
    except ValueError:
        if strict:
            raise RuntimeError(f'nb show {shelf} printed no readable JSON')
        return {'entries': [], 'exists': False}
    if isinstance(d, list):
        d = d[0] if d else {'entries': [], 'exists': False}
    d.setdefault('entries', [])
    d.setdefault('exists', bool(d['entries']))
    return d


def load_json(path, default=None):
    if not os.path.exists(path):
        return default
    with open(path) as f:
        return json.load(f)


def save_json(path, obj):
    """Atomic write, so a crash never leaves a half-written state file."""
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    tmp = path + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(obj, f, indent=1)
    os.replace(tmp, path)
