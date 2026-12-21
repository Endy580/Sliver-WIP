#!/usr/bin/env python3
"""Add (or refresh) a strict Content-Security-Policy <meta> tag in index.html.

Every inline <script> gets a sha256 hash, so only the game's own scripts can run: no injected script,
no eval, no inline event handlers. Network access is limited to this site, Supabase (*.supabase.co)
and the pinned supabase-js file on jsDelivr (which is also checked with Subresource Integrity).
Run it after any change to a <script> block, including filling in SLIVER_CONFIG.
usage: python3 tools/csp.py path/to/index.html
"""
import base64, hashlib, re, sys

path = sys.argv[1]
html = open(path, encoding='utf-8').read()
html = re.sub(r'\n?<meta http-equiv="Content-Security-Policy"[^>]*>', '', html)
hashes = []
for m in re.finditer(r'<script>(.*?)</script>', html, re.S):
    d = base64.b64encode(hashlib.sha256(m.group(1).encode('utf-8')).digest()).decode()
    hashes.append(f"'sha256-{d}'")
csp = "; ".join([
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval' https://cdn.jsdelivr.net/npm/@supabase/ " + " ".join(hashes),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https://fonts.gstatic.com",
    "connect-src 'self' https://*.supabase.co wss://*.supabase.co",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
])
tag = f'<meta http-equiv="Content-Security-Policy" content="{csp}">'
html = re.sub(r'\n?<meta name="referrer"[^>]*>', '', html)
anchor = '<meta charset="utf-8">'
assert anchor in html, 'index.html needs <meta charset="utf-8">'
html = html.replace(anchor, anchor + '\n' + tag + '\n<meta name="referrer" content="strict-origin-when-cross-origin">', 1)
open(path, 'w', encoding='utf-8').write(html)
print(f'CSP set with {len(hashes)} script hashes')
