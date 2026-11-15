"""Verify public artifact integrity, links, required guide surfaces and exposure."""
from html.parser import HTMLParser
import hashlib
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parent / 'dist'
manifest = json.loads((ROOT / 'manifest.json').read_text())
allowed = set(manifest['assets']) | {'manifest.json'}
if {p.name for p in ROOT.iterdir()} != allowed:
    raise SystemExit('Unexpected published file')
for name, digest in manifest['assets'].items():
    if hashlib.sha256((ROOT / name).read_bytes()).hexdigest() != digest:
        raise SystemExit('Asset hash mismatch: ' + name)
for p in ROOT.iterdir():
    text = p.read_bytes().decode('utf-8', errors='replace')
    if p.name == 'memoed_wasm_bg.wasm':
        # LLVM concatenates these public credential-detector prefixes in rodata.
        # Mask only that complete, exact table in the scan view, never the file
        # or a general token pattern. Credentials elsewhere remain detectable.
        detector_table = ''.join(('AIza', 'github_pat_', 'ghp_', 'gho_', 'ghu_',
            'ghs_', 'ghr_', 'glpat-', 'sk_live_', 'sk_test_', 'rk_live_',
            'rk_test_', 'pk_live_', 'pk_test_', 'sk-', 'xoxb-', 'xoxp-',
            'xoxa-', 'xoxr-', 'xoxs-', 'ya29.', 'APA91b'))
        text = text.replace(detector_table, ' ' * len(detector_table))
        # The reviewed redactor also embeds this complete known-root table.
        # Mask only that exact public constant; actual absolute paths elsewhere
        # (including a path appended beside it) remain publication failures.
        path_table = ''.join(('/Users/', '/home/', '/private/', '/var/', '/tmp/',
                              '/storage/', '/sdcard/', '/data/', '/mnt/',
                              '/Volumes/', '/opt/', '/usr/', '/etc/', '/root/'))
        text = text.replace(path_table, ' ' * len(path_table))
    if re.search(r'AIza[\w-]{25,}|-----BEGIN .*PRIVATE KEY-----|ya29\.[\w-]+|(?:eyJ[\w-]+\.){2}[\w-]+', text):
        raise SystemExit('Credential-shaped content: ' + p.name)
    if any(marker in text for marker in ('/Users/', '/home/', 'C:\\Users\\', 'C:/Users/', '.env.local', 'target/runtime-goal', '/handoffs/', 'private checkpoint')):
        raise SystemExit('Private source marker: ' + p.name)
    if re.search(r'"(?:udid|adbSerial|deviceId)"\s*:\s*"[^"]+"', text):
        raise SystemExit('Private device identity: ' + p.name)

class Guide(HTMLParser):
    def __init__(self):
        super().__init__(); self.ids = set(); self.links = []; self.tabs = []
    def handle_starttag(self, tag, attributes):
        a = dict(attributes)
        if 'id' in a:
            if a['id'] in self.ids:
                raise ValueError('Duplicate ID')
            self.ids.add(a['id'])
        if tag == 'a' and 'href' in a:
            self.links.append(a['href'])
        if a.get('role') == 'tab':
            self.tabs.append(a.get('aria-controls'))
guide = Guide(); guide.feed((ROOT / 'index.html').read_text())
required = {'overview', 'boundary', 'quickstart', 'sdk', 'workflow', 'sources', 'recovery', 'api', 'playground', 'evidence', 'example-select', 'local-sdk-example', 'run-local-sdk'}
if not required <= guide.ids or len(guide.tabs) != 5 or not all(t in guide.ids for t in guide.tabs):
    raise SystemExit('Required guide section or platform missing')
examples = json.loads((ROOT / 'source-examples.json').read_text())
if len(examples) != 6 or len({item['id'] for item in examples}) != 6:
    raise SystemExit('Missing or duplicate Source example')
for link in guide.links:
    if link.startswith('#') and link[1:] not in guide.ids:
        raise SystemExit('Missing anchor: ' + link)
    if link.startswith('/') and link != '/' and link[1:] not in allowed:
        raise SystemExit('Non-allowlisted local link: ' + link)
print(f'Public allowlist {len(allowed)} files; hashes, links, five platforms and credential/private markers PASS')
