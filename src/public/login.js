// @ts-check
// 4.0: Anmeldung mit großem Ziffernblock. Bedienbar per Touch, Tastatur (Ziffern, Rücktaste, Enter) und
// Fernbedienung (Pfeile bewegen den Fokus im Block, OK drückt). Die PIN steht nur im Feld, nie im Log.
const form = /** @type {HTMLFormElement} */ (document.getElementById('loginForm'));
const output = /** @type {HTMLElement} */ (document.getElementById('message'));
const okButton = /** @type {HTMLButtonElement} */ (document.getElementById('loginButton'));
const pinInput = /** @type {HTMLInputElement} */ (document.getElementById('pin'));
const field = /** @type {HTMLElement} */ (document.getElementById('pinField'));
const dots = /** @type {HTMLElement} */ (document.getElementById('dots'));
const keypad = /** @type {HTMLElement} */ (document.getElementById('keypad'));
const keys = /** @type {HTMLButtonElement[]} */ ([...keypad.querySelectorAll('button')]);
const MAX = 12;
let busy = false;

/**
 * Ein Punkt je Ziffer. Das Feld ist fest für bis zu 12 Ziffern bemessen: keine leeren Platzhalter, die eine
 * Länge vortäuschen oder verraten, und nichts wächst nach. Ab 6 Ziffern (Mindestlänge) werden die Punkte grün.
 */
function renderDots() {
  const n = pinInput.value.length;
  while (dots.childElementCount < n) dots.append(document.createElement('i'));
  while (dots.childElementCount > n) dots.lastElementChild?.remove();
  field.classList.toggle('empty', n === 0);
  field.classList.toggle('ready', n >= 6);
  // aria-disabled statt disabled: die Taste bleibt mit der Fernbedienung erreichbar (von „9“ nach unten);
  // abgeschickt wird trotzdem erst ab 6 Ziffern (siehe submit).
  okButton.setAttribute('aria-disabled', String(busy || n < 6));
}

/** @param {string} key Ziffer oder „del“ */
function press(key) {
  if (busy) return;
  if (key === 'del') pinInput.value = pinInput.value.slice(0, -1);
  else if (/^\d$/.test(key) && pinInput.value.length < MAX) pinInput.value += key;
  output.textContent = '';
  field.classList.remove('shake');
  renderDots();
}

keypad.addEventListener('click', e => {
  const b = /** @type {HTMLElement} */ (e.target).closest('button[data-key]');
  if (b instanceof HTMLButtonElement) press(b.dataset.key ?? '');
});
pinInput.addEventListener('input', () => {
  pinInput.value = pinInput.value.replace(/\D/g, '').slice(0, MAX);
  output.textContent = '';
  renderDots();
});

// Tastatur und Fernbedienung: Ziffern tippen überall, Pfeile bewegen den Fokus im 3×4-Block.
document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const inField = document.activeElement === pinInput;
  if (!inField && /^\d$/.test(e.key)) {
    // Wer tippt, schreibt ab jetzt ins Feld: Enter sendet dann ab, statt die fokussierte Taste zu drücken.
    e.preventDefault();
    press(e.key);
    pinInput.focus({preventScroll: true});
    return;
  }
  if (!inField && e.key === 'Backspace') {
    e.preventDefault();
    press('del');
    return;
  }
  if (e.key === 'Enter' && !(document.activeElement instanceof HTMLButtonElement)) {
    e.preventDefault();
    form.requestSubmit();
    return;
  }
  const arrows = {ArrowLeft: -1, ArrowRight: 1, ArrowUp: -3, ArrowDown: 3};
  const step = arrows[/** @type {keyof typeof arrows} */ (e.key)];
  if (step === undefined) return;
  const i = keys.indexOf(/** @type {HTMLButtonElement} */ (document.activeElement));
  e.preventDefault();
  if (i < 0) {
    keys[4].focus(); // „5“ in der Mitte
    return;
  }
  const next = i + step;
  const sameRow = Math.floor(next / 3) === Math.floor(i / 3);
  if (next >= 0 && next < keys.length && (Math.abs(step) === 3 || sameRow)) keys[next].focus();
});

form.addEventListener('submit', async e => {
  e.preventDefault();
  const pin = pinInput.value;
  if (busy || pin.length < 6) return;
  output.textContent = '';
  busy = true;
  form.classList.add('busy');
  renderDots();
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
      output.textContent =
        r.status === 429
          ? (data?.error ?? 'Zu viele Versuche – kurz warten')
          : (data?.error ?? 'PIN nicht korrekt');
      pinInput.value = '';
      void field.offsetWidth; // Animation neu starten
      field.classList.add('shake');
      return;
    }
    pinInput.value = '';
    // Zurück zur gemerkten Adresse der App (#/full vom TV-Lesezeichen); nur „#/…“, nie eine andere Seite.
    location.assign(`/${/^#\/[\w/-]*$/.test(location.hash) ? location.hash : ''}`);
  } catch {
    output.textContent = 'Keine Verbindung zum Server';
  } finally {
    busy = false;
    form.classList.remove('busy');
    renderDots();
  }
});

renderDots();
// Am PC gleich tippen können; am Handy keinen System-Ziffernblock aufklappen (der eigene ist größer).
// Fernbedienung: der erste Pfeil setzt den Fokus auf die „5“.
if (matchMedia('(hover: hover) and (pointer: fine)').matches) pinInput.focus();
