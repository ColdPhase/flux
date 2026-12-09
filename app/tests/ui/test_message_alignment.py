"""#481: messages belong to their author's side in the project stream and replies.

Real accounts and persisted messages/references. Only the first send response is held then
failed to exercise the actual outbox; retry reaches the API. Agent identity/geometry is
covered with real agent writes by task-discussion-actors.e2e.ts.
"""

from __future__ import annotations

import json
import re
import unittest
import uuid

from playwright.sync_api import expect, sync_playwright

from author_columns import assert_author_column
from message_layout import assert_no_sideways_scroll, covered_parts, covered_text, intersects, pointer_read, rect, settle, showing, start_counting, stop_counting, toolbars
from test_app_shell import DESKTOP, ORIGIN, PHONE, UI_BROWSER, UPSTREAM, shot, start_forwarder

PASSWORD = "messages belong to their authors"
LONG = ("Averyveryverylongwordwithoutanyspacesthatkeepsgoingandgoingandgoingandgoingandgoing and "
        "https://example.test/a/really/long/path/that/never/ends/and/ends/in/a/query?x=1&y=2&z=3 end.")
NAMES = {"ada": "Ada Kowalska", "jonas": "Jonas Berg"}
# Below this pane width a thread puts the message toolbar in the bubble's corner (work/message-actions.css, #763 A4).
NARROW_THREAD = 520


