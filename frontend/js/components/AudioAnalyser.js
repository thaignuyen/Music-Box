/**
 * AudioAnalyser:
 * Phan tich pho tan so Web Audio API (AnalyserNode) thoi gian thuc tu the <audio> cua MusicPlayer
 * de phat hien bass, mid, high, nang luong tong va nhip dap (beat onset) cho hieu ung CrystalizedBall.
 */

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function isMobileBrowser() {
  if (typeof navigator === "undefined" || typeof window === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/Android|iPhone|iPad|iPod|Mobile|webOS|BlackBerry|IEMobile|Opera Mini/i.test(ua)) {
    return true;
  }
  return Boolean(
    window.matchMedia &&
      window.matchMedia("(pointer: coarse)").matches &&
      (navigator.maxTouchPoints || 0) > 0
  );
}

export class AudioAnalyser {
  constructor(audioEl, { isBackgroundEnabled } = {}) {
    this.audio = audioEl;
    this.isBackgroundEnabled =
      typeof isBackgroundEnabled === "function" ? isBackgroundEnabled : () => true;
    this.ctx = null;
    this.source = null;
    this.analyser = null;
    this.freqData = null;
    this.failed = false;

    this._bassAvg = 0.12;
    this._lastBeatTime = 0;
    this._silentFrames = 0;
    this._smooth = {
      bass: 0,
      mid: 0,
      high: 0,
      energy: 0,
      beatPulse: 0,
    };
  }

  /** Ket noi an toan 1 lan voi <audio> (goi trong user gesture / su kien play) */
  ensureConnected() {
    if (this.failed || !this.audio) return false;
    // Tren trinh duyet dien thoai, giu <audio> phat native (khong route qua Web Audio API)
    // de he dieu hanh khong ngat am thanh khi khoa man hinh hoac chuyen app ra nen.
    if (!this.ctx && isMobileBrowser() && this.isBackgroundEnabled()) {
      return false;
    }
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      this.failed = true;
      return false;
    }

    try {
      if (!this.ctx) {
        this.ctx = new AudioCtx();
        this.analyser = this.ctx.createAnalyser();
        this.analyser.fftSize = 1024;
        this.analyser.smoothingTimeConstant = 0.72;
        this.analyser.minDecibels = -86;
        this.analyser.maxDecibels = -18;
        this.freqData = new Uint8Array(this.analyser.frequencyBinCount);

        this.source = this.ctx.createMediaElementSource(this.audio);
        this.source.connect(this.analyser);
        this.analyser.connect(this.ctx.destination);
      }

      if (this.ctx.state === "suspended") {
        this.ctx.resume().catch(() => {});
      }
      return true;
    } catch {
      this.failed = true;
      return false;
    }
  }

  /** Dam bao AudioContext khong bi treo o trang thai suspended khi quay lai tab */
  resumeIfNeeded() {
    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
  }

  /** Doc chi so am thanh cho khung hinh hien tai (60fps, zero allocation) */
  sample(isPlaying) {
    const now = performance.now();
    const s = this._smooth;

    if (!isPlaying) {
      this._silentFrames = 0;
      s.bass *= 0.88;
      s.mid *= 0.88;
      s.high *= 0.88;
      s.energy *= 0.88;
      s.beatPulse *= 0.84;
      return {
        isPlaying: false,
        bass: s.bass,
        mid: s.mid,
        high: s.high,
        energy: s.energy,
        beat: 0,
        beatPulse: s.beatPulse,
      };
    }

    let rawBass = 0;
    let rawMid = 0;
    let rawHigh = 0;
    let hasLiveSignal = false;

    if (this.analyser && this.freqData && this.ctx && this.ctx.state === "running") {
      this.analyser.getByteFrequencyData(this.freqData);
      const data = this.freqData;
      const len = data.length;

      // Bass / kick drum (~40Hz - 240Hz -> bins 1..6)
      let bassSum = 0;
      let bassPeak = 0;
      const bassEnd = Math.min(7, len);
      for (let i = 1; i < bassEnd; i++) {
        const v = data[i] / 255;
        bassSum += v;
        if (v > bassPeak) bassPeak = v;
      }
      rawBass = clamp((bassSum / Math.max(1, bassEnd - 1)) * 0.55 + bassPeak * 0.45, 0, 1);

      // Mid / vocals & snare (~250Hz - 2200Hz -> bins 7..50)
      let midSum = 0;
      const midEnd = Math.min(50, len);
      for (let i = 7; i < midEnd; i++) {
        midSum += data[i] / 255;
      }
      rawMid = clamp((midSum / Math.max(1, midEnd - 7)) * 1.15, 0, 1);

      // High / hats & sparkle (~2200Hz - 12000Hz -> bins 50..260)
      let highSum = 0;
      const highEnd = Math.min(260, len);
      for (let i = 50; i < highEnd; i++) {
        highSum += data[i] / 255;
      }
      rawHigh = clamp((highSum / Math.max(1, highEnd - 50)) * 1.45, 0, 1);

      hasLiveSignal = rawBass > 0.004 || rawMid > 0.004 || rawHigh > 0.004;
    }

    if (hasLiveSignal) {
      this._silentFrames = 0;
    } else {
      this._silentFrames += 1;
      // Fallback nhe neu moi truong khong tra FFT (vi du stream bi han che)
      if (this._silentFrames > 30 && this.audio && !this.audio.muted && this.audio.volume > 0.01) {
        const t = (this.audio.currentTime || now / 1000) * 2.15;
        const pulse = Math.pow(Math.max(0, Math.sin(t * Math.PI)), 4);
        rawBass = 0.25 + pulse * 0.45;
        rawMid = 0.22 + Math.abs(Math.sin(t * 1.7)) * 0.25;
        rawHigh = 0.15 + Math.abs(Math.cos(t * 3.1)) * 0.25;
      }
    }

    // Fast attack, smooth release cho cam giac "dap" chac gon
    s.bass += (rawBass - s.bass) * (rawBass > s.bass ? 0.55 : 0.18);
    s.mid += (rawMid - s.mid) * (rawMid > s.mid ? 0.4 : 0.15);
    s.high += (rawHigh - s.high) * (rawHigh > s.high ? 0.45 : 0.18);

    const rawEnergy = clamp(s.bass * 0.55 + s.mid * 0.3 + s.high * 0.15, 0, 1);
    s.energy += (rawEnergy - s.energy) * 0.3;

    // Phat hien nhip bass (adaptive onset detector)
    let beat = 0;
    const threshold = Math.max(0.24, this._bassAvg * 1.24 + 0.045);
    if (rawBass > threshold && now - this._lastBeatTime > 170) {
      beat = clamp((rawBass - this._bassAvg) * 2.9, 0.35, 1.0);
      this._lastBeatTime = now;
      s.beatPulse = Math.max(s.beatPulse, beat);
    } else {
      s.beatPulse *= 0.86;
    }

    this._bassAvg += (rawBass - this._bassAvg) * 0.06;

    return {
      isPlaying: true,
      bass: s.bass,
      mid: s.mid,
      high: s.high,
      energy: s.energy,
      beat,
      beatPulse: s.beatPulse,
    };
  }
}
