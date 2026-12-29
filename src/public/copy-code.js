// W-45 (US-SA-03): the Copy button for the new recovery code. The button stays hidden
// without JavaScript or the clipboard; the code can still be copied by hand.
/* global document, navigator */
const button = document.querySelector('[data-copy-target]');
const target = button && document.getElementById(button.dataset.copyTarget);

if (button && target && navigator.clipboard) {
  button.hidden = false;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(target.textContent.trim());
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Copy failed: select the code and copy it by hand';
    }
  });
}
