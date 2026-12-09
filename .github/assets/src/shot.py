import sys
from playwright.sync_api import sync_playwright
d=sys.argv[1]
with sync_playwright() as p:
    b=p.chromium.launch()
    pg=b.new_page(viewport={"width":1280,"height":600},device_scale_factor=2)
    for t in ("light","dark"):
        pg.goto(f"file://{d}/banner-{t}.html"); pg.wait_for_timeout(400)
        pg.screenshot(path=f"{d}/banner-{t}.png")
    b.close()