class MessageAlignment(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, UI_BROWSER).launch()
        expect.set_options(timeout=10000)
        cls.states, cls.ids, contexts = {}, {}, {}
        stamp = uuid.uuid4().hex[:12]
        for key, name in NAMES.items():
            context = cls.browser.new_context(base_url=ORIGIN, service_workers="block")
            response = context.request.post("/api/auth/sign-up/email", data={
                "email": f"alignment-{key}-{stamp}@example.test", "password": PASSWORD, "name": name,
            }, headers={"origin": ORIGIN})
            assert response.status == 200, response.text()
            cls.ids[key] = context.request.get("/api/v1/me").json()["user"]["id"]
            cls.states[key], contexts[key] = context.storage_state(), context
        owner = contexts["ada"]
        workspace = cls.post(owner, "/api/v1/workspaces", {"name": "Community garden"})
        cls.workspace = workspace["id"]
        cls.post(owner, f"/api/v1/workspaces/{workspace['id']}/members", {
            "email": f"alignment-jonas-{stamp}@example.test", "role": "member",
        })
        project = cls.post(owner, f"/api/v1/workspaces/{workspace['id']}/projects", {
            "name": "Garden sensors", "visibility": "workspace",
        })
        cls.project = project["id"]
        material = cls.post(owner, f"/api/v1/projects/{cls.project}/docs", {
            "title": "Readings from the raised beds", "body": "Bed 4 dries earlier than bed 2.",
        })
        cls.source = {"materialId": material["id"], "version": material["version"]}
        cls.roots, cls.replies = {}, {}
        for key in NAMES:
            cls.roots[key] = cls.post(contexts[key], f"/api/v1/projects/{cls.project}/conversations", {
                "body": "Should the first sensors measure soil moisture?" if key == "ada" else "Start with the raised beds.",
                "clientMessageId": str(uuid.uuid4()), **({"source": cls.source} if key == "ada" else {}),
            })
        cls.quoted = cls.post(owner, f"/api/v1/projects/{cls.project}/conversations", {
            "body": "A note from the tests.\n\n> Ada Kowalska:\n> The soil sensor reads 18%.\n> It needs a second check.",
            "clientMessageId": str(uuid.uuid4()),
        })
        for key in ("jonas", "ada"):
            cls.replies[key] = cls.post(contexts[key], f"/api/v1/conversations/{cls.roots['ada']['id']}/messages", {
                "body": "I can compare the probes tomorrow." if key == "jonas" else "I will bring the readings.",
                "clientMessageId": str(uuid.uuid4()),
            })
        cls.post(owner, f"/api/v1/projects/{cls.project}/work", {
            "title": "Compare the two probes", "clientCommandId": str(uuid.uuid4()),
        })
        cls.short = cls.post(owner, f"/api/v1/projects/{cls.project}/conversations", {
            "body": "@Jon", "clientMessageId": str(uuid.uuid4()),
        })
        cls.short_reply = cls.post(owner, f"/api/v1/conversations/{cls.short['id']}/messages", {
            "body": "Jon", "clientMessageId": str(uuid.uuid4()),
        })
        for message in (cls.short["messages"][0], cls.short_reply):
            cls.post(owner, f"/api/v1/projects/{cls.project}/work", {
                "title": "Raised beds by the fence: the volunteers need a readable blocked task card",
                "sources": [{"type": "message", "id": message["id"]}],
                "clientCommandId": str(uuid.uuid4()),
            })
        cls.dm = cls.post(owner, f"/api/v1/workspaces/{workspace['id']}/dms", {"participantIds": [cls.ids["jonas"]]})
        cls.dm_messages = []
        for key, body in (("jonas", "The school can lend us two ESP32 kits from the robotics club."),
                          ("ada", "Great. Let us keep it between us until she confirms."),
                          ("ada", "I will check with the volunteers tomorrow.")):
            cls.dm_messages.append(cls.post(contexts[key], f"/api/v1/dms/{cls.dm['id']}/messages", {
                "body": body, "clientMessageId": str(uuid.uuid4()),
            }))
        # Keep the established three-message own/grouping fixture indices stable.
        cls.dm_quoted = cls.post(contexts["jonas"], f"/api/v1/dms/{cls.dm['id']}/messages", {
            "body": "A plan for the weekend.\n\n> Jonas Berg:\n> Meet by the greenhouse at nine.",
            "clientMessageId": str(uuid.uuid4()),
        })
        group_project = cls.post(owner, f"/api/v1/workspaces/{workspace['id']}/projects", {"name": "Probe planning", "visibility": "workspace"})
        cls.group_project = group_project["id"]
        cls.groups = []
        for key, body in (("ada", "I can bring the probes."), ("ada", "And the spare batteries."),
                          ("jonas", "I will ask the volunteers."), ("jonas", "We can meet by the raised beds.")):
            started = cls.post(contexts[key], f"/api/v1/projects/{cls.group_project}/conversations", {
                "body": body, "clientMessageId": str(uuid.uuid4()),
            })
            cls.groups.append(started["messages"][0])
        cls.group_thread = cls.post(owner, f"/api/v1/projects/{cls.group_project}/conversations", {
            "body": "Could we test the moisture readings together?", "clientMessageId": str(uuid.uuid4()),
        })
        cls.group_replies = []
        for body in ("Saturday morning works.", "I will bring a notebook."):
            cls.group_replies.append(cls.post(owner, f"/api/v1/conversations/{cls.group_thread['id']}/messages", {
                "body": body, "clientMessageId": str(uuid.uuid4()),
            }))
        # #591: long words and addresses, cards and runs from both people, in a project thread, in the private
        # conversation and in its thread, so the layout is judged on content that stretches it.
        cls.wide = cls.post(contexts["jonas"], f"/api/v1/projects/{cls.project}/conversations", {
            "body": "A long word and an address: " + LONG, "clientMessageId": str(uuid.uuid4()),
        })
        cls.wide_replies = []
        for key, body in (("jonas", LONG), ("jonas", "Second right after."), ("ada", LONG), ("ada", "Short from me."), ("jonas", "Thanks!")):
            cls.wide_replies.append(cls.post(contexts[key], f"/api/v1/conversations/{cls.wide['id']}/messages", {
                "body": body, "clientMessageId": str(uuid.uuid4()),
            }))
        for reply in (cls.wide_replies[1], cls.wide_replies[3]):
            cls.post(owner, f"/api/v1/projects/{cls.project}/work", {
                "title": "Raised beds by the fence: the volunteers need a readable blocked task card",
                "sources": [{"type": "message", "id": reply["id"]}], "clientCommandId": str(uuid.uuid4()),
            })
        # #665: a thread whose messages carry a task and a decision with realistic titles (40 to 60
        # characters) and long state lines, so the narrow thread panel and sheet are judged on what they show of each.
        # It has a project of its own, so the other tests' streams are unchanged.
        cls.cards_project = cls.post(owner, f"/api/v1/workspaces/{workspace['id']}/projects", {"name": "Gesture lamp", "visibility": "workspace"})["id"]
        cls.cards = cls.post(contexts["jonas"], f"/api/v1/projects/{cls.cards_project}/conversations", {
            "body": "Far east bed: -112 dBm through the hedge.", "clientMessageId": str(uuid.uuid4()),
        })
        card_sources = [cls.cards["messages"][0]] + [cls.post(contexts[key], f"/api/v1/conversations/{cls.cards['id']}/messages", {
            "body": body, "clientMessageId": str(uuid.uuid4()),
        }) for key, body in (("ada", "Then let us measure soil moisture first."), ("jonas", "The hedge blocks the far beds, so I walked the range again."))]
        cls.card_titles = {"work": "Put two boards on the far beds to test the LoRa range",
                           "decision": "Measure soil moisture first; frost warnings later"}
        # The conversation column shows roots only: one more root for a decision, beside the task's root.
        cls.stream_titles = {"work": cls.card_titles["work"],
                             "decision": "Use the capacitive probe on every raised bed this season"}
        cls.post(owner, f"/api/v1/projects/{cls.cards_project}/work", {
            "title": cls.card_titles["work"], "status": "in_progress", "owners": [{"kind": "human", "id": cls.ids["jonas"]}],
            "sources": [{"type": "message", "id": card_sources[0]["id"]}], "clientCommandId": str(uuid.uuid4()),
        })
        decision = cls.post(owner, f"/api/v1/projects/{cls.cards_project}/decisions", {
            "title": cls.card_titles["decision"], "sources": [{"type": "message", "id": card_sources[1]["id"]}],
        })
        cls.post(owner, f"/api/v1/decisions/{decision['id']}/accept", {"expectedVersion": 1})
        stream_decision_root = cls.post(contexts["jonas"], f"/api/v1/projects/{cls.cards_project}/conversations", {
            "body": "The capacitive probes survived the rain.", "clientMessageId": str(uuid.uuid4()),
        })
        stream_decision = cls.post(owner, f"/api/v1/projects/{cls.cards_project}/decisions", {
            "title": cls.stream_titles["decision"], "sources": [{"type": "message", "id": stream_decision_root["messages"][0]["id"]}],
        })
        cls.post(owner, f"/api/v1/decisions/{stream_decision['id']}/accept", {"expectedVersion": 1})
        cls.dm_root = cls.dm_messages[0]["id"]
        for key, body in (("jonas", LONG), ("jonas", "A second one straight after."), ("ada", LONG), ("ada", "Short from me."), ("jonas", "Thanks!")):
            cls.post(contexts[key], f"/api/v1/dms/{cls.dm['id']}/threads/{cls.dm_root}/replies", {"body": body, "clientMessageId": str(uuid.uuid4())})
        for key, body in (("jonas", LONG), ("ada", LONG), ("jonas", "Thanks!"), ("ada", "Hello there, this is a longer message so that wrapping happens beside the toolbar for sure.")):
            cls.post(contexts[key], f"/api/v1/dms/{cls.dm['id']}/messages", {"body": body, "clientMessageId": str(uuid.uuid4())})
        for context in contexts.values():
            context.close()

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.pw.stop()

    @staticmethod
    def post(context, path, body):
        response = context.request.post(path, data=body, headers={"origin": ORIGIN})
        assert response.status in (200, 201), response.text()
        return response.json()

    def page(self, who="ada", *, phone=False, dark=False):
        context = self.browser.new_context(base_url=ORIGIN, storage_state=self.states[who],
            viewport=PHONE if phone else DESKTOP, is_mobile=phone, has_touch=phone,
            color_scheme="dark" if dark else "light", locale="en-GB", reduced_motion="reduce",
            service_workers="block")
        self.addCleanup(context.close)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        return page

    def assert_side(self, page, row, mine):
        """Inspect actual bubble/face edges against the reading column, independent of CSS classes."""
        expect(row).to_be_visible()
        row.scroll_into_view_if_needed()
        assert_author_column(self, row, page.viewport_size["width"], "own" if mine else "other")
        geometry = row.evaluate("""el => {
          const parent = el.parentElement, style = getComputedStyle(parent), bounds = parent.getBoundingClientRect();
          const bubble = el.querySelector(':scope > .message-bubble').getBoundingClientRect();
          const face = el.querySelector(':scope > :is(.ui-avatar, .author-face), :scope > .thread__root-meta > :is(.ui-avatar, .author-face)')?.getBoundingClientRect();
          return {left: bounds.left + parseFloat(style.paddingLeft), right: bounds.right - parseFloat(style.paddingRight),
            bubbleLeft: bubble.left, bubbleRight: bubble.right, faceLeft: face?.left, faceRight: face?.right};
        }""")
        gap = 42 if page.viewport_size["width"] <= 680 else 44
        if mine:
            self.assertAlmostEqual(geometry["bubbleRight"], geometry["right"], delta=1, msg=str(geometry))
        else:
            self.assertAlmostEqual(geometry["faceLeft"], geometry["left"], delta=1, msg=str(geometry))
            self.assertAlmostEqual(geometry["bubbleLeft"], geometry["left"] + gap, delta=1, msg=str(geometry))
        self.assertGreaterEqual(geometry["bubbleLeft"], geometry["left"] - 1, geometry)
        self.assertLessEqual(geometry["bubbleRight"], geometry["right"] + 1, geometry)
        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), page.viewport_size["width"])

    def test_01_saved_messages_follow_the_viewer_in_stream_and_thread(self):
        for who, phone, dark in (("ada", False, False), ("ada", True, False), ("ada", False, True),
                                  ("ada", True, True), ("jonas", False, False), ("jonas", True, False)):
            with self.subTest(who=who, phone=phone, dark=dark):
                page = self.page(who, phone=phone, dark=dark)
                page.goto(f"/projects/{self.project}")
                for key, root in self.roots.items():
                    row = page.locator(f"#message-{root['messages'][0]['id']}")
                    self.assert_side(page, row, key == who)
                event = page.locator(".convo-notice").filter(has_text="Compare the two probes")
                assert_author_column(self, event, page.viewport_size["width"], "neutral task notice")
                card = page.locator(f"#message-{self.roots['ada']['messages'][0]['id']} .wiki-card")
                expect(card).to_have_attribute("href", f"/materials/{self.source['materialId']}/versions/1")
                self.assertTrue(card.evaluate("""el => {const r=el.getBoundingClientRect(), b=el.closest('.message-bubble').getBoundingClientRect();
                    return r.left >= b.left && r.right <= b.right;}"""), "the reference stays within its bubble")
                if who == "ada":
                    shot(page, f"message-alignment-stream-{'phone' if phone else 'desktop'}-{'dark' if dark else 'light'}-{UI_BROWSER}")
                root = page.locator(f"#message-{self.roots['ada']['messages'][0]['id']}")
                root.get_by_role("button", name=re.compile(r"^2 replies")).click()
                thread = page.get_by_role("complementary", name="Replies").or_(page.get_by_role("dialog", name="Replies"))
                if phone:
                    # "Replying to · …" has its own line above the box (visual review 2026-11-17: under it, it was pressed against the screen's
                    # lower edge), and the thread says nothing about its audience (#871).
                    line, box = rect(thread.locator(".project-convo__current-thread")), rect(thread.locator("#thread-composer"))
                    self.assertLessEqual(line["bottom"], box["top"] + 1, f"the phone thread footer puts its line above the box ({line} {box})")
                    expect(thread.locator(".composer__audience")).to_have_count(0)
                self.assert_side(page, thread.locator(".thread__root"), who == "ada")
                for key, reply in self.replies.items():
                    row = thread.locator(f"#message-{reply['id']}")
                    self.assert_side(page, row, key == who)
                    # Actions remain keyboard-reachable on either side and do not cover the name.
                    more = row.get_by_role("button", name="Message actions" if phone else "More actions", exact=True)
                    more.focus()
                    expect(more).to_be_focused()
                    if key == who:
                        continue
                    self.assertTrue(row.locator(".project-convo__message-meta strong").evaluate("""el => {
                      const r = el.getBoundingClientRect(), hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
                      return !!hit && el.contains(hit);
                    }"""), "the author remains readable beside the action control")
                if who == "ada":
                    shot(page, f"message-alignment-thread-{'phone' if phone else 'desktop'}-{'dark' if dark else 'light'}-{UI_BROWSER}")
                thread.get_by_role("button", name="Close replies").click()
                expect(root.get_by_role("button", name=re.compile(r"^2 replies"))).to_be_focused()
                if who == "ada" and not phone and not dark:
                    card.click()
                    expect(page).to_have_url(re.compile(f"/docs/{self.source['materialId']}(/versions/1)?$"))
                page.context.close()

    def test_01b_quoted_messages_are_semantic_blocks_without_markers(self):
        for phone, dark in ((False, False), (True, False), (False, True), (True, True)):
            mode = "phone-390x844-dpr1" if phone else "desktop-1440x900-dpr1"
            scheme = "dark" if dark else "light"
            page = self.page(phone=phone, dark=dark)
            page.goto(f"/projects/{self.project}")
            project_row = page.locator(f"#message-{self.quoted['messages'][0]['id']}")
            project_row.scroll_into_view_if_needed()
            quote = project_row.locator("blockquote.msg-quote")
            expect(quote).to_be_visible()
            expect(quote.get_by_text("Ada Kowalska", exact=True)).to_be_visible()
            expect(quote).to_contain_text("The soil sensor reads 18%.")
            self.assertNotIn(">", quote.inner_text())
            style = quote.evaluate("el => ({background: getComputedStyle(el).backgroundColor, accent: getComputedStyle(el).borderLeftWidth})")
            self.assertNotIn(style["background"], ("transparent", "rgba(0, 0, 0, 0)"))
            self.assertEqual(style["accent"], "2px")
            shot(page, f"message-alignment-project-quote-{mode}-{scheme}-z100-{UI_BROWSER}")
            dm = self.page(phone=phone, dark=dark)
            dm.goto(f"/dm/{self.dm['id']}")
            dm_row = dm.locator(f"#message-{self.dm_quoted['id']}")
            dm_row.scroll_into_view_if_needed()
            dm_quote = dm_row.locator("blockquote.msg-quote")
            expect(dm_quote).to_be_visible()
            expect(dm_quote.get_by_text("Jonas Berg", exact=True)).to_be_visible()
            expect(dm_quote).to_contain_text("Meet by the greenhouse at nine.")
            self.assertNotIn(">", dm_quote.inner_text())
            shot(dm, f"message-alignment-dm-quote-{mode}-{scheme}-z100-{UI_BROWSER}")

    def test_01c_project_message_menu_has_no_add_to_map_and_no_second_create_task(self):
        # "Add to map" went with the map (C-75, #1688); the computer's More still does not repeat the inline Create task.
        page = self.page()
        page.goto(f"/projects/{self.project}")
        row = page.locator(f"#message-{self.quoted['messages'][0]['id']}")
        row.hover()
        more = row.get_by_role("button", name="More actions", exact=True)
        expect(more).to_be_visible()
        more.click()
        menu = page.get_by_role("menu", name="Message actions")
        expect(menu.get_by_role("menuitem", name="Copy link", exact=True)).to_be_visible()
        expect(menu.get_by_role("menuitem", name="Add to map", exact=True)).to_have_count(0)
        self.assertEqual(menu.get_by_role("menuitem", name="Create task", exact=True).count(), 0,
                         "desktop More does not repeat the inline Create task action")
        page.keyboard.press("Escape")

    def test_02_queued_failed_and_retried_messages_stay_on_the_right(self):
        for phone in (False, True):
            for thread in (False, True):
                with self.subTest(phone=phone, thread=thread):
                    page = self.page(phone=phone)
                    suffix = f"/conversations/{self.roots['ada']['id']}" if thread else ""
                    page.goto(f"/projects/{self.project}{suffix}")
                    scope = page.get_by_role("complementary", name="Replies").or_(page.get_by_role("dialog", name="Replies")) if thread else page.get_by_role("region", name="Messages")
                    field = page.locator("#thread-composer" if thread else "#project-composer")
                    body = f"The probe is ready for tomorrow {uuid.uuid4().hex[:6]}."
                    path = f"/api/v1/conversations/{self.roots['ada']['id']}/messages" if thread else f"/api/v1/projects/{self.project}/conversations"
                    held = []

                    def hold(route):
                        if route.request.method == "POST":
                            held.append(route)
                        else:
                            route.continue_()

                    page.route(f"**{path}", hold)
                    field.fill(body)
                    page.get_by_role("button", name="Send reply" if thread else "Send message", exact=True).click()
                    queued = scope.locator("[data-client-message-id]").filter(has_text=body)
                    expect(queued).to_have_attribute("data-send-state", "sending")
                    self.assert_side(page, queued, True)
                    self.assertEqual(len(held), 1, "the real send is held at the HTTP boundary")
                    held[0].fulfill(status=503, content_type="application/json", body='{"error":{"code":"TEST_SEND_FAILED","message":"Probe message was not saved."}}')
                    expect(queued).to_have_attribute("data-send-state", "failed")
                    self.assert_side(page, queued, True)
                    shot(page, f"message-alignment-failed-{'thread' if thread else 'stream'}-{'phone' if phone else 'desktop'}-{UI_BROWSER}")
                    page.unroute(f"**{path}", hold)
                    with page.expect_response(lambda response: response.request.method == "POST" and response.url.endswith(path)) as saved:
                        queued.get_by_role("button", name="Retry", exact=True).click()
                    self.assertEqual(saved.value.status, 201, saved.value.text())
                    result = saved.value.json()
                    message = result if thread else result["messages"][0]
                    stored = scope.locator(f"#message-{message['id']}")
                    self.assert_side(page, stored, True)
                    expect(queued).to_have_count(0)
                    page.reload()
                    self.assert_side(page, scope.locator(f"#message-{message['id']}"), True)
                    page.context.close()


    def test_03_one_word_reference_keeps_a_readable_width(self):
        for width in (320, 375, 390):
            for dark in (False, True):
                with self.subTest(width=width, dark=dark):
                    page = self.page(phone=True, dark=dark)
                    page.set_viewport_size({"width": width, "height": 844})
                    page.goto(f"/projects/{self.project}")
                    root = page.locator(f"#message-{self.short['messages'][0]['id']}")
                    # In the stream the task is its card, not a chip in the message (#1424); the thread shows it as the same card under its
                    # message (design L1059, v0.2.1 audit P2-5).
                    expect(root.locator(".ws-chip")).to_have_count(0)
                    root.get_by_role("button", name=re.compile(r"^1 reply")).click()
                    thread = page.get_by_role("complementary", name="Replies").or_(page.get_by_role("dialog", name="Replies"))
                    self.assert_reference_width(page, thread.locator(".thread__root"))
                    self.assert_reference_width(page, thread.locator(f"#message-{self.short_reply['id']}"))
                    shot(page, f"spokoj-one-word-{width}-{'dark' if dark else 'light'}-{UI_BROWSER}")
                    page.context.close()

    def assert_event_cards(self, page, titles, where, name):
        """In the space's stream a task and a decision made from a message show once (#1424): each is its one card, never also a chip
        in the message. The card keeps the whole title on a wide column (or its start, cut with an ellipsis), and its state is whole
        and inside the card."""
        expect(page.locator(".project-convo__feed .message-bubble .ws-chip")).to_have_count(0)
        for kind, selector, state in (("work", ".convo-notice", "Doing"), ("decision", '.convo-object[data-object-kind="decision.proposed"]', "Accepted")):
            event = page.locator(f".project-convo__feed {selector}").filter(has_text=titles[kind])
            expect(event).to_have_count(1)
            card = event.locator(".convo-notice__card")
            expect(card).to_have_count(1)
            card.scroll_into_view_if_needed()
            measured = card.evaluate("""card => {
              const box = (el) => { const r = el.getBoundingClientRect(); return {left: r.left, right: r.right}; };
              const title = card.querySelector('.convo-notice__title'), state = card.querySelector('.convo-object__state'), meta = card.querySelector('.convo-notice__meta');
              return {title: title.textContent, state: state.innerText, stateFits: state.scrollWidth <= state.clientWidth + 1, titleShown: title.clientWidth,
                card: box(card), titleBox: box(title), stateBox: box(state), metaBox: box(meta)};
            }""")
            shot(page, f"event-card-{name}-{kind}-{UI_BROWSER}")
            label = f"{where} {kind}: {measured}"
            self.assertEqual(measured["title"], titles[kind], label)
            self.assertGreater(measured["titleShown"], 100, f"{label}: the title has room")
            self.assertTrue(measured["stateFits"], f"{label}: the state is cut")
            self.assertIn(state, measured["state"], label)
            for part in ("titleBox", "stateBox", "metaBox"):
                self.assertGreaterEqual(measured[part]["left"], measured["card"]["left"] - 0.5, f"{label}: {part} inside the card")
                self.assertLessEqual(measured[part]["right"], measured["card"]["right"] + 0.5, f"{label}: {part} inside the card")

    def test_03b_task_and_decision_cards_keep_their_title_and_their_whole_state(self):
        # #665: a card's title shows more than its first characters and its state stays whole (#501), in the thread panel
        # (1440 px) and sheet (390 px) as in the conversation column.
        for width, height, phone in ((1440, 900, False), (390, 844, True)):
            for surface, path in (
                ("thread", f"/projects/{self.cards_project}/conversations/{self.cards['id']}"),
                ("stream", f"/projects/{self.cards_project}"),
            ):
                with self.subTest(width=width, surface=surface):
                    page = self.page(phone=phone)
                    page.set_viewport_size({"width": width, "height": height})
                    page.goto(path)
                    if surface == "thread":
                        # A task made from a thread's message is the conversation's task card under that message, and a decision made from
                        # a reply is its card among the replies; the messages carry no chip of them (#1424, design L1059).
                        expect(page.locator("#thread .message-bubble .ws-chip")).to_have_count(0)
                        self.assert_thread_task_card(page, self.card_titles["work"], "Doing", f"{width}px {surface}")
                        decision = page.locator('#thread .convo-object[data-object-kind="decision.proposed"]').filter(has_text=self.card_titles["decision"])
                        expect(decision.locator(".convo-notice__card")).to_have_count(1)
                        expect(decision.locator(".convo-object__state")).to_have_text("Accepted")
                    else:
                        self.assert_event_cards(page, self.stream_titles, f"{width}px {surface}", f"{surface}-{width}")
                    assert_no_sideways_scroll(self, page, ".thread__feed" if surface == "thread" else ".project-convo__feed", f"{width}px {surface}")
                    page.context.close()

    def test_03c_the_card_is_one_row_wherever_the_conversation_is_not_at_its_full_width(self):
        # Spokoj A08 draws the one-row card in the conversation beside an open panel, A09 on a phone; the attachments board draws
        # the two-row card for the conversation at its full width. Measured feed widths (the container the card asks): 1440 closed
        # 1184, 1440 with the panel 754, 1920 with the panel 1174 (the column is the 760 px cap in both), tablet 820 748, 1024 768.
        # The panel decides the first three, so no width can; the width is the rest, with the threshold at 760, the column's cap.
        # Since #1424 the stream draws a task and a decision made from a message as their one card, never a chip in the message, so these
        # widths now check that card; a thread draws its tasks as the same card under their message (test_03b).
        stream = f"/projects/{self.cards_project}"
        beside = f"/projects/{self.cards_project}/conversations/{self.cards['id']}"
        for name, width, height, path, narrow in (
            ("closed-1440", 1440, 900, stream, False),
            ("panel-1440", 1440, 900, beside, True),
            ("panel-1920", 1920, 1080, beside, True),
            ("closed-1920", 1920, 1080, stream, False),
            ("closed-1024-above", 1024, 768, stream, False),
            ("closed-820-below", 820, 1180, stream, True),
        ):
            with self.subTest(case=name):
                page = self.page()
                page.set_viewport_size({"width": width, "height": height})
                page.goto(path)
                self.assert_event_cards(page, self.stream_titles, name, name)
                page.context.close()
        # The threshold itself, on the one container: 759 px is below it, 760 is not.
        for feed_width, narrow in ((759, True), (760, False)):
            with self.subTest(feed=feed_width):
                page = self.page()
                page.set_viewport_size({"width": 1440, "height": 900})
                page.goto(stream)
                # The container is the feed's content box: a classic scroll bar, if there is one, is not part of it.
                bar = page.locator(".project-convo__feed").evaluate("el => el.offsetWidth - el.clientWidth")
                page.add_style_tag(content=f".project-convo__feed {{ max-width: {feed_width + bar}px; }}")
                self.assertEqual(page.locator(".project-convo__feed").evaluate("el => el.clientWidth"), feed_width)
                self.assert_event_cards(page, self.stream_titles, f"feed {feed_width}px", f"feed-{feed_width}")
                page.context.close()

    def test_04_shared_bubble_and_grouping_matrix(self):
        for width, height in ((390, 844), (820, 1180), (1440, 900), (2560, 1440)):
            for dark in (False, True):
                with self.subTest(width=width, dark=dark):
                    page = self.page(phone=width == 390, dark=dark)
                    page.set_viewport_size({"width": width, "height": height})
                    for surface, path, selector in (
                        ("project", f"/projects/{self.project}", f"#message-{self.short['messages'][0]['id']}"),
                        ("thread", f"/projects/{self.project}/conversations/{self.short['id']}", f"#thread #message-{self.short_reply['id']}"),
                        ("dm", f"/dm/{self.dm['id']}", f"#message-{self.dm_messages[-1]['id']} .dm-msg__main"),
                    ):
                        page.goto(path)
                        row = page.locator(selector)
                        bubble = row.locator(":scope > .message-bubble")
                        expect(bubble).to_be_visible()
                        style = bubble.evaluate("""el => {
                          const s=getComputedStyle(el), probe=document.createElement('i');
                          probe.style.background='var(--own)'; probe.style.color='var(--t1)'; document.body.append(probe);
                          const p=getComputedStyle(probe), result={background:s.backgroundColor,color:s.color,own:p.backgroundColor,ink:p.color,image:s.backgroundImage};
                          probe.remove(); return result;
                        }""")
                        self.assertEqual(style["background"], style["own"], style)
                        self.assertEqual(style["color"], style["ink"], style)
                        self.assertEqual(style["image"], "none", style)
                        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), width)
                        if width == 390:
                            # One's own message has no name line, so its ⋯ is in the bubble's top corner: no line of its text runs under it.
                            covered = bubble.evaluate("""el => { const more = el.closest('.msg-touch')?.querySelector(':scope > .msg-touch__sr, .msg-touch__sr');
                              if (!more) return 'no ⋯'; const m = more.getBoundingClientRect(), range = document.createRange(); range.selectNodeContents(el);
                              return [...range.getClientRects()].some((r) => r.width > 0 && !(m.left >= r.right || m.right <= r.left || m.top >= r.bottom || m.bottom <= r.top)); }""")
                            self.assertFalse(covered, f"the ⋯ of one's own {surface} message is over its text")
                        shot(page, f"spokoj-{surface}-{width}-{'dark' if dark else 'light'}-{UI_BROWSER}")
                    first = page.locator(f"#message-{self.dm_messages[-2]['id']}")
                    last = page.locator(f"#message-{self.dm_messages[-1]['id']}")
                    expect(first.locator(".message-time")).to_have_count(0)
                    expect(last.locator(".message-time")).to_have_count(1)
                    expect(page.locator(".dm-msg.is-mine .dm-msg__meta, .dm-msg.is-mine .ui-avatar")).to_have_count(0)
                    a, b = first.locator(".message-bubble").bounding_box(), last.locator(".message-bubble").bounding_box()
                    self.assertAlmostEqual(b["y"] - a["y"] - a["height"], 4, delta=1)
                    self.assertNotRegex(last.locator("time").inner_text(), r"^0\d:")
                    expect(page.get_by_text("Unsent text stays in this tab", exact=False)).to_be_hidden()
                    page.context.close()

    def test_05_project_and_thread_author_runs_have_four_pixel_bubble_gaps(self):
        for phone in (False, True):
            page = self.page(phone=phone)
            page.goto(f"/projects/{self.group_project}")
            for first, last in (self.groups[:2], self.groups[2:]):
                self.assert_run(page, page.locator(f"#message-{first['id']}"), page.locator(f"#message-{last['id']}"))
            page.goto(f"/projects/{self.group_project}/conversations/{self.group_thread['id']}")
            self.assert_run(page, page.locator(f"#message-{self.group_replies[0]['id']}"), page.locator(f"#message-{self.group_replies[1]['id']}"))
            page.context.close()

    def assert_run(self, page, first, last):
        first.scroll_into_view_if_needed()
        expect(first.locator(".message-time")).to_have_count(0)
        expect(last.locator(".message-time")).to_have_count(1)
        expect(last.locator(":scope > .author-face, :scope > .project-convo__message-meta")).to_have_count(0)
        a, b = first.locator(".message-bubble").bounding_box(), last.locator(".message-bubble").bounding_box()
        self.assertAlmostEqual(b["y"] - a["y"] - a["height"], 4, delta=1)
        if not page.evaluate("matchMedia('(hover: none)').matches"):
            last.hover()
            toolbar = last.locator(".msg-acts").bounding_box()
            if last.evaluate(f"el => !!el.closest('.thread__feed') && el.closest('.thread__feed').clientWidth < {NARROW_THREAD}"):
                # A docked thread puts them in the bubble's top corner, over no line of text (#763 A4).
                self.assertTrue(b["y"] - 30 <= toolbar["y"] and toolbar["y"] + toolbar["height"] <= b["y"] + 14, "hover controls sit in the bubble's top corner")
            else:
                self.assertTrue(toolbar["x"] + toolbar["width"] <= b["x"] or b["x"] + b["width"] <= toolbar["x"], "hover controls stay beside the bubble")

    def assert_thread_task_card(self, page, title, state, where):
        """A task in a thread is the conversation's task card under its message: the whole title on a computer (at most two lines on a
        phone), the state word whole and inside the card, at its right edge."""
        card = page.locator("#thread .msg-tasks__card").filter(has_text=title)
        expect(card).to_have_count(1)
        card.scroll_into_view_if_needed()
        measured = card.evaluate("""card => {
          const box = (el) => { const r = el.getBoundingClientRect(); return {left: r.left, right: r.right, top: r.top, bottom: r.bottom}; };
          const title = card.querySelector('.convo-notice__title'), state = card.querySelector('.convo-object__state');
          return {title: title.textContent, state: state.innerText, stateFits: state.scrollWidth <= state.clientWidth + 1, inBubble: !!card.closest('.message-bubble'),
            lines: Math.round(title.getBoundingClientRect().height / parseFloat(getComputedStyle(title).lineHeight)), cut: title.scrollHeight > title.clientHeight + 1,
            phone: matchMedia('(max-width: 680px)').matches, card: box(card), titleBox: box(title), stateBox: box(state)};
        }""")
        label = f"{where}: {measured}"
        self.assertEqual(measured["title"], title, label)
        self.assertFalse(measured["inBubble"], f"{label}: the card is under the message, not in its bubble")
        if measured["phone"]:
            self.assertLessEqual(measured["lines"], 2, f"{label}: at most two lines on a phone")
        else:
            self.assertFalse(measured["cut"], f"{label}: the whole title on a computer")
        self.assertTrue(measured["stateFits"], f"{label}: the state is cut")
        self.assertIn(state, measured["state"], label)
        for part in ("titleBox", "stateBox"):
            self.assertGreaterEqual(measured[part]["left"], measured["card"]["left"] - 0.5, f"{label}: {part} inside the card")
            self.assertLessEqual(measured[part]["right"], measured["card"]["right"] + 0.5, f"{label}: {part} inside the card")
        self.assertFalse(intersects(measured["titleBox"], measured["stateBox"]), f"{label}: the state never covers the title")

    def assert_reference_width(self, page, row):
        """A one-word message keeps a readable width for what was made from it: in a thread the task is its card under the message
        (#1424, design L1059), as wide as a readable card, not the one word's width."""
        card = row.locator(".msg-tasks__card").first
        expect(card).to_be_visible()
        row.scroll_into_view_if_needed()
        measured = card.evaluate("""card => {
          const c = card.getBoundingClientRect(), row = card.closest('[data-message-id]'), title = card.querySelector('.convo-notice__title');
          const rs = getComputedStyle(row), ps = getComputedStyle(row.parentElement);
          return {card: c.width, row: row.getBoundingClientRect().width, column: row.clientWidth - parseFloat(rs.paddingLeft) - parseFloat(rs.paddingRight),
            available: row.parentElement.clientWidth - parseFloat(ps.paddingLeft) - parseFloat(ps.paddingRight), inBubble: !!card.closest('.message-bubble'),
            lane: row.matches('.msg-touch') ? parseFloat(rs.getPropertyValue('--dots-room')) || 0 : 0,
            stateFits: (() => { const k = card.querySelector('.convo-object__state'); return k.scrollWidth <= k.clientWidth + 1; })(),
            titleShown: title.clientWidth, titleRoom: (() => { const t = title.parentElement, ts = getComputedStyle(t);
              return 0.4 * (t.clientWidth - parseFloat(ts.paddingLeft) - parseFloat(ts.paddingRight)); })()};
        }""")
        self.assertFalse(measured["inBubble"], measured)
        # The message keeps a readable width (as one with a chip in its bubble did), less the ⋯ lane a touch message keeps beside it as one with
        # any other card does (audit 3274a05 P2-1), and the card fills its column.
        self.assertGreaterEqual(measured["row"], min(300, measured["available"] - measured["lane"]) - 1, measured)
        self.assertGreaterEqual(measured["card"], measured["column"] - 1, measured)
        self.assertTrue(measured["stateFits"], measured)
        # The title keeps the room the card guarantees it (min(7em, 40%) of its row, conversation-final.css), on up to two lines: over 100 px
        # wherever the card is 286 px or wider; on a 320 px phone the ⋯ lane leaves a 254 px card, and the title its 40 % of the row.
        self.assertGreaterEqual(measured["titleShown"], min(100, measured["titleRoom"]) - 1, measured)

    # ------------------------------------------------------------------ #591: message toolbars, on a computer

    SIZES = ((1440, 900), (1920, 1080), (2560, 1440))

    def surfaces(self):
        """The four places a message has its toolbar: path, the scrolling pane and the messages in it."""
        return {
            "project conversation": (f"/projects/{self.project}", ".project-convo__feed", ".project-convo__message[id^='message-']"),
            "project thread": (f"/projects/{self.project}/conversations/{self.wide['id']}", ".thread__feed", ".thread__list .project-convo__message"),
            "private conversation": (f"/dm/{self.dm['id']}", ".dm__feed", ".dm__list .dm-msg[data-message-id]"),
            "private thread": (f"/dm/{self.dm['id']}?thread={self.dm_root}", ".thread__feed", ".thread__list .dm-msg[data-message-id]"),
        }

    def open_surface(self, who, name, width, height):
        path, pane, message = self.surfaces()[name]
        page = self.page(who)
        page.set_viewport_size({"width": width, "height": height})
        page.goto(path)
        messages = page.locator(message)
        expect(messages.first).to_be_visible()
        expect(page.locator(".thread__feed.is-opening")).to_have_count(0)
        page.wait_for_timeout(300)
        settle(page, pane)
        return page, pane, messages

    def test_06_nothing_in_a_pane_sticks_out_of_it_visible_or_hidden(self):
        # Every bubble, card and toolbar (shown or not) lies inside its pane's own width, so there is nothing to scroll
        # sideways: the layout leaves the room, it does not hide the overflow.
        for width, height in self.SIZES:
            for who in ("ada", "jonas"):
                for name in self.surfaces():
                    with self.subTest(width=width, who=who, surface=name):
                        page, pane, messages = self.open_surface(who, name, width, height)
                        assert_no_sideways_scroll(self, page, pane, name)
                        edge = rect(page.locator(pane))
                        # The pane's scroll box, less the scroll bar: what a person can see of a row.
                        client = page.locator(pane).first.evaluate("el => el.getBoundingClientRect().left + el.clientWidth")
                        self.assertGreaterEqual(messages.count(), 4, f"{name}: messages from both people")
                        for index in range(messages.count()):
                            message = messages.nth(index)
                            for part in ("toolbars", "bubbles"):
                                boxes = (message.locator(".msg-acts") if part == "toolbars" else message.locator(".message-bubble, .ws-chip, .wiki-card, .message-files, .link-preview")).evaluate_all(
                                    "els => els.map(el => { const r = el.getBoundingClientRect(); return {left: r.left, right: r.right, width: r.width}; })")
                                for box in boxes:
                                    self.assertGreaterEqual(box["left"], edge["left"] - 0.5, f"{name} {index}: {part} start inside the pane")
                                    self.assertLessEqual(box["right"], client + 0.5, f"{name} {index}: {part} end inside the pane")
                        page.context.close()

    def test_07_a_narrow_thread_has_the_full_pill_in_the_bubbles_top_corner(self):
        # A small laptop docks a 380px thread. There is no room beside a bubble, so the same three actions sit in the
        # bubble's top corner, over no text: not over its own lines, not over the lines of the message above or its name.
        for name in ("project thread", "private thread"):
            for who in ("ada", "jonas"):
                with self.subTest(surface=name, who=who):
                    page, pane, messages = self.open_surface(who, name, 1100, 800)
                    assert_no_sideways_scroll(self, page, pane, name)
                    width = page.locator(pane).first.evaluate("el => el.clientWidth")
                    self.assertLess(width, NARROW_THREAD, f"{name}: a narrow pane")
                    edge = page.locator(pane).first.evaluate("el => ({left: el.getBoundingClientRect().left, right: el.getBoundingClientRect().left + el.clientWidth})")
                    self.assertGreaterEqual(messages.count(), 4)
                    for index in range(messages.count()):
                        message = messages.nth(index)

                        def read(message=message):
                            bars = showing(page, pane)
                            return {"bars": bars, "bubble": rect(message.locator(".message-bubble")),
                                    "labels": [b.get_attribute("aria-label") for b in message.locator(".msg-acts__b:visible").all()],
                                    "covered": covered_text(page, pane, bars[0]) if len(bars) == 1 else []}
                        # A late font or preview re-flows the thread and the browser then moves its scroll: the toolbar and its bubble are read from one layout.
                        seen = pointer_read(page, pane, message, read)
                        bars, bubble = seen["bars"], seen["bubble"]
                        self.assertEqual(len(bars), 1, f"{name} {index}: one toolbar")
                        bar = bars[0]
                        self.assertEqual(seen["labels"], ["Reply in thread", "Create task", "More actions"], f"{name} {index}: reply and task stay on the pill")
                        self.assertEqual(seen["covered"], [], f"{name} {index}: the pill covers no text")
                        self.assertTrue(edge["left"] - 0.5 <= bar["left"] and bar["right"] <= edge["right"] + 0.5, f"{name} {index}: inside the pane")
                        # In the corner: straddling the bubble's top edge, or in the author row above it.
                        self.assertTrue(bubble["top"] - 30 <= bar["top"] and bar["bottom"] <= bubble["top"] + 14, f"{name} {index}: in the top corner of the bubble ({bar} {bubble})")
                    # Bubbles keep their width: nothing is reserved beside them.
                    widest = max(messages.locator(".message-bubble").evaluate_all("els => els.map(el => el.getBoundingClientRect().width)"))
                    self.assertGreaterEqual(widest, width - 44 - 40 - 2, f"{name}: bubbles are not squeezed")
                    page.context.close()

    def test_07b_a_direct_thread_draws_the_time_under_a_message_in_its_first_frame(self):
        # A direct message opened by its link is drawn before the idle fetch of the space conversation's code and styles (a second later), so a row
        # whose style lives only there was drawn in the page's 14px without its 18px and 5px, and the whole thread moved when that arrived: the
        # toolbar and its bubble were then measured from two layouts (#1726). The row's style is read in the frame the row is first in the page.
        for who in ("ada", "jonas"):
            for name in ("private thread", "private conversation"):
                with self.subTest(who=who, surface=name):
                    page = self.page(who)
                    page.set_viewport_size({"width": 1100, "height": 800})
                    page.add_init_script("""
                      window.__firstTime = null;
                      new MutationObserver(() => {
                        if (window.__firstTime) return;
                        const row = document.querySelector('.message-time');
                        if (!row) return;
                        const style = getComputedStyle(row);
                        window.__firstTime = { fontSize: style.fontSize, minHeight: style.minHeight, marginTop: style.marginTop, height: row.getBoundingClientRect().height };
                      }).observe(document, { childList: true, subtree: true });""")
                    page.goto(self.surfaces()[name][0])
                    page.wait_for_function("window.__firstTime !== null")
                    self.assertEqual(page.evaluate("window.__firstTime"), {"fontSize": "12px", "minHeight": "18px", "marginTop": "5px", "height": 18},
                                     f"{name}: the time row has its own style in the frame it appears")

    def test_07c_a_direct_thread_holds_still_after_its_first_frame(self):
        # What a person saw of #1726 was the thread moving 6 to 12 px a second after it opened, not a test's two reads of it. From the frame the
        # first message is in the page, the pane's whole height holds for two and a half seconds (the space conversation's code and styles come
        # in the first one and a half), whatever arrives late: a stylesheet, a font, a read.
        for who in ("ada", "jonas"):
            for name in ("private thread", "private conversation"):
                with self.subTest(who=who, surface=name):
                    path, pane, _ = self.surfaces()[name]
                    page = self.page(who)
                    page.set_viewport_size({"width": 1100, "height": 800})
                    page.add_init_script("""(() => {
                      const scope = %s; const heights = []; let began = 0;
                      window.__heights = null;
                      const tick = (now) => {
                        const feed = document.querySelector(scope);
                        if (feed && feed.querySelector('.message-bubble')) { began ||= now; heights.push(feed.scrollHeight); }
                        if (began && now - began > 2500) { window.__heights = heights; return; }
                        requestAnimationFrame(tick);
                      };
                      requestAnimationFrame(tick);
                    })();""" % json.dumps(pane))
                    page.goto(path)
                    page.wait_for_function("window.__heights !== null", timeout=20000)
                    heights = page.evaluate("window.__heights")
                    steps = [(index, height) for index, height in enumerate(heights) if index == 0 or height != heights[index - 1]]
                    self.assertGreater(len(heights), 30, f"{name}: the pane was watched for two and a half seconds")
                    self.assertLessEqual(max(heights) - min(heights), 1, f"{name}: the pane's height moved after its first frame (frame, height): {steps}")
                    page.context.close()

    def test_08_one_toolbar_at_a_time_and_a_click_leaves_none_behind(self):
        for name in self.surfaces():
            with self.subTest(surface=name):
                page, pane, messages = self.open_surface("ada", name, 1440, 900)
                count = messages.count()
                first, second = messages.nth(count - 3), messages.nth(count - 2)
                ids = [first.get_attribute("data-message-id") or first.get_attribute("id"), second.get_attribute("data-message-id") or second.get_attribute("id")]
                first.scroll_into_view_if_needed()
                # A click on a message focuses it, but only a keyboard makes that a reason to show its toolbar.
                first.locator(".message-bubble").first.click(position={"x": 20, "y": 6})
                page.mouse.move(2, 2)
                # The pointer's toolbar stays a moment after it leaves (founder check 2026-11-17, work/messageActions.tsx LINGER_MS); then none is left.
                page.wait_for_timeout(700)
                self.assertEqual(showing(page), [], f"{name}: a mouse click leaves no toolbar behind")
                # Hand-over: the pointer moves to the next message and no frame shows two toolbars.
                first.hover()
                expect(first.locator(".msg-acts")).to_have_css("opacity", "1")
                start_counting(page)
                second.locator(".message-bubble").first.hover()
                page.wait_for_timeout(500)
                counted = stop_counting(page)
                self.assertLessEqual(counted["max"], 1, f"{name}: two toolbars showed at once ({counted})")
                self.assertEqual([bar["id"] for bar in showing(page)], [ids[1]], f"{name}: only the hovered message has one")
                # Keyboard: Tab from the clicked message reaches its own toolbar, which then shows alone.
                first.locator(".message-bubble").first.click(position={"x": 20, "y": 6})
                page.mouse.move(2, 2)
                page.keyboard.press("Tab")
                self.assertEqual([bar["id"] for bar in showing(page)], [ids[0]], f"{name}: focus shows the focused message's toolbar")
                # An open menu keeps its own toolbar and no other shows meanwhile, even under the pointer.
                for _ in range(12):
                    if page.evaluate("document.activeElement?.getAttribute('aria-label')") == "More actions":
                        break
                    page.keyboard.press("Tab")
                self.assertEqual(page.evaluate("document.activeElement?.getAttribute('aria-label')"), "More actions", f"{name}: Tab reaches the menu button")
                page.keyboard.press("Enter")
                expect(page.get_by_role("menu", name="Message actions")).to_be_visible()
                box = second.locator(".message-bubble").first.bounding_box()
                page.mouse.move(box["x"] + 20, box["y"] + 10)
                page.wait_for_timeout(300)
                self.assertEqual([bar["id"] for bar in showing(page)], [ids[0]], f"{name}: the open menu keeps its toolbar alone")
                page.mouse.move(2, 2)
                page.keyboard.press("Escape")
                expect(page.get_by_role("menu", name="Message actions")).to_have_count(0)
                # Back from the menu the keyboard still owns its message; the pointer then takes over for the one under it.
                self.assertEqual([bar["id"] for bar in showing(page)], [ids[0]], f"{name}: Escape returns focus to the toolbar")
                second.locator(".message-bubble").first.hover()
                page.wait_for_timeout(300)
                self.assertEqual([bar["id"] for bar in showing(page)], [ids[1]], f"{name}: the pointer wins over a focused message")
                page.context.close()

    def test_09_a_toolbar_never_covers_a_bubble_a_name_a_time_or_another_toolbar(self):
        # Beside the bubble at 1440 and 2560 (nothing of the bubble, its name or time is touched); in a narrow thread
        # (1100 px wide window, 380px panel) in the bubble's corner, where no line of text is.
        for width, height in self.SIZES[::2] + ((1100, 800),):
            for name in self.surfaces():
                with self.subTest(width=width, surface=name):
                    page, pane, messages = self.open_surface("ada", name, width, height)
                    narrow = page.locator(pane).first.evaluate("el => el.clientWidth") < NARROW_THREAD
                    # A docked thread under 520px puts the pill in the corner (#763 A4); the stream and a DM never do.
                    if not name.endswith("thread"):
                        self.assertFalse(narrow, f"{name} at {width}")
                    elif width == 1100:
                        self.assertTrue(narrow, f"{name} at {width}")
                    for index in range(messages.count()):
                        message = messages.nth(index)

                        def read(message=message):
                            bars = showing(page, pane)
                            one = len(bars) == 1
                            return {"bars": bars, "bubble": rect(message.locator(".message-bubble")),
                                    "text": covered_text(page, pane, bars[0]) if one else [],
                                    "parts": covered_parts(page, pane, bars[0]) if one and not narrow else []}
                        # The pane holds still before the pointer goes over the bubble and until it was read, so the toolbar and its bubble are read in one place.
                        seen = pointer_read(page, pane, message, read)
                        bars, bubble = seen["bars"], seen["bubble"]
                        self.assertEqual(len(bars), 1, f"{name} {index}: exactly one toolbar")
                        self.assertEqual(seen["text"], [], f"{name} {index}: the toolbar covers no text")
                        if narrow:
                            self.assertTrue(bubble["top"] - 30 <= bars[0]["top"] and bars[0]["bottom"] <= bubble["top"] + 14,
                                            f"{name} {index}: in the bubble's top corner (bubble {bubble}, toolbar {bars[0]})")
                        else:
                            self.assertEqual(seen["parts"], [], f"{name} {index}: the toolbar covers nothing")
                            self.assertTrue(bars[0]["right"] <= bubble["left"] + 0.5 or bars[0]["left"] >= bubble["right"] - 0.5, f"{name} {index}: beside its bubble")
                    page.context.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
