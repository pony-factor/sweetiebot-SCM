"""Pixel regression for a backdrop-painted Codex composer rate-limit frame."""

import base64
import os
from pathlib import Path

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[2]
SOURCE = (ROOT / 'assets/codex/rate-limit-controls.js').read_text()
SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="48"><rect width="96" height="48" fill="#e82524"/></svg>'
IMAGE = 'data:image/svg+xml;base64,' + base64.b64encode(SVG.encode()).decode()
HTML = """
<!doctype html><style>
body{margin:0;background:white}
#transcript{position:absolute;left:0;top:18px;width:100%;height:125px;background:#40c878;color:#092416}
#transcript p{margin:24px 12px}
#composer{position:absolute;top:35px;left:0;width:100%}
#limit-frame{height:64px}
#limit-frame::before{position:absolute;inset:0 0 auto;height:64px;content:"";background:linear-gradient(#0002,#0000);pointer-events:none}
aside{height:64px;padding:5px 0;box-sizing:border-box}
[data-composer-body]{background:#283448;height:28px;display:flex;gap:8px;padding:8px 10px}
textarea{background:#283448;color:white}
[data-composer-rail]{background:#49516b;padding-left:8px;display:flex}
</style>
<div id="transcript" role="log"><p>Transcript behind the sticker strip</p></div>
<div id="composer" data-codex-composer-root>
  <div id="limit-frame" style="backdrop-filter:brightness(0)"><aside>
    <span data-scm-toolkit-rate-limited="true">Rate limited</span>
    <button aria-label="Open quota details" style="position:absolute;right:4px;top:40px">Details</button>
  </aside></div>
  <div data-composer-body><textarea aria-label="Composer">Keep this draft</textarea></div>
  <div data-composer-rail><button>Queue</button></div>
</div>
"""


def pixel(page, x, y):
    image = base64.b64encode(page.screenshot()).decode()
    return page.evaluate("""async ({image,x,y}) => {
      const png = new Image();
      png.src = 'data:image/png;base64,' + image;
      await png.decode();
      const canvas = document.createElement('canvas');
      canvas.width = png.width; canvas.height = png.height;
      const context = canvas.getContext('2d');
      context.drawImage(png,0,0);
      return [...context.getImageData(x,y,1,1).data];
    }""", {'image': image, 'x': x, 'y': y})


def run():
    with sync_playwright() as playwright:
        chromium = playwright.chromium.launch(executable_path=os.getenv('SWEETIEBOT_CHROMIUM_PATH'))
        try:
            for width in (280, 420):
                page = chromium.new_page(viewport={'width':width,'height':180}, device_scale_factor=1)
                page.set_content(HTML)
                assert pixel(page,8,80)[:3] == [0,0,0], 'The native backdrop hides the transcript'
                page.add_script_tag(content=SOURCE.replace('__SCM_TOOLKIT_TWILIGHT_STOP_IMAGE__', IMAGE)
                    .replace('"__SCM_TOOLKIT_RATE_LIMIT_STICKER_ENABLED__"', 'true'))
                page.locator('[data-scm-toolkit-native-rate-limit-pony] img').wait_for()
                for x in (8, width - 8):
                    assert pixel(page,x,68)[:3] == [64,200,120], 'Transcript background must show on both sides'
                assert pixel(page,width//2,60)[:3] == [232,37,36], 'The actual image remains opaque'
                assert page.locator('textarea').input_value() == 'Keep this draft'
                assert page.locator('[data-composer-body]').evaluate('(e)=>getComputedStyle(e).backgroundColor') == 'rgb(40, 52, 72)'
                assert page.locator('[data-composer-rail]').evaluate('(e)=>getComputedStyle(e).backgroundColor') == 'rgb(73, 81, 107)'
                assert page.get_by_role('button',name='Open quota details').is_visible()
                page.locator('[data-scm-toolkit-rate-limited="true"]').evaluate('(e)=>e.remove()')
                page.locator('[data-scm-toolkit-native-rate-limit-pony]').wait_for(state='detached')
                assert page.locator('#limit-frame').evaluate("(e)=>e.style.getPropertyValue('backdrop-filter')") == 'brightness(0)'
                assert pixel(page,8,80)[:3] == [0,0,0], 'The native styling is restored when artwork is gone'
                page.close()
        finally:
            chromium.close()
    print('Rate-limit sticker pixels, native controls and restoration verified.')


if __name__ == '__main__':
    run()
