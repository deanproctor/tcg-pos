# test_queue.py — scan queue and simulated batch tests
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from framework import CDPSession, TestRunner, PASS, FAIL, SKIP
from base import POSFunctionalTestBase


class TestQueue(POSFunctionalTestBase):

    # GROUP: queue — scan queue & simulated batch
    # ===================================================================

    def test_queue__initial_state(self, s, run):
        """Queue starts at 0/20, Identify Cards and Clear buttons are disabled."""
        s.js("""(function(){
            const clr = document.getElementById('clear-queue-btn');
            if (clr && !clr.disabled) clr.click();
        })()""")
        time.sleep(0.1)
        count_txt = s.js("document.getElementById('queue-count')?.textContent || ''")
        send_dis  = s.js("document.getElementById('send-batch-btn')?.disabled")
        clear_dis = s.js("document.getElementById('clear-queue-btn')?.disabled")
        run._assert("queue", "Queue count shows 0/20 initially",
                    str(count_txt).strip().startswith("0"), f"count='{count_txt}'")
        run._assert("queue", "Identify Cards button disabled when queue is empty",
                    send_dis is True, f"disabled={send_dis}")
        run._assert("queue", "Clear Queue button disabled when queue is empty",
                    clear_dis is True, f"disabled={clear_dis}")

    def test_queue__space_key_adds_simulated_frame(self, s, run):
        """
        Pressing Space (when no modal is open and no input focused) must
        add one frame to the queue and update the counter.
        """
        # Ensure queue is empty; uncollapse the scanner so the Space guard passes.
        s.js("window.__posTest.state.queue = []; window.__posTest.state.scannerCollapsed = false; window.__posTest.scanProductLineId = 1; document.activeElement?.blur();")
        time.sleep(0.1)
        s.js("""document.body.dispatchEvent(
            new KeyboardEvent('keydown', {code:'Space', bubbles:true}))""")
        time.sleep(0.3)
        count_txt = s.js("document.getElementById('queue-count')?.textContent || ''")
        queue_len = s.js("window.__posTest.state.queue.length")
        run._assert("queue", "Space key adds 1 simulated frame",
                    isinstance(queue_len, int) and queue_len == 1,
                    f"queue length={queue_len}")
        run._assert("queue", "Queue counter reflects 1 frame",
                    "1" in str(count_txt), f"counter='{count_txt}'")
        s.js("document.getElementById('clear-queue-btn')?.click()")
        time.sleep(0.1)

    def test_queue__identify_cards_enabled_after_capture(self, s, run):
        """Identify Cards and Clear buttons must be enabled once the queue is non-empty."""
        s.js("window.__posTest.state.queue = []; window.__posTest.state.scannerCollapsed = false; window.__posTest.scanProductLineId = 1; document.activeElement?.blur();")
        time.sleep(0.1)
        s.js("""document.body.dispatchEvent(
            new KeyboardEvent('keydown', {code:'Space', bubbles:true}))""")
        time.sleep(0.3)
        send_dis  = s.js("document.getElementById('send-batch-btn')?.disabled")
        clear_dis = s.js("document.getElementById('clear-queue-btn')?.disabled")
        run._assert("queue", "Identify Cards button enabled when queue has frames",
                    send_dis is False, f"disabled={send_dis}")
        run._assert("queue", "Clear Queue button enabled when queue has frames",
                    clear_dis is False, f"disabled={clear_dis}")
        s.js("document.getElementById('clear-queue-btn')?.click()")
        time.sleep(0.1)

    def test_queue__space_blocked_when_input_focused(self, s, run):
        """Space key inside a text input must NOT add a frame to the queue."""
        # Set scannerCollapsed = false so we're testing the "input focused" guard,
        # not the "scanner collapsed" guard.
        s.js("window.__posTest.state.queue = []; window.__posTest.state.scannerCollapsed = false; window.__posTest.scanProductLineId = 1;")
        time.sleep(0.1)
        s.js("""
            (function(){
              const inp = document.getElementById('manual-name');
              inp.focus();
              inp.dispatchEvent(new KeyboardEvent('keydown', {code:'Space', bubbles:true}));
              inp.blur();
            })()
        """)
        time.sleep(0.2)
        queue_len = s.js("window.__posTest.state.queue.length")
        run._assert("queue", "Space inside input does NOT capture a frame",
                    queue_len == 0, f"queue={queue_len}")

    def test_queue__space_blocked_when_modal_open(self, s, run):
        """Space key while a modal is open must NOT add a frame."""
        # Set scannerCollapsed = false so we're testing the "modal open" guard.
        s.js("window.__posTest.state.queue = []; window.__posTest.state.scannerCollapsed = false; window.__posTest.scanProductLineId = 1;")
        time.sleep(0.1)
        # Open checkout modal manually (bypass the pipeline — just add class)
        s.js("""
            document.getElementById('checkout-modal').classList.add('open');
            document.body.dispatchEvent(
                new KeyboardEvent('keydown', {code:'Space', bubbles:true}));
            document.getElementById('checkout-modal').classList.remove('open');
        """)
        time.sleep(0.2)
        queue_len = s.js("window.__posTest.state.queue.length")
        run._assert("queue", "Space with modal open does NOT capture a frame",
                    queue_len == 0, f"queue={queue_len}")

    def test_queue__clear_button_empties_queue(self, s, run):
        """Clicking Clear Queue must reset the queue to 0."""
        # Add a few frames; uncollapse scanner so Space is not blocked.
        s.js("window.__posTest.state.queue = []; window.__posTest.state.scannerCollapsed = false; window.__posTest.scanProductLineId = 1; document.activeElement?.blur();")
        for _ in range(3):
            s.js("""document.body.dispatchEvent(
                new KeyboardEvent('keydown', {code:'Space', bubbles:true}))""")
            time.sleep(0.15)
        s.js("document.getElementById('clear-queue-btn')?.click()")
        time.sleep(0.3)
        queue_len = s.js("window.__posTest.state.queue.length")
        count_txt = s.js("document.getElementById('queue-count')?.textContent || ''")
        run._assert("queue", "Clear Queue empties the queue",
                    queue_len == 0, f"queue={queue_len}")
        run._assert("queue", "Queue counter resets to 0",
                    "0" in str(count_txt), f"counter='{count_txt}'")

    def test_queue__max_frames_capped_at_20(self, s, run):
        """
        Attempting to capture more than 20 frames must stop at 20 and show
        a 'queue full' message.
        """
        s.js("window.__posTest.state.queue = []; window.__posTest.state.scannerCollapsed = false; window.__posTest.scanProductLineId = 1; document.activeElement?.blur();")
        time.sleep(0.1)
        # Push 21 Space presses
        for _ in range(21):
            s.js("""document.body.dispatchEvent(
                new KeyboardEvent('keydown', {code:'Space', bubbles:true}))""")
            time.sleep(0.05)
        queue_len = s.js("window.__posTest.state.queue.length")
        status    = s.js("document.getElementById('scanner-status')?.textContent || ''")
        run._assert("queue", "Queue capped at 20 frames max",
                    queue_len == 20, f"queue={queue_len}")
        run._assert("queue", "Status shows 'queue full' message after cap reached",
                    "full" in str(status).lower() or "20" in str(status),
                    f"status='{status}'")
        # Clean up
        s.js("document.getElementById('clear-queue-btn')?.click()")
        time.sleep(0.2)

    def test_queue__simulated_send_adds_items_to_cart(self, s, run):
        """
        Sending a simulated batch (no real camera frames) must add items to
        the cart, clear the queue, and restore the Identify Cards button label.
        """
        self._clear_cart(s)
        s.js("window.__posTest.state.queue = []; window.__posTest.state.scannerCollapsed = false; window.__posTest.scanProductLineId = 1; document.activeElement?.blur();")
        time.sleep(0.1)
        # Queue 2 simulated frames
        for _ in range(2):
            s.js("""document.body.dispatchEvent(
                new KeyboardEvent('keydown', {code:'Space', bubbles:true}))""")
            time.sleep(0.1)
        s.js("document.getElementById('send-batch-btn')?.click()")
        # Simulated path takes ~1.2 s
        time.sleep(3)
        cart_len  = s.js("window.__posTest.state.cart.length")
        queue_len = s.js("window.__posTest.state.queue.length")
        btn_label = s.js("document.getElementById('send-batch-btn')?.textContent || ''")
        run._assert("queue", "Simulated batch adds items to cart",
                    isinstance(cart_len, int) and cart_len >= 2,
                    f"cart={cart_len}")
        run._assert("queue", "Queue cleared after batch sent",
                    queue_len == 0, f"queue={queue_len}")
        run._assert("queue", "Identify Cards button label restored after batch",
                    "Identify" in str(btn_label),
                    f"btn='{btn_label}'")
        self._clear_cart(s)
