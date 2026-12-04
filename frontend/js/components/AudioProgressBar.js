/**
 * Component AudioProgressBar:
 * Thanh tua nhac sat mep tren cua trinh phat co dinh.
 * Ho tro click va keo chuot de tua den vi tri bat ky (ket hop HTTP Range Requests cua Backend).
 */

export function createAudioProgressBar(onSeekRatio) {
  const bar = document.createElement("div");
  bar.className = "player-progress-bar";
  bar.setAttribute("role", "slider");
  bar.setAttribute("aria-label", "Tiến trình phát nhạc");
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  bar.setAttribute("aria-valuenow", "0");

  const fill = document.createElement("div");
  fill.className = "player-progress-fill";
  bar.appendChild(fill);

  // Tinh ty le 0..1 dua tren toa do con tro chuot
  const seekFromEvent = (clientX) => {
    const rect = bar.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    fill.style.width = `${(ratio * 100).toFixed(2)}%`;
    onSeekRatio(ratio);
  };

  let dragging = false;

  bar.addEventListener("mousedown", (e) => {
    dragging = true;
    seekFromEvent(e.clientX);
  });

  window.addEventListener("mousemove", (e) => {
    if (dragging) seekFromEvent(e.clientX);
  });

  window.addEventListener("mouseup", () => {
    dragging = false;
  });

  return {
    element: bar,
    /** Cap nhat chieu rong thanh tien trinh tu ben ngoai (khi audio dang phat) */
    setProgress(currentTime, duration) {
      const pct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
      fill.style.width = `${pct.toFixed(2)}%`;
      bar.setAttribute("aria-valuenow", String(Math.round(pct)));
    },
  };
}
