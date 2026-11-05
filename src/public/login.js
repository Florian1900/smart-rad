// @ts-check
const form = /** @type {HTMLFormElement} */ (document.getElementById('loginForm'));
const output = /** @type {HTMLElement} */ (document.getElementById('message'));
const button = /** @type {HTMLButtonElement} */ (document.getElementById('loginButton'));
const pinInput = /** @type {HTMLInputElement} */ (document.getElementById('pin'));
form.addEventListener('submit', async e => {
  e.preventDefault();
  const pin = pinInput.value;
  output.textContent = '';
  button.disabled = true;
  button.textContent = 'Prüfe PIN …';
  try {
    const r = await fetch('/api/login', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Smart-Rad-Command': '1'},
      credentials: 'same-origin',
      body: JSON.stringify({pin}),
    });
    if (!r.ok) {
      let data = null;
      try {
        data = await r.json();
      } catch {
        // Antwort ohne JSON-Inhalt: Standardmeldung zeigen.
      }
      output.textContent = data?.error || 'PIN nicht korrekt';
      return;
    }
    pinInput.value = '';
    location.assign('/');
  } catch {
    output.textContent = 'Verbindung fehlgeschlagen. Prüfe den Server.';
  } finally {
    button.disabled = false;
    button.textContent = 'Entsperren';
  }
});
