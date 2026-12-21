// W-13: the checkout countdown (CFG-10). The server sets the starting seconds from its
// own expiry, so this only counts down; at 0:00 the page reloads and the server shows
// the hold-expired state. Without JavaScript the page shows the expiry time instead.
/* global document, window */
const timer = document.querySelector('[data-countdown-seconds]');

if (timer) {
  const endsAt = Date.now() + Number(timer.dataset.countdownSeconds) * 1000;

  const tick = () => {
    const left = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
    timer.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    if (left === 0) {
      window.clearInterval(handle);
      window.location.reload();
    }
  };

  const handle = window.setInterval(tick, 1000);
}
