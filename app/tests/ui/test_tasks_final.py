"""Browser tests for the final Tasks design (issue #346, F-026 S-D-Tasks, S-P-Tasks, S9).

Runs with the other tests/ui journeys through scripts/check_ui.sh against the running Compose
application. One project with open, in-progress, blocked and done tasks owned by two people and an
agent. The tests cover what the renders show at 1440x900 and 390x844 in light and dark (state as
glyph plus word, #number, title, owner as a 20 px avatar or Kreska (no second Blocked pill: the line says it), a phone
list with the one control row), one tap on the glyph and the keys 1 to 4 changing the state, swipe left then
Done on the phone, a toast with Undo (button and key Z) that restores the previous state through the
API, and the board's drag and drop keyboard alternative with its announcement. Every change is
checked against the API.
"""

from __future__ import annotations

import json
import os
import re
import time
import unittest
import uuid

from playwright.sync_api import Browser, BrowserContext, Locator, Page, expect, sync_playwright
from task_view import choose_view, open_view

from create_window import dialog, open_from_tasks
from test_app_shell import DESKTOP, ORIGIN, PHONE, UPSTREAM, come_back, shot, start_forwarder
from contrast import MEASURE

PASSWORD = "tasks stay easy to scan"
STAMP = int(time.time() * 1000)
ADA = {"name": "Ada Kowalska", "email": f"ada.final+{STAMP}@example.test"}
JONAS = {"name": "Jonas Berg", "email": f"jonas.final+{STAMP}@example.test"}

SUPPLIER = "Ask the supplier for the probe drawing"
SCHOOL = "Ask the school for two ESP32 kits"
LABELS = "Print a label for each of the six beds"
ENCLOSURE = "Design a weatherproof enclosure that volunteers can open without tools"
BLOCKER = "the probe dimensions from the supplier"
CALIBRATE = "Calibrate the probes at two soil depths"
LORA = "Measure LoRa range from the far east beds"
WORD = {"open": "To do", "in_progress": "Doing", "blocked": "Blocked", "done": "Done"}
# The phone's feedback keeps an 8 px gap above the real footer (the Create control on a project's views); the toast is
# fixed to the viewport and the control hangs from the app's own 100dvh height. Observed on main with Playwright 1.62.0
# WebKit (2026-10-23, #637): in the context opened at 390x844 a fixed 100dvh probe measured 843.984375 while
# innerHeight and clientHeight were 844, so the control sat 0.015625 px higher and the gap measured 7.984375. After a
# resize to 320x568 both agreed and the gap was exactly 8; Chromium measures 8 at both. Nothing overlapped and every
# control was hit-tested and inside the viewport. Inference: one WebKit layout unit (1/64 px) of rounding in dvh,
# below any device pixel. That one unit is the whole allowance, for WebKit only; Chromium keeps the exact 8 px.
GAP_ALLOWANCE = 1 / 64 if os.environ.get("FLUX_UI_BROWSER", "chromium") == "webkit" else 0


