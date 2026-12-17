// @ts-check
// 4.0: Bildschirm wach halten, solange gefahren wird. Mit HTTPS über die Wake-Lock-Schnittstelle; ohne
// (SMART RAD im LAN über http) über ein winziges, stummes Schleifenvideo – das hält den Fire-TV-
// Bildschirmschoner und das Handy-Sperren ab. Startet das Video nicht von selbst (Autoplay-Regeln),
// läuft es ab dem nächsten Tippen oder Tastendruck.

/** @returns {{want(on: boolean): void, refresh(): void, readonly mode: 'lock' | 'video' | 'off'}} */
export function createAwake() {
  let wanted = false;
  /** @type {any} */
  let lock = null;
  /** @type {HTMLVideoElement | null} */
  let video = null;
  /** @type {'lock' | 'video' | 'off'} */
  let mode = 'off';
  let gestureHooked = false;

  function startVideo() {
    if (!video) {
      video = document.createElement('video');
      video.className = 'awake-video';
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.setAttribute('playsinline', '');
      video.setAttribute('aria-hidden', 'true');
      video.src = '/media/awake.mp4';
      document.body.append(video);
    }
    mode = 'video';
    video.play().catch(() => {
      if (gestureHooked) return;
      gestureHooked = true;
      const retry = () => {
        gestureHooked = false;
        if (wanted && video) video.play().catch(() => {});
      };
      document.addEventListener('pointerdown', retry, {once: true});
      document.addEventListener('keydown', retry, {once: true});
    });
  }
  function stopVideo() {
    video?.pause();
  }
  async function apply() {
    const visible = document.visibilityState === 'visible';
    if (!wanted || !visible) {
      if (lock) await lock.release().catch(() => {});
      lock = null;
      stopVideo();
      mode = 'off';
      return;
    }
    if ('wakeLock' in navigator && window.isSecureContext) {
      if (lock) return;
      try {
        lock = await /** @type {any} */ (navigator).wakeLock.request('screen');
        lock.addEventListener('release', () => {
          lock = null;
        });
        stopVideo();
        mode = 'lock';
        return;
      } catch {
        // abgelehnt (z. B. Energiesparen): Video als Rückfall
      }
    }
    startVideo();
  }
  return {
    want(on) {
      if (on === wanted) return;
      wanted = on;
      apply();
    },
    refresh() {
      apply();
    },
    get mode() {
      return mode;
    },
  };
}
