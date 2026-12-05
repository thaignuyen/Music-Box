/**
 * Startup Splash Overlay:
 * Khi nguoi dung mo trang web se hien logo "Music Box" o giua man hinh
 * kem hieu ung lam mo nen xung quanh va animation <NeonLogo />, tu dong tat sau 1s.
 */

import { NeonLogo } from "./NeonLogo.js";

const SPLASH_DURATION_MS = 1000;
const SPLASH_MAX_WAIT_MS = 1450;
const SPLASH_FADEOUT_MS = 360;

export function showStartupSplash(overlayEl) {
  if (!overlayEl) return null;

  const stage = overlayEl.querySelector("#startupSplashStage");
  const fallback = overlayEl.querySelector("#startupSplashFallback");
  if (!stage) return null;

  overlayEl.classList.remove("hidden", "is-leaving");
  document.body.classList.add("splash-active");

  let dismissed = false;
  let dismissTimer = null;
  let fallbackTimer = null;
  let logo = null;

  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    clearTimeout(dismissTimer);
    clearTimeout(fallbackTimer);
    overlayEl.classList.add("is-leaving");
    document.body.classList.remove("splash-active");
    setTimeout(() => {
      logo?.destroy();
      overlayEl.classList.add("hidden");
      overlayEl.remove();
    }, SPLASH_FADEOUT_MS);
  };

  const scheduleDismiss = () => {
    if (dismissTimer || dismissed) return;
    dismissTimer = setTimeout(dismiss, SPLASH_DURATION_MS);
  };

  logo = new NeonLogo(stage, {
    text: "Music Box",
    fontFamily: "'Inter', system-ui, sans-serif",
    fontWeight: 700,
    scale: 0.78,
    colors: [
      "#ffc9f4",
      "#ea6fe0",
      "#d351b6",
      "#a6f3fa",
      "#6fd6f7",
      "#5aaef0",
      "#2b4bb8",
      "#121646",
    ],
    baseColor: "#a855f7",
    heat: 0.5,
    radius: 1.5,
    softness: 0.25,
    swell: 0.1,
    idle: "drift",
    speed: 2,
    igniteOnClick: true,
    interactive: true,
    intro: true,
    growSeconds: 0.36,
    onReady: () => {
      logo?.ignite();
      scheduleDismiss();
    },
  });

  if (logo.supported && fallback) {
    fallback.classList.add("hidden");
  } else {
    scheduleDismiss();
  }

  // Fallback bao dam splash luon tat gon ngay ca khi trinh duyet cham tai font/WebGL
  fallbackTimer = setTimeout(dismiss, SPLASH_MAX_WAIT_MS);

  return { dismiss };
}
