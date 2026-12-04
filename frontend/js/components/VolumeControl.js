/**
 * Component VolumeControl:
 * Nut bat/tat tieng (Mute) va thanh truot dieu chinh am luong 0..1.
 */

import { ICONS } from "../utils.js";

export function createVolumeControl(initialVolume, onVolumeChange) {
  const wrap = document.createElement("div");
  wrap.className = "volume-control";

  let lastNonZero = initialVolume > 0 ? initialVolume : 0.8;
  let currentVol = initialVolume;

  const muteBtn = document.createElement("button");
  muteBtn.type = "button";
  muteBtn.className = "ctrl-btn";
  muteBtn.title = "Tắt / Bật tiếng";

  const slider = document.createElement("input");
  slider.type = "range";
  slider.className = "volume-slider";
  slider.min = "0";
  slider.max = "1";
  slider.step = "0.02";
  slider.value = String(currentVol);
  slider.setAttribute("aria-label", "Âm lượng");

  // Cap nhat icon loa theo muc am luong hien tai
  const syncUI = () => {
    muteBtn.innerHTML = currentVol === 0 ? ICONS.mute : ICONS.volume;
    slider.value = String(currentVol);
  };

  muteBtn.addEventListener("click", () => {
    if (currentVol > 0) {
      lastNonZero = currentVol;
      currentVol = 0;
    } else {
      currentVol = lastNonZero || 0.8;
    }
    syncUI();
    onVolumeChange(currentVol);
  });

  slider.addEventListener("input", () => {
    currentVol = Number(slider.value);
    if (currentVol > 0) lastNonZero = currentVol;
    syncUI();
    onVolumeChange(currentVol);
  });

  syncUI();
  wrap.appendChild(muteBtn);
  wrap.appendChild(slider);

  return {
    element: wrap,
    setVolume(val) {
      currentVol = Math.min(1, Math.max(0, Number(val) || 0));
      syncUI();
    },
  };
}