class TasksFinalJourney(unittest.TestCase):
    """Tests run in name order and share two accounts, an agent and one project."""

    pw = None
    browser: Browser
    states: dict[str, dict] = {}
    ids: dict[str, str] = {}
    numbers: dict[str, int] = {}

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, os.environ.get("FLUX_UI_BROWSER", "chromium")).launch()
        print("\nActual Tasks engine: " + cls.browser.browser_type.name)
        expect.set_options(timeout=8000)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    # ---------------------------------------------------------------- helpers

    def context(self, who: str | None, *, phone: bool = False, dark: bool = False, reduced: bool = False) -> BrowserContext:
        options: dict = {"base_url": ORIGIN, "color_scheme": "dark" if dark else "light", "locale": "en-GB", "timezone_id": "Europe/Warsaw", "service_workers": "block",
                         "reduced_motion": "reduce" if reduced else "no-preference"}
        if phone:
            options.update(viewport=PHONE, device_scale_factor=3, is_mobile=True, has_touch=True)
        else:
            options.update(viewport=DESKTOP, device_scale_factor=1)
        if who and who in self.states:
            options["storage_state"] = self.states[who]
        context = self.browser.new_context(**options)
        self.addCleanup(context.close)
        return context

    def page(self, who: str | None, **kwargs) -> Page:
        page = self.context(who, **kwargs).new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        return page

    def api(self, page: Page, method: str, path: str, body: dict | None = None, status: int | None = None, headers: dict | None = None) -> dict:
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, headers={"origin": ORIGIN, "content-type": "application/json", **(headers or {})},
                                      data=json.dumps(body) if body is not None else None)
        if status is not None:
            self.assertEqual(response.status, status, response.text())
        return json.loads(response.text()) if response.text() else {}

    def task(self, page: Page, key: str) -> dict:
        return self.api(page, "GET", f"/api/v1/work/{self.ids[key]}", status=200)

    def tasks(self, who: str = "ada", *, phone: bool = False, dark: bool = False, reduced: bool = False, quiet_stream: bool = False) -> Page:
        page = self.page(who, phone=phone, dark=dark, reduced=reduced)
        if quiet_stream:
            # The live stream is held open and says nothing: the page reads again only when it is told by its own change.
            page.route_web_socket(re.compile(r".*/api/v1/stream.*"), lambda socket: None)
        # The phone has both views now (#868); its list tests ask for the List.
        page.goto(f"/projects/{self.ids['project']}/tasks" + ("?view=list" if phone else ""))
        expect(page.locator(".tb-board, .ws-task").first).to_be_visible()
        return page

    def card(self, page: Page, title: str) -> Locator:
        return page.locator(".tb-card").filter(has_text=title)

    def row(self, page: Page, title: str) -> Locator:
        return page.locator(".ws-task").filter(has_text=title)

    def swipe_left(self, page: Page, target: Locator, distance: int = 150) -> None:
        """Native Chromium touch; WebKit touch-start emulation with native pointer capture/motion/release."""
        box = target.bounding_box()
        assert box
        x, y = box["x"] + box["width"] - 90, box["y"] + box["height"] / 2
        if os.environ.get("FLUX_UI_BROWSER", "chromium") == "webkit":
            # Playwright exposes only native taps for WebKit, not a touch drag.
            # Keep an actual active pointer for setPointerCapture, supply the
            # touch-start modality, then use real browser motion/release. No
            # application handler, capture method or saved state is replaced.
            target.evaluate("el => el.addEventListener('pointerdown', e => el.dataset.testPointer = String(e.pointerId), {once:true})")
            page.mouse.move(x, y)
            page.mouse.down()
            pointer = int(target.get_attribute("data-test-pointer"))
            target.dispatch_event("pointerdown", {"pointerType": "touch", "pointerId": pointer, "clientX": x, "clientY": y, "bubbles": True})
            page.mouse.move(x - distance, y, steps=8)
            self.assertTrue(target.evaluate("(el, id) => el.hasPointerCapture(id)", pointer), "the browser owns the active pointer capture")
            page.mouse.up()
            return
        cdp = page.context.new_cdp_session(page)
        cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]})
        for step in range(1, 9):
            cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [{"x": x - distance * step / 8, "y": y}]})
        cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})

    def wait_status(self, page: Page, key: str, status: str) -> None:
        deadline = time.time() + 8
        while time.time() < deadline and self.task(page, key)["status"] != status:
            page.wait_for_timeout(100)
        self.assertEqual(self.task(page, key)["status"], status)

    def set_status(self, page: Page, key: str, status: str) -> None:
        current = self.task(page, key)
        if current["status"] != status:
            self.api(page, "PATCH", f"/api/v1/work/{self.ids[key]}", {"status": status, "clientCommandId": str(uuid.uuid4())}, status=200,
                     headers={"if-match": f'"{current["version"]}"'})

    # ---------------------------------------------------------------- the data

    def test_01_a_project_with_every_kind_of_owner_and_state(self) -> None:
        for key, person in (("ada", ADA), ("jonas", JONAS)):
            page = self.page(None)
            page.goto("/sign-up")
            page.get_by_label("Name").fill(person["name"])
            page.get_by_label("Email").fill(person["email"])
            page.get_by_label("Password").fill(PASSWORD)
            page.get_by_role("button", name="Create account").click()
            expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
            type(self).states[key] = page.context.storage_state()
            person["id"] = self.api(page, "GET", "/api/v1/me", status=200)["user"]["id"]
        ada = self.page("ada")
        ws = self.api(ada, "POST", "/api/v1/workspaces", {"name": "Garden makers"}, status=201)
        self.api(ada, "POST", f"/api/v1/workspaces/{ws['id']}/members", {"email": JONAS["email"], "role": "member"}, status=201)
        project = self.api(ada, "POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Community garden sensors", "visibility": "restricted"}, status=201)
        pid = project["id"]
        self.api(ada, "POST", f"/api/v1/projects/{pid}/grants", {"principal": {"kind": "human", "id": JONAS["id"]}, "role": "contributor"}, status=201)
        agent = self.api(ada, "POST", f"/api/v1/workspaces/{ws['id']}/agents", {"name": "Claude Code", "owner": "self"}, status=201)
        base = f"/api/v1/projects/{pid}/work"
        human = lambda person: {"kind": "human", "id": person["id"]}  # noqa: E731
        made = {
            "school": self.api(ada, "POST", base, {"title": SCHOOL, "owners": [human(JONAS)]}, status=201),
            "enclosure": self.api(ada, "POST", base, {"title": ENCLOSURE, "status": "blocked", "blocker": BLOCKER, "owners": [human(ADA)]}, status=201),
            "supplier": self.api(ada, "POST", base, {"title": SUPPLIER, "owners": [human(ADA)]}, status=201),
            "labels": self.api(ada, "POST", base, {"title": LABELS}, status=201),
            "calibrate": self.api(ada, "POST", base, {"title": CALIBRATE, "status": "in_progress", "owners": [{"kind": "agent", "id": agent["id"]}]}, status=201),
            "lora": self.api(ada, "POST", base, {"title": LORA, "status": "done", "owners": [human(ADA)]}, status=201),
        }
        type(self).ids = {"workspace": ws["id"], "project": pid, **{key: item["id"] for key, item in made.items()}}
        type(self).numbers = {key: item["number"] for key, item in made.items()}

    # ---------------------------------------------------------------- AC-1: as drawn

    def test_02_the_computer_board_is_drawn_in_light_and_dark(self) -> None:
        for dark in (False, True):
            with self.subTest(dark=dark):
                page = self.tasks(dark=dark)
                for name, status in (("To do", "open"), ("Doing", "in_progress"), ("Blocked", "blocked"), ("Done", "done")):
                    column = page.get_by_role("region", name=name, exact=True)
                    expect(column.locator(".tb-col__head .ui-glyph--" + status)).to_have_count(1)
                    expect(column.locator(".tb-col__h")).to_have_text(name)
                # Number, title, owner; a blocked card says what it waits for in one line (#868); the owner is a 20 px avatar or Kreska.
                supplier = self.card(page, SUPPLIER)
                expect(supplier.locator(".ui-task-number")).to_have_text(f"#{self.numbers['supplier']}")
                expect(supplier.get_by_role("button", name=SUPPLIER, exact=True)).to_be_visible()
                expect(supplier.locator(".tb-card__name")).to_have_text(f"{ADA['name']} (you)")
                self.assertEqual(supplier.locator(".tb-av").evaluate("el => [el.offsetWidth, el.offsetHeight]"), [20, 20])
                expect(self.card(page, LABELS).locator(".tb-card__owner")).to_have_text("No owner")
                enclosure = self.card(page.get_by_role("region", name="Blocked", exact=True), ENCLOSURE)
                expect(enclosure.locator(".tb-card__blocker")).to_have_text(f"Waiting for {BLOCKER}")
                self.assertGreaterEqual(page.evaluate(MEASURE, {"selector": ".tb-card__blocker"})["ratio"], 4.5)
                expect(page.locator(".tb-card .ui-pill--inv")).to_have_count(0)
                agent = self.card(page, CALIBRATE).locator(".tb-card__owner")
                self.assertEqual(agent.locator(".kreska").first.evaluate("el => el.getBoundingClientRect().width"), 20)
                expect(self.card(page, SCHOOL).locator(".tb-av")).to_have_text("JB")
                for selector in (".tb-col__h", ".tb-card__name", ".ui-task-number", ".tb-card__title"):
                    self.assertGreaterEqual(page.evaluate(MEASURE, {"selector": selector})["ratio"], 4.5, selector)
                self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), DESKTOP["width"])
                shot(page, f"346-tasks-board-1440-{'dark' if dark else 'light'}")

    def test_03_the_computer_list_shows_glyph_word_number_and_owner(self) -> None:
        page = self.tasks()
        choose_view(page, "List")
        for key, title, status in (("enclosure", ENCLOSURE, "blocked"), ("supplier", SUPPLIER, "open"), ("calibrate", CALIBRATE, "in_progress"), ("lora", LORA, "done")):
            row = self.row(page, title)
            expect(row.locator(".ws-task__glyph .ui-glyph--" + status)).to_have_count(1)
            expect(row.locator(".ws-item__s")).to_contain_text(f"#{self.numbers[key]}")
            expect(row.locator(".ws-item__s")).to_contain_text(WORD[status])  # the word accompanies the glyph
        # The line already says Blocked: the row has no second, dark "Blocked" pill, and shows its owner like every other row (release audit P3 9).
        expect(self.row(page, ENCLOSURE).locator(".ui-pill--inv")).to_have_count(0)
        expect(self.row(page, ENCLOSURE).locator(".ws-item__s")).to_contain_text(f"Waiting for {BLOCKER}")  # one blocked line in the same words everywhere (F-026, persona round 28)
        expect(self.row(page, SUPPLIER).locator(".ws-av")).to_have_text("AK")
        expect(self.row(page, CALIBRATE).locator(".ws-item__r .kreska")).to_have_count(1)
        for owner in (self.row(page, SUPPLIER).locator('.ws-av'), self.row(page, CALIBRATE).locator('.ws-item__r .kreska')):
            box = owner.bounding_box()
            assert box
            self.assertEqual((box['width'], box['height']), (20, 20), '#346 AC-1: owner marks are 20 CSS px')
        # The reader is named as everywhere a person is (design "Naming people", personas-36): "Ada Kowalska (you)", never "you" alone.
        expect(self.row(page, SUPPLIER).locator(".ws-item__s")).to_contain_text(f"{ADA['name']} (you)")
        shot(page, "346-tasks-list-1440-light")
        # Round 15 confirm S6: the task open in the panel is marked on its whole row, its state glyph inside the mark.
        self.row(page, SUPPLIER).locator(".ws-item").click()
        expect(self.row(page, SUPPLIER).locator(".ws-item")).to_have_attribute("aria-current", "true")
        page.mouse.move(2, 2)
        mark = self.row(page, SUPPLIER).evaluate("""row => {
          const probe = document.createElement('i'); probe.style.background = 'var(--hov)'; document.body.append(probe);
          const hov = getComputedStyle(probe).backgroundColor; probe.remove();
          const glyph = row.querySelector('.ws-task__glyph .ui-glyph').getBoundingClientRect();
          const marked = [row.querySelector('.ws-task__fg'), row.querySelector('.ws-item')].filter((el) => getComputedStyle(el).backgroundColor === hov);
          return { glyph: glyph.left, marks: marked.map((el) => el.getBoundingClientRect().left) }; }""")
        self.assertTrue(mark["marks"] and min(mark["marks"]) <= mark["glyph"] - 4, f"the open row's mark holds its state glyph: {mark}")

    # ---------------------------------------------------------------- AC-2: one tap, keys 1-4, Undo

    def test_04_one_tap_on_the_glyph_changes_the_state_and_undo_restores_it(self) -> None:
        for dark in (False, True):
            with self.subTest(dark=dark):
                page = self.tasks(dark=dark)
                choose_view(page, "List")
                self.set_status(page, "supplier", "open")
                row = self.row(page, SUPPLIER)
                before = self.task(page, "supplier")
                row.get_by_role("button", name="To do. Set to Doing").click()
                toast = page.locator(".ui-toast")
                expect(toast).to_contain_text(f"#{self.numbers['supplier']} moved to Doing")
                self.assertEqual(self.task(page, "supplier")["status"], "in_progress")
                expect(self.row(page, SUPPLIER).locator(".ws-task__glyph .ui-glyph--in_progress")).to_have_count(1)
                # Undo is a click on the toast button, through the same versioned command.
                toast.get_by_role("button", name="Undo").click()
                expect(page.locator(".ui-toast").filter(has_text="back to To do")).to_be_visible()
                after = self.task(page, "supplier")
                self.assertEqual(after["status"], "open")
                self.assertEqual(after["version"], before["version"] + 2, "change and undo are two stored versions")
                expect(self.row(page, SUPPLIER).locator(".ws-task__glyph .ui-glyph--open")).to_have_count(1)
                shot(page, f"346-tasks-undo-1440-{'dark' if dark else 'light'}")

    def test_05_keys_1_to_5_set_the_state_and_z_undoes_on_the_board_and_the_list(self) -> None:
        page = self.tasks()
        self.set_status(page, "supplier", "open")
        page.reload()
        # Board: the key works on the focused card; the card follows to its column and keeps focus.
        card = self.card(page, SUPPLIER)
        card.get_by_role("button", name=SUPPLIER, exact=True).focus()
        page.keyboard.press("4")
        expect(page.locator(".ui-toast")).to_contain_text(f"#{self.numbers['supplier']} moved to Done")
        self.assertEqual(self.task(page, "supplier")["status"], "done")
        expect(self.card(page.get_by_role("region", name="Done", exact=True), SUPPLIER).get_by_role("button", name=SUPPLIER, exact=True)).to_be_focused()
        page.keyboard.press("z")
        expect(page.locator(".ui-toast").filter(has_text="back to To do")).to_be_visible()
        self.assertEqual(self.task(page, "supplier")["status"], "open")
        expect(self.card(page.get_by_role("region", name="To do", exact=True), SUPPLIER)).to_be_visible()
        # Every key: 1 To do, 2 Doing, 3 Blocked, 4 Done (#868: four states).
        for key, status in (("2", "in_progress"), ("3", "blocked"), ("1", "open")):
            self.card(page, SUPPLIER).get_by_role("button", name=SUPPLIER, exact=True).focus()
            page.keyboard.press(key)
            self.wait_status(page, "supplier", status)
        # List: the same keys on the focused row; Z in a text field does not undo.
        choose_view(page, "List")
        row = self.row(page, SUPPLIER)
        row.locator(".ws-item").focus()
        page.keyboard.press("2")
        self.wait_status(page, "supplier", "in_progress")
        expect(self.row(page, SUPPLIER).locator(".ws-item")).to_be_focused()
        # Since #377 the only text field for a task is the Create window's title: Z typed there is text, and closing the window leaves Z on the row free to undo.
        field = open_from_tasks(page)
        page.keyboard.type("z")
        expect(field).to_have_value("z")
        self.assertEqual(self.task(page, "supplier")["status"], "in_progress", "Z typed in a field is text")
        field.fill("")
        page.keyboard.press("Escape")
        expect(dialog(page)).to_have_count(0)
        self.row(page, SUPPLIER).locator(".ws-item").focus()
        page.keyboard.press("z")
        self.wait_status(page, "supplier", "open")

    def test_05c_group_refresh_after_undo_preserves_the_focused_keyboard_target(self) -> None:
        page=self.tasks();self.set_status(page,"supplier","open");page.reload()
        supplier=self.ids['supplier'];phase={'undo':False};held=[];seen=[];events=[]
        page.evaluate("window.__groupControl={doneOpen:false,doneFinished:false,undoOpen:false,undoFinished:false,keys:[]}")
        page.evaluate("document.addEventListener('keydown',event=>window.__groupControl.keys.push({key:event.key,tag:event.target.tagName,cls:event.target.className}),true)")
        def groups(route):
            response=route.fetch();body=response.json();url=route.request.url
            group=re.search(r'[?&]group=([^&]+)',url).group(1)
            if group not in ('open','in_progress','blocked','finished'):
                route.continue_();return  # the toolbar's "N of M tasks" read is not one of the board's four columns
            row=next((item for item in body['items'] if item['id']==supplier),None)
            seen.append({'group':group,'task':None if row is None else {'status':row['status'],'version':row['version']},'undo':phase['undo']})
            if phase['undo'] and group in ('open','finished'):
                held.append((group,route,response))
                page.evaluate("group=>window.__groupControl[group==='open'?'undoOpen':'undoFinished']=true",group)
            else:
                route.fulfill(response=response)
                if group=='open' and row is None:page.evaluate("window.__groupControl.doneOpen=true")
                if group=='finished' and row is not None and row['status']=='done':page.evaluate("window.__groupControl.doneFinished=true")
        page.route('**/work-view?**',groups)
        page.on('request',lambda request:events.append({'method':request.method,'body':request.post_data_json,'ifMatch':request.headers.get('if-match')}) if request.method=='PATCH' else None)
        try:
            self.card(page,SUPPLIER).get_by_role('button',name=SUPPLIER,exact=True).focus();page.keyboard.press('4')
            expect(page.locator('.ui-toast')).to_contain_text(f"#{self.numbers['supplier']} moved to Done")
            page.wait_for_function("window.__groupControl.doneOpen && window.__groupControl.doneFinished")
            page.evaluate("()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
            phase['undo']=True;page.keyboard.press('z')
            expect(page.locator('.ui-toast').filter(has_text='back to To do')).to_be_visible()
            page.wait_for_function("window.__groupControl.undoOpen && window.__groupControl.undoFinished")
            target=self.card(page.get_by_role('region',name='To do',exact=True),SUPPLIER).get_by_role('button',name=SUPPLIER,exact=True)
            target.focus();expect(target).to_be_focused()
            page.evaluate("window.__focusedBeforeRefresh=document.activeElement")
            finished=[item for item in held if item[0]=='finished']
            for entry in finished:
                held.remove(entry);entry[1].fulfill(response=entry[2])
            page.evaluate("()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
            before=page.evaluate("id=>({connected:window.__focusedBeforeRefresh.isConnected,active:document.activeElement.className,cards:document.querySelectorAll('[data-card-id=\"'+id+'\"]').length})",supplier)
            page.keyboard.press('2')
            self.wait_status(page,'supplier','in_progress')
            expect(self.card(page.get_by_role('region',name='Doing',exact=True),SUPPLIER).get_by_role('button',name=SUPPLIER,exact=True)).to_be_focused()
        finally:
            print('\nTASK_GROUP_CONTROL '+json.dumps({'seen':seen,'patches':events,'browser':page.evaluate('window.__groupControl'),'beforeKey':locals().get('before')}))
            for _,route,response in held:route.fulfill(response=response)

    def test_05d_confirmed_card_retires_after_current_mine_reads_exclude_it(self) -> None:
        page=self.tasks();self.set_status(page,"supplier","open");page.get_by_role("button",name="Mine",exact=True).click();page.reload()
        peer=self.page("jonas")
        supplier=self.ids['supplier'];phase={'undo':False,'all':False,'peer':False};held=[];seen=[];events=[]
        page.evaluate("window.__groupControl={doneOpen:false,doneFinished:false,undoOpen:false,undoFinished:false,peerEmpty:[],keys:[]}")
        page.evaluate("document.addEventListener('keydown',event=>window.__groupControl.keys.push({key:event.key,tag:event.target.tagName,cls:event.target.className}),true)")
        def groups(route):
            response=route.fetch();body=response.json();url=route.request.url
            group=re.search(r'[?&]group=([^&]+)',url).group(1)
            if group not in ('open','in_progress','blocked','finished'):
                route.continue_();return  # the toolbar's "N of M tasks" read is not one of the board's four columns
            row=next((item for item in body['items'] if item['id']==supplier),None)
            seen.append({'group':group,'task':None if row is None else {'status':row['status'],'version':row['version']},'undo':phase['undo']})
            if phase['undo'] and (phase['all'] or group in ('open','finished')):
                held.append((group,route,response))
                if phase['peer'] and row is None:page.evaluate("group=>{if(!window.__groupControl.peerEmpty.includes(group))window.__groupControl.peerEmpty.push(group)}",group)
                page.evaluate("group=>window.__groupControl[group==='open'?'undoOpen':'undoFinished']=true",group)
            else:
                route.fulfill(response=response)
                if group=='open' and row is None:page.evaluate("window.__groupControl.doneOpen=true")
                if group=='finished' and row is not None and row['status']=='done':page.evaluate("window.__groupControl.doneFinished=true")
        page.route('**/work-view?**',groups)
        page.on('request',lambda request:events.append({'method':request.method,'body':request.post_data_json,'ifMatch':request.headers.get('if-match')}) if request.method=='PATCH' else None)
        try:
            self.card(page,SUPPLIER).get_by_role('button',name=SUPPLIER,exact=True).focus();page.keyboard.press('4')
            expect(page.locator('.ui-toast')).to_contain_text(f"#{self.numbers['supplier']} moved to Done")
            page.wait_for_function("window.__groupControl.doneOpen && window.__groupControl.doneFinished")
            page.evaluate("()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
            phase['undo']=True;page.keyboard.press('z')
            expect(page.locator('.ui-toast').filter(has_text='back to To do')).to_be_visible()
            page.wait_for_function("window.__groupControl.undoOpen && window.__groupControl.undoFinished")
            target=self.card(page.get_by_role('region',name='To do',exact=True),SUPPLIER).get_by_role('button',name=SUPPLIER,exact=True)
            target.focus();expect(target).to_be_focused()
            page.evaluate("window.__focusedBeforeRefresh=document.activeElement")
            finished=[item for item in held if item[0]=='finished']
            for entry in finished:
                held.remove(entry);entry[1].fulfill(response=entry[2])
            page.evaluate("()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
            before=page.evaluate("id=>({connected:window.__focusedBeforeRefresh.isConnected,active:document.activeElement.className,cards:document.querySelectorAll('[data-card-id=\"'+id+'\"]').length})",supplier)
            phase['all']=True
            page.keyboard.press('2')
            self.wait_status(page,'supplier','in_progress')
            expect(self.card(page.get_by_role('region',name='Doing',exact=True),SUPPLIER).get_by_role('button',name=SUPPLIER,exact=True)).to_be_focused()
            current=self.task(page,'supplier')
            self.api(peer,'PATCH',f"/api/v1/work/{supplier}",{'owners':[{'kind':'human','id':JONAS['id']}],'clientCommandId':str(uuid.uuid4())},status=200,headers={'if-match':f'"{current["version"]}"'})
            phase['peer']=True
            come_back(page)
            page.wait_for_function("window.__groupControl.peerEmpty.length===4")
            # Every actual Mine response lacks this task after the peer changes its owner.
            # Do not release the older successful In-progress row: absence itself must retire it.
            for entry in held[:]:
                if all(item['id']!=supplier for item in entry[2].json()['items']):
                    held.remove(entry);entry[1].fulfill(response=entry[2])
            expect(self.card(page,SUPPLIER)).to_have_count(0)
            phase['undo']=False
            for _,route,response in held:route.fulfill(response=response)
            held.clear()
            page.get_by_label('Search tasks',exact=True).fill('school')
            expect(self.card(page,SUPPLIER)).to_have_count(0)
            page.get_by_label('Search tasks',exact=True).fill('')
            expect(self.card(page,SUPPLIER)).to_have_count(0)
            # Returning to All reads the authoritative peer owner, rather than reviving our cached row.
            page.get_by_role('button',name='Mine',exact=True).click()
            expect(self.card(page,SUPPLIER)).to_contain_text('Jonas')

        finally:
            print('\nTASK_GROUP_CONTROL '+json.dumps({'seen':seen,'patches':events,'browser':page.evaluate('window.__groupControl'),'beforeKey':locals().get('before')}))
            phase['undo']=False
            for _,route,response in held:route.fulfill(response=response)
            current=self.task(page,'supplier')
            if [owner['id'] for owner in current['owners']]!=[ADA['id']]:
                self.api(page,'PATCH',f"/api/v1/work/{supplier}",{'owners':[{'kind':'human','id':ADA['id']}],'clientCommandId':str(uuid.uuid4())},status=200,headers={'if-match':f'"{current["version"]}"'})

    def test_05b_undo_of_a_blocked_task_restores_status_blocker_and_two_versions(self) -> None:
        page = self.tasks()
        choose_view(page, "List")
        self.set_status(page, "enclosure", "blocked")
        before = self.task(page, "enclosure")
        self.assertEqual(before["blocker"], BLOCKER)
        page.reload()
        self.row(page, ENCLOSURE).locator(".ws-item").focus()
        page.keyboard.press("4")
        expect(page.locator(".ui-toast")).to_contain_text(f"#{self.numbers['enclosure']} moved to Done")
        done = self.task(page, "enclosure")
        self.assertEqual((done["status"], done["blocker"]), ("done", None), "leaving Blocked clears the blocker on the server")
        page.locator(".ui-toast").get_by_role("button", name="Undo").click()
        expect(page.locator(".ui-toast").filter(has_text="back to blocked")).to_be_visible()
        after = self.task(page, "enclosure")
        self.assertEqual((after["status"], after["blocker"]), ("blocked", BLOCKER))
        self.assertEqual(after["version"], before["version"] + 2, "the change and its undo are two stored versions")
        # Open -> Blocked by key 3 invents no blocker: the server does not require one, and the row says so.
        self.set_status(page, "labels", "open")
        page.reload()
        self.row(page, LABELS).locator(".ws-item").focus()
        page.keyboard.press("3")
        expect(page.locator(".ui-toast")).to_contain_text(f"#{self.numbers['labels']} moved to Blocked")
        blocked = self.task(page, "labels")
        self.assertEqual((blocked["status"], blocked["blocker"]), ("blocked", None))
        page.keyboard.press("z")
        self.wait_status(page, "labels", "open")

    def test_06_a_refused_change_says_why_and_shows_the_stored_state(self) -> None:
        page = self.tasks()
        self.set_status(page, "school", "open")
        page.reload()
        choose_view(page, "List")
        expect(self.row(page, SCHOOL)).to_be_visible()
        jonas = self.page("jonas")
        self.set_status(jonas, "school", "in_progress")
        row = self.row(page, SCHOOL)
        row.locator(".ws-item").focus()
        page.keyboard.press("4")
        toast = page.locator(".ui-toast").filter(has_text="changed by someone else")
        expect(toast).to_be_visible()
        self.assertEqual(self.task(page, "school")["status"], "in_progress", "the stored state wins")
        self.set_status(page, "school", "open")

    # ---------------------------------------------------------------- AC-1, AC-2, AC-4: the phone

    def test_07_the_phone_list_has_the_one_control_row(self) -> None:
        for dark in (False, True):
            with self.subTest(dark=dark):
                page = self.tasks(phone=True, dark=dark)
                # Spokój (#507): no capsule in a project's views; Search is the first row of the header's More (#1239).
                expect(page.locator(".phone-dock__search")).to_have_count(0)
                expect(page.locator("header").get_by_role("button", name="Search", exact=True)).to_have_count(0)
                expect(page.locator("header").get_by_role("button", name="More", exact=True)).to_have_count(1)
                # The computer's one control row (#868): Board | List, Mine and Search, and no "+ Task" (the floating Create).
                expect(page.locator(".tb-bar")).to_be_visible()
                expect(open_view(page)).to_be_visible()
                expect(page.get_by_label("Search tasks")).to_be_visible()
                expect(page.get_by_role("button", name="New Task", exact=True)).to_have_count(0)
                expect(page.get_by_role("group", name="Whose tasks")).to_have_count(0)
                mine = page.locator(".tb-bar")
                expect(mine.get_by_role("button", name="Mine", exact=True)).to_have_attribute("aria-pressed", "false")
                enclosure = self.row(page, ENCLOSURE)
                expect(enclosure.locator(".ui-pill--inv")).to_have_count(0)
                expect(enclosure.locator(".ws-item__r .ws-av")).to_have_count(1)
                expect(enclosure.locator(".ws-item__s")).to_have_text(f"#{self.numbers['enclosure']} · {ADA['name']} (you) · Blocked · Waiting for {BLOCKER}", use_inner_text=True)  # the owner stays named and the word accompanies the glyph
                expect(enclosure.locator(".ws-task__glyph .ui-glyph--blocked")).to_have_count(1)
                expect(self.row(page, CALIBRATE).locator(".ws-item__s")).to_contain_text("Claude Code")
                expect(self.row(page, CALIBRATE).locator(".ws-item__s .agent-id")).to_have_count(1)
                expect(self.row(page, CALIBRATE).locator(".ws-task__word")).to_contain_text("Doing")
                self.assertTrue(self.row(page, CALIBRATE).locator('.ws-task__word').evaluate("""el => {
                    const parent = el.closest('.ws-item__s').getBoundingClientRect();
                    const range = document.createRange(); range.selectNodeContents(el);
                    return [...range.getClientRects()].every(r => r.top >= parent.top - 1 && r.bottom <= parent.bottom + 1);
                }"""), 'the agent state word is visibly inside its metadata, not merely in the DOM')
                expect(self.row(page, CALIBRATE).locator(".ws-item__r .kreska")).to_have_count(1)
                expect(self.row(page, SCHOOL).locator(".ws-av")).to_have_text("JB")
                for owner in (self.row(page, SCHOOL).locator('.ws-av'), self.row(page, CALIBRATE).locator('.ws-item__r .kreska')):
                    box = owner.bounding_box()
                    assert box
                    self.assertEqual((box['width'], box['height']), (20, 20), '#346 AC-1: owner marks are 20 CSS px')
                for control in (mine.get_by_role("button", name="Mine", exact=True), self.row(page, SCHOOL).locator(".ws-task__glyph"), self.row(page, SCHOOL).locator(".ws-item")):
                    box = control.bounding_box()
                    assert box
                    self.assertGreaterEqual(box["height"], 44, "touch target")
                self.assertGreaterEqual(page.evaluate(MEASURE, {"selector": ".ws-item__s"})["ratio"], 4.5)
                self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), PHONE["width"])
                shot(page, f"346-tasks-phone-390-{'dark' if dark else 'light'}")

    def test_08_swipe_left_reveals_done_and_undo_restores_the_state(self) -> None:
        for reduced in (False, True):
            with self.subTest(reduced_motion=reduced):
                page = self.tasks(phone=True, dark=reduced, reduced=reduced)
                self.set_status(page, "labels", "open")
                page.reload()
                row = self.row(page, LABELS)
                expect(row).to_be_visible()
                done = row.get_by_role("button", name=re.compile("^Done"))
                expect(done).to_be_hidden()  # nothing is revealed until the swipe
                before = self.task(page, "labels")
                self.swipe_left(page, row.locator(".ws-task__fg"))
                expect(done).to_be_visible()
                box = done.bounding_box()
                assert box
                self.assertGreaterEqual(box["width"], 44)
                shot(page, f"346-tasks-swipe-390-{'dark' if reduced else 'light'}")
                self.assertEqual(self.task(page, "labels")["status"], "open", "a swipe alone changes nothing")
                done.tap()
                toast = page.locator(".ui-toast")
                expect(toast).to_contain_text(f"#{self.numbers['labels']} moved to Done")
                # Closing by swipe is one of the moments that winks (#352 AC-1): the same Undo toast carries it.
                expect(page.locator(".ui-toast").filter(has_text=f"#{self.numbers['labels']} moved to Done").locator(".kreska")).to_have_attribute("data-expression", "wink")
                self.assertEqual(self.task(page, "labels")["status"], "done")
                toast.get_by_role("button", name="Undo").tap()
                expect(page.locator(".ui-toast").filter(has_text="back to To do")).to_be_visible()
                after = self.task(page, "labels")
                self.assertEqual(after["status"], "open")
                self.assertEqual(after["version"], before["version"] + 2)
                expect(self.row(page, LABELS).locator(".ws-task__glyph .ui-glyph--open")).to_have_count(1)
                page.wait_for_timeout(500)
                # The restored row is not left under the sticky controls (#1628): the List shows it between them and the toast, with no scroll of the person's.
                place = page.evaluate("""(sel) => {
                    const row = [...document.querySelectorAll('.ws-task')].find((el) => el.textContent.includes(sel));
                    const controls = document.querySelector('.ws-task-controls');
                    const toast = document.querySelector('.ui-toast');
                    const box = row.getBoundingClientRect();
                    return { top: box.top, bottom: box.bottom, controls: controls ? controls.getBoundingClientRect().bottom : null, toast: toast ? toast.getBoundingClientRect().top : window.innerHeight };
                }""", LABELS)
                self.assertIsNotNone(place["controls"], "the phone List has its sticky controls")
                self.assertGreaterEqual(place["top"], place["controls"] - 1, f"the restored row is below the sticky controls: {place}")
                self.assertLessEqual(place["bottom"], place["toast"] + 1, f"and above the toast: {place}")
                # A vertical scroll is not a swipe, and a tap on a revealed row closes it instead of opening Details.
                self.swipe_left(page, self.row(page, LABELS).locator(".ws-task__fg"))
                expect(self.row(page, LABELS).get_by_role("button", name=re.compile("^Done"))).to_be_visible()
                self.row(page, LABELS).locator(".ws-item").tap()
                expect(self.row(page, LABELS).get_by_role("button", name=re.compile("^Done"))).to_be_hidden()
                expect(page.locator("#details").get_by_role("heading", name=LABELS)).to_have_count(0)

    def test_09_one_tap_on_a_phone_glyph_moves_the_task_forward(self) -> None:
        page = self.tasks(phone=True)
        self.set_status(page, "school", "open")
        page.reload()
        row = self.row(page, SCHOOL)
        row.locator(".ws-task__glyph").tap()
        expect(page.locator(".ui-toast")).to_contain_text(f"#{self.numbers['school']} moved to Doing")
        self.assertEqual(self.task(page, "school")["status"], "in_progress")
        page.locator(".ui-toast").get_by_role("button", name="Undo").tap()
        expect(page.locator(".ui-toast").filter(has_text="back to To do")).to_be_visible()
        self.assertEqual(self.task(page, "school")["status"], "open")

    # ---------------------------------------------------------------- AC-3: drag and drop keeps its keyboard way

    def test_10_moving_between_columns_keeps_its_keyboard_way_and_its_announcement(self) -> None:
        page = self.tasks()
        self.set_status(page, "labels", "open")
        page.reload()
        spoken = page.locator(".tb-wrap > p[aria-live]")
        open_, doing = page.get_by_role("region", name="To do", exact=True), page.get_by_role("region", name="Doing", exact=True)
        button = self.card(open_, LABELS).get_by_role("button", name=LABELS, exact=True)
        button.focus()
        page.keyboard.press("Space")
        expect(spoken).to_contain_text(f"Picked up “{LABELS}” in To do.")
        page.keyboard.press("ArrowRight")
        expect(spoken).to_contain_text("Doing.")
        page.keyboard.press("Space")
        expect(self.card(doing, LABELS)).to_be_visible()
        # The move is confirmed in the bottom toast with Undo, so no banner shifts the board (#763 C3).
        expect(page.locator(".ui-toast").filter(has_text=f"#{self.numbers['labels']} moved to Doing").get_by_role("button", name="Undo")).to_be_visible()
        expect(page.locator(".tb-note--ok")).to_have_count(0)
        self.assertEqual(self.task(page, "labels")["status"], "in_progress")
        # The mouse still drags a card into another column, once its arrival has settled.
        expect(self.card(doing, LABELS)).not_to_have_class(re.compile("is-arrived"), timeout=5000)
        page.wait_for_function("() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getComputedTiming().endTime === Infinity)")
        box = self.card(doing, LABELS).bounding_box()
        target = page.get_by_role("region", name="Done", exact=True).locator(".tb-col__cards").bounding_box()
        assert box and target
        page.mouse.move(box["x"] + 24, box["y"] + 14)
        page.mouse.down()
        page.mouse.move(box["x"] + 40, box["y"] + 26, steps=4)
        page.mouse.move(target["x"] + target["width"] / 2, target["y"] + 60, steps=10)
        page.mouse.up()
        page.wait_for_timeout(500)
        expect(self.card(page.get_by_role("region", name="Done", exact=True), LABELS)).to_be_visible()
        self.wait_status(page, "labels", "done")
        self.set_status(page, "labels", "open")

    def test_11_phone_feedback_clears_the_real_footer_and_keeps_actions_reachable(self) -> None:
        """Real state changes, Undo and offline failures at both themes and larger text sizes."""
        for dark in (False, True):
            for width, factor, safe_padding in ((390, 1, 0), (320, 1, 0), (390, 1.25, 34), (320, 2, 34)):
                with self.subTest(dark=dark, width=width, text_size=factor):
                    setup = self.page('ada')
                    self.set_status(setup, 'labels', 'open')
                    page = self.tasks(phone=True, dark=dark)
                    page.set_viewport_size({'width': width, 'height': 844 if width == 390 else 568})
                    page.add_style_tag(content=f'html {{ font-size: {16 * factor}px !important; }}')
                    row = self.row(page, LABELS)
                    if width == 320 and factor == 1:
                        # The search keeps its whole placeholder on a 320 px phone: "Search", not "Searc" (release audit P3 20).
                        room = page.get_by_label('Search tasks').evaluate("""el => { const ctx = document.createElement('canvas').getContext('2d'), s = getComputedStyle(el);
                            ctx.font = `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
                            return { room: el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight), word: ctx.measureText(el.placeholder).width }; }""")
                        self.assertGreaterEqual(room['room'] + 0.5, room['word'], f'the placeholder fits its field: {room}')
                    before = self.task(page, 'labels')
                    row.get_by_role('button', name='To do. Set to Doing').tap()
                    toast = page.locator('.ui-toast')
                    expect(toast).to_contain_text('moved to Doing')
                    # A changing safe-area footprint must move an already-visible toast.
                    if safe_padding:
                        page.add_style_tag(content=f'.ui-bottomnav {{ padding-bottom: {safe_padding}px !important; }}')
                    self.feedback_geometry(page, 'confirmed', dark, width, factor)
                    if factor == 1:
                        shot(page, f"375-feedback-success-{width}-{'dark' if dark else 'light'}")
                    # The same feedback follows live footer removal/reappearance on resize.
                    if factor == 1.25:
                        page.set_viewport_size({'width': 1024, 'height': 844})
                        expect(page.get_by_role('navigation', name='Main places')).to_have_count(0)
                        page.wait_for_function("() => Math.abs(innerHeight - document.querySelector('.ui-toast').getBoundingClientRect().bottom - 20) <= 1")
                        page.set_viewport_size({'width': width, 'height': 844})
                        self.feedback_geometry(page, 'footer returns', dark, width, factor)
                    toast.get_by_role('button', name='Undo', exact=True).tap()
                    expect(page.locator('.ui-toast').filter(has_text='back to To do')).to_be_visible()
                    stored = self.task(page, 'labels')
                    self.assertEqual((stored['status'], stored['version']), ('open', before['version'] + 2))
                    page.locator('.ui-toast__close').last.tap()
                    expect(page.locator('.ui-toast')).to_have_count(0)
                    if width == 320 and factor == 1:
                        shot(page, f"346-tasks-phone-320-{'dark' if dark else 'light'}")
                    page.wait_for_load_state('networkidle')
                    page.context.set_offline(True)
                    row.get_by_role('button', name='To do. Set to Doing').tap()
                    expect(page.locator('.ui-toast--danger')).to_contain_text('Flux could not be reached')
                    self.feedback_geometry(page, 'offline', dark, width, factor)
                    message = page.locator('.ui-toast__msg')
                    if message.evaluate('el => el.scrollHeight > el.clientHeight + 1'):
                        expect(message).to_have_attribute('tabindex', '0')
                        message.focus()
                        page.keyboard.press('End')
                        page.wait_for_function("() => { const el = document.querySelector('.ui-toast__msg'); return el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1; }")
                    if factor == 1:
                        shot(page, f"375-feedback-error-{width}-{'dark' if dark else 'light'}")
                    page.context.set_offline(False)
                    self.assertEqual(self.task(page, 'labels')['version'], stored['version'])
                    page.locator('.ui-toast__close').tap()
                    expect(page.locator('.ui-toast')).to_have_count(0)
                    # Spokój (#507): a project's views have no capsule; Home is one navigation away.
                    page.goto(f"{ORIGIN}/")
                    expect(page.get_by_role('heading', level=1, name='Home')).to_be_visible()

    def test_12_desktop_feedback_keeps_the_final_task_title_readable(self) -> None:
        """Real initial Undo and aftermath at the list's last task, with focus and stored versions."""
        for dark in (False, True):
            for height in (900, 600):
                with self.subTest(dark=dark, height=height):
                    setup = self.page('ada')
                    self.set_status(setup, 'supplier', 'open')
                    page = self.tasks(dark=dark)
                    page.set_viewport_size({'width': 1440, 'height': height})
                    choose_view(page, 'List')
                    pane = page.locator('.tb-root > .pane-scroll')
                    last = self.row(page, LORA).locator('.ws-item__t')
                    last.scroll_into_view_if_needed()
                    before = self.task(page, 'supplier')
                    self.row(page, SUPPLIER).get_by_role('button', name='To do. Set to Doing').click()
                    self.wait_status(page, 'supplier', 'in_progress')
                    toast = page.locator('.ui-toast').filter(has_text=f"#{self.numbers['supplier']} moved to Doing")
                    expect(toast.get_by_role('button', name='Undo', exact=True)).to_be_visible()
                    # The person scans the last task while feedback is shown; focusing it must
                    # preserve its title rather than let the overlay conceal a focused row.
                    last_button = self.row(page, LORA).locator('.ws-item')
                    last_button.focus()
                    expect(last_button).to_be_focused()
                    with self.subTest(feedback='available Undo'):
                        self.desktop_feedback_geometry(page, pane, last, 'undo', dark, height)
                    page.keyboard.press('z')
                    aftermath = page.locator('.ui-toast').filter(has_text=f"#{self.numbers['supplier']} back to To do")
                    expect(aftermath).to_be_visible()
                    self.wait_status(page, 'supplier', 'open')
                    self.assertEqual(self.task(page, 'supplier')['version'], before['version'] + 2)
                    expect(last_button).to_be_focused()
                    with self.subTest(feedback='Undo aftermath'):
                        self.desktop_feedback_geometry(page, pane, last, 'aftermath', dark, height)
                    # Natural expiry must preserve the person's row focus; clicking the
                    # Dismiss button deliberately moves focus to that control.
                    expect(page.locator('.ui-toast')).to_have_count(0, timeout=7000)
                    expect(last_button).to_be_focused()

    def test_13_middle_reading_survives_feedback_resize_and_view_retirement(self) -> None:
        setup = self.page('ada')
        ids = []
        for index in range(20):
            item = self.api(setup, 'POST', f"/api/v1/projects/{self.ids['project']}/work",
                            {'title': f'Read garden sensor calibration note {index + 1:02d}', 'clientCommandId': str(uuid.uuid4())}, status=201)
            ids.append(item['id'])
        for dark in (False, True):
            with self.subTest(dark=dark):
                self.set_status(setup, 'supplier', 'open')
                self.api(setup, 'POST', f"/api/v1/work/{self.ids['supplier']}/place", {'edge': 'bottom'}, status=200)  # a task whose state changes lands on top: back under the notes it came from
                # The held change below is already stored, so its own event would read the list again over the live stream (#1101)
                # at a moment of its own, possibly between the two measurements. Without the stream the reorder comes with the answer.
                page = self.tasks(dark=dark, quiet_stream=True)
                choose_view(page, 'List')
                pane = page.locator('.tb-root > .pane-scroll')
                held = []
                address = re.compile(r'/api/v1/work/' + self.ids['supplier'] + r'$')
                def hold(route, *, held=held, page=page):
                    if route.request.method == 'PATCH' and not held:
                        held.append((route, route.fetch()))
                        page.evaluate("window.__statePatchHeld = true")
                    else:
                        route.continue_()
                page.route(address, hold)
                self.row(page, SUPPLIER).get_by_role('button', name='To do. Set to Doing').click()
                page.wait_for_function("window.__statePatchHeld === true")
                self.assertEqual(len(held), 1)
                self.assertEqual(held[0][1].status, 200, 'the delayed answer is a genuinely stored change')
                middle = page.locator(f'.ws-task[data-work-id="{ids[9]}"] .ws-item')
                middle.scroll_into_view_if_needed()
                middle.focus()
                page.wait_for_timeout(100)
                before = middle.bounding_box()['y']
                held[0][0].fulfill(response=held[0][1])
                # Keep interception until this context closes. Removing the last route here races
                # Chromium's Fetch.disable against the state change's follow-up /me request
                # (microsoft/playwright#41802); that request can disappear before reaching the API.
                # Later requests pass through above, so only this first PATCH is held.
                toast = page.locator('.ui-toast').filter(has_text=f"#{self.numbers['supplier']} moved to Doing")
                expect(toast).to_be_visible()
                page.wait_for_timeout(300)
                expect(middle).to_be_focused()
                self.assertAlmostEqual(middle.bounding_box()['y'], before, delta=2, msg='feedback preserves the visible middle-row reading anchor through the stored reorder')
                self.desktop_feedback_geometry(page, pane, middle.locator('.ws-item__t'), 'middle', dark, 900)
                page.set_viewport_size({'width': 1440, 'height': 600})
                expect(middle).to_be_focused()
                self.desktop_feedback_geometry(page, pane, middle.locator('.ws-item__t'), 'middle-resized', dark, 600)
                page.set_viewport_size({'width': 1440, 'height': 900})
                choose_view(page, 'Board')
                expect(toast).to_be_visible()
                page.wait_for_function("() => {const pane=document.querySelector('.tb-root > .pane-scroll').getBoundingClientRect(), root=document.querySelector('.tb-root').getBoundingClientRect();return Math.abs(pane.bottom-root.bottom)<=1;}", timeout=8000)
                choose_view(page, 'List')
                page.set_viewport_size({'width': 390, 'height': 844})
                expect(page.locator('.tb-bar').get_by_role('button', name='Mine', exact=True)).to_be_visible()
                page.wait_for_function("() => {const pane=document.querySelector('.tb-root > .pane-scroll').getBoundingClientRect(), root=document.querySelector('.tb-root').getBoundingClientRect();return Math.abs(pane.bottom-root.bottom)<=1;}", timeout=8000)
                page.set_viewport_size({'width': 1440, 'height': 900})
                middle.scroll_into_view_if_needed()
                middle.focus()
                page.wait_for_timeout(100)
                before = pane.evaluate('el => el.scrollTop')
                # An Undo toast lasts 10 s (#1424), longer than this check waits. It is dismissed without moving focus
                # (a DOM click, as a timeout would), so the focus check below still proves the toast leaving keeps the reader's row.
                page.locator('.ui-toast__close').last.evaluate('el => el.click()')
                expect(page.locator('.ui-toast')).to_have_count(0)
                expect(middle).to_be_focused()
                self.assertAlmostEqual(pane.evaluate('el => el.scrollTop'), before, delta=2, msg='middle reading remains stable when feedback expires')
                page.wait_for_function("() => {const pane=document.querySelector('.tb-root > .pane-scroll').getBoundingClientRect(), root=document.querySelector('.tb-root').getBoundingClientRect();return Math.abs(pane.bottom-root.bottom)<=1;}", timeout=8000)

    def desktop_feedback_geometry(self, page: Page, pane: Locator, last: Locator, state: str, dark: bool, height: int) -> None:
        page.wait_for_function("() => [...document.querySelectorAll('.ui-toast')].every(el => getComputedStyle(el).transform === 'none')")
        page.wait_for_timeout(100)
        observed = last.evaluate("""el => {
            const pane = el.closest('.pane-scroll'), bounds = pane.getBoundingClientRect();
            const rect = r => ({left:r.left,right:r.right,top:r.top,bottom:r.bottom});
            const range = document.createRange(); range.selectNodeContents(el);
            const lines = [...range.getClientRects()].map(rect);
            const toasts = [...document.querySelectorAll('.ui-toast')].map(n => rect(n.getBoundingClientRect()));
            const overlap = (a,b) => Math.min(a.right,b.right) > Math.max(a.left,b.left) && Math.min(a.bottom,b.bottom) > Math.max(a.top,b.top);
            return {pane:rect(bounds),title:el.textContent,lines,toasts,scrollTop:pane.scrollTop,
                covered:lines.some(line => toasts.some(toast => overlap(line,toast))),
                visible:lines.every(line => line.top >= bounds.top && line.bottom <= bounds.bottom),
                readable:lines.every(line => {const hit=document.elementFromPoint((line.left+line.right)/2,(line.top+line.bottom)/2);return !!hit && (hit === el || el.contains(hit));})};
        }""")
        print('Desktop Tasks feedback geometry', json.dumps({'engine':os.environ.get('FLUX_UI_BROWSER'), 'state':state,'dark':dark,'height':height,**observed}), flush=True)
        shot(page, f"375-desktop-feedback-{state}-{height}-{'dark' if dark else 'light'}")
        self.assertEqual(observed['title'], last.inner_text())
        self.assertTrue(observed['visible'], 'the complete final task title remains in the task scrollport')
        self.assertFalse(observed['covered'], 'feedback must not overlap any rendered line of the final task title')
        self.assertTrue(observed['readable'], 'every title line remains hit-testable above the feedback')
        self.assertTrue(pane.evaluate('el => el.scrollHeight >= el.clientHeight'))

    def feedback_geometry(self, page: Page, state: str, dark: bool, width: int, factor: float) -> None:
        page.wait_for_function("() => document.getAnimations().every(a => a.playState !== 'running' || a.effect?.getComputedTiming().endTime === Infinity)")
        page.wait_for_function("""allowance => {
            const toast = document.querySelector('.ui-toast');
            const nav = document.querySelector('.ui-bottomnav') ?? document.querySelector('.phone-fab');
            return toast && nav && getComputedStyle(toast).transform === 'none'
                && toast.getAnimations().every(a => a.playState !== 'running')
                && toast.getBoundingClientRect().bottom <= nav.getBoundingClientRect().top - 8 + allowance;
        }""", arg=GAP_ALLOWANCE)
        observed = page.evaluate("""() => {
            const toast = document.querySelector('.ui-toast');
            const nav = document.querySelector('.ui-bottomnav') ?? document.querySelector('.phone-fab');
            const fab = document.querySelector('.phone-fab');
            const t = toast.getBoundingClientRect(), n = nav.getBoundingClientRect();
            const f = fab?.getBoundingClientRect() ?? null;
            const intersects = (a,b) => Math.min(a.right,b.right) > Math.max(a.left,b.left) && Math.min(a.bottom,b.bottom) > Math.max(a.top,b.top);
            const controls = [...toast.querySelectorAll('button'), ...nav.querySelectorAll('a'), ...(fab ? [fab] : [])].map(el => {
                const r = el.getBoundingClientRect();
                const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
                return {name: el.getAttribute('aria-label') || el.textContent, width: r.width, height: r.height,
                    hit: hit === el || el.contains(hit), within: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight};
            });
            return {gap: n.top - t.bottom, toast: {top: t.top, bottom: t.bottom, left: t.left, right: t.right},
                nav: {top: n.top, height: n.height}, fab: f && {left: f.left, right: f.right, top: f.top, bottom: f.bottom},
                toastFabGap: f ? f.top - t.bottom : null, toastOverlapsFab: f ? intersects(t, f) : false, controls};
        }""")
        self.assertGreaterEqual(observed['gap'], 8 - GAP_ALLOWANCE)
        self.assertFalse(observed['toastOverlapsFab'], 'the persistent Undo toast must not cover the floating Create control')
        if observed['fab']:
            self.assertGreaterEqual(observed['toastFabGap'], 8 - GAP_ALLOWANCE, 'leave a clear gap between feedback and floating Create')
        self.assertGreaterEqual(observed['toast']['top'], 0)
        self.assertGreaterEqual(observed['toast']['left'], 0)
        self.assertLessEqual(observed['toast']['right'], width)
        for control in observed['controls']:
            self.assertGreaterEqual(control['width'], 44, control)
            self.assertGreaterEqual(control['height'], 44, control)
            self.assertTrue(control['hit'] and control['within'], control)
        print('Tasks feedback geometry', json.dumps({'engine': os.environ.get('FLUX_UI_BROWSER'), 'state': state,
              'dark': dark, 'width': width, 'text_size': factor, **observed}, ensure_ascii=False))


if __name__ == "__main__":
    unittest.main()
