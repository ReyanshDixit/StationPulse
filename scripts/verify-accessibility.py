# Requires: pip install playwright; axe-core 4.10.2 axe.min.js via AXE_PATH; Chromium via CHROMIUM_BIN.
import json, subprocess, time, os, signal, sys
from playwright.sync_api import sync_playwright

env = dict(os.environ, STATIONPULSE_LLM_PROVIDER='none', STATIONPULSE_DEMO_MODE='true', PORT='3217', HOST='127.0.0.1')
proc = subprocess.Popen(['node', '--disable-warning=ExperimentalWarning', 'scripts/start-demo.mjs'],
                        cwd=os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                        env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
time.sleep(4)
results = {}
try:
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get('CHROMIUM_BIN') or None,
            args=['--no-sandbox'])
        page = browser.new_context(viewport={'width': 1280, 'height': 900}, bypass_csp=True).new_page()
        page.goto('http://127.0.0.1:3217/', wait_until='networkidle')
        page.add_script_tag(path=os.environ.get('AXE_PATH', 'axe.min.js'))
        for role in ['ops', 'partner', 'tech', 'driver']:
            page.click(f'.role-tab[data-role="{role}"]')
            page.wait_for_timeout(800)
            results[role] = page.evaluate("""async () => {
              const r = await axe.run(document, { resultTypes: ['violations'] });
              return r.violations.map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.length,
                targets: v.nodes.slice(0,3).map(n => n.target.join(' ')) }));
            }""")
        # keyboard: tab through focusable elements, ensure focus visible/moves
        page.keyboard.press('Tab')
        focused = []
        for _ in range(12):
            page.keyboard.press('Tab')
            focused.append(page.evaluate("document.activeElement ? document.activeElement.tagName + ':' + (document.activeElement.textContent||'').trim().slice(0,30) : 'none'"))
        results['keyboard_focus_sequence'] = focused
        browser.close()
finally:
    proc.send_signal(signal.SIGTERM)
    try: proc.wait(timeout=5)
    except Exception: proc.kill()
evidence = {"tool": "axe-core 4.10.2 (AXE_PATH)", "browser": "Chromium headless shell (CHROMIUM_BIN)",
  "views": {k: len(v) for k, v in results.items() if k != 'keyboard_focus_sequence'},
  "violations_total": sum(len(v) for k, v in results.items() if k != 'keyboard_focus_sequence'),
  "keyboard_focus_moves": len(set(results.get('keyboard_focus_sequence', []))) > 3,
  "note": "Automated axe scan only. Full WCAG conformance unverified until manual screen-reader audit."}
with open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'docs/accessibility-evidence.json'), 'w') as f:
    json.dump(evidence, f, indent=2); f.write('\n')
print(json.dumps(results, indent=2))
