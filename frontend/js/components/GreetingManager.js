/**
 * Component GreetingManager:
 * Xu ly hien thi banner va phat giong noi chao mung khi mo Local Playlist Music:
 * - Ho tro bien {name} / {username} tu dong dien ten nguoi dung dang dang nhap.
 * - Ho tro 2 che do:
 *   1) File giong noi da import (/api/media/greeting-voice).
 *   2) Doc cau thoai bang giong AI tieng Viet (Edge Neural TTS qua backend /api/media/greeting-tts
 *      hoac /api/admin/greeting/preview-tts), tu dong fallback sang Web Speech TTS neu offline.
 * - Dong bo voi ung dung Desktop (pywebview) de tranh phat trung tieng.
 * - Tu dong xu ly chinh sach autoplay cua trinh duyet & ha nhe am luong nhac nen khi phat loi chao.
 */

import { authStorage, withMediaAuth } from "../api.js";
import { escapeHtml, ICONS } from "../utils.js";

const AI_VOICES = new Set(["", "vi-VN-HoaiMyNeural", "vi-VN-NamMinhNeural"]);
const NATIVE_MCI_FORMATS = new Set(["MP3", "WAV", "M4A"]);

export class GreetingManager {
  constructor(bannerEl, player) {
    this.bannerEl = bannerEl;
    this.player = player;
    this.config = null;

    this.voiceAudio = new Audio();
    this.voiceAudio.preload = "auto";
    this.isSpeaking = false;
    this._awaitingGesture = false;
    this._dismissTimer = null;
    this._gestureHandler = null;
    this._duckedOriginalVolume = null;
    this._previewBlobUrl = null;
  }

  setConfig(cfg) {
    this.config = cfg || null;
  }

  _resolveDisplayName(username) {
    const cleaned = String(username || authStorage.getUser()?.username || "").trim();
    return cleaned || "bạn";
  }

  _formatMessage(rawMsg, username) {
    const name = this._resolveDisplayName(username);
    const tpl = String(rawMsg || "").trim();
    if (!tpl) return "";
    return tpl.replace(/\{name\}/g, name).replace(/\{username\}/g, name);
  }

  _revokePreviewBlob() {
    if (this._previewBlobUrl) {
      URL.revokeObjectURL(this._previewBlobUrl);
      this._previewBlobUrl = null;
    }
  }

  /** Ha nhe am luong trinh phat nhac chinh trong luc phat giong chao */
  _duckMusic() {
    if (!this.player || !this.player.audio) return;
    if (this._duckedOriginalVolume === null) {
      this._duckedOriginalVolume = this.player.volume;
      this.player.audio.volume = Math.min(this.player.volume, Math.max(0.08, this.player.volume * 0.22));
    }
  }

  /** Khoi phuc lai am luong goc cua trinh phat nhac chinh */
  _restoreMusicVolume() {
    if (!this.player || !this.player.audio) return;
    if (this._duckedOriginalVolume !== null) {
      this.player.audio.volume = this.player.volume;
      this._duckedOriginalVolume = null;
    }
  }

  _clearGestureListener() {
    if (this._gestureHandler) {
      document.removeEventListener("pointerdown", this._gestureHandler, true);
      document.removeEventListener("keydown", this._gestureHandler, true);
      this._gestureHandler = null;
    }
    this._awaitingGesture = false;
  }

  _clearDismissTimer() {
    if (this._dismissTimer) {
      clearTimeout(this._dismissTimer);
      this._dismissTimer = null;
    }
  }

  _scheduleDismiss(ms = 4000) {
    this._clearDismissTimer();
    this._dismissTimer = setTimeout(() => {
      if (!this.isSpeaking && !this._awaitingGesture) {
        this.hideBanner();
      }
    }, ms);
  }

  hideBanner() {
    this._clearDismissTimer();
    if (this.bannerEl) {
      this.bannerEl.classList.add("hidden");
      this.bannerEl.innerHTML = "";
    }
  }

  stop() {
    this._clearGestureListener();
    this._clearDismissTimer();
    this.isSpeaking = false;
    try {
      this.voiceAudio.pause();
      this.voiceAudio.currentTime = 0;
    } catch {
      // Bo qua
    }
    this._revokePreviewBlob();
    if ("speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Bo qua
      }
    }
    this._restoreMusicVolume();
    this.hideBanner();
  }

  _renderBanner(cfg, { isPreview = false, username = "" } = {}) {
    if (!this.bannerEl) return;
    const renderedMsg = this._formatMessage(cfg.message, username);
    const text =
      renderedMsg ||
      (cfg.voice_mode === "audio" && cfg.voice_file_name
        ? `Đang phát giọng chào: ${cfg.voice_file_name}`
        : `Chào ${this._resolveDisplayName(username)}, quay lại musicbox`);

    const modeBadge =
      cfg.voice_mode === "audio" && cfg.voice_url
        ? "Giọng nói import"
        : AI_VOICES.has(cfg.tts_voice_name || "")
          ? "Giọng AI tiếng Việt"
          : "Giọng đọc trình duyệt";

    this.bannerEl.innerHTML = `
      <div class="greeting-banner-inner${this.isSpeaking ? " is-speaking" : ""}">
        <div class="greeting-wave-icon" aria-hidden="true">
          <span></span><span></span><span></span>
        </div>
        <div class="greeting-banner-text">
          <div class="greeting-banner-label">
            ${isPreview ? "Nghe thử lời chào" : "Lời chào"} &middot; ${escapeHtml(modeBadge)}
          </div>
          <div class="greeting-banner-msg">${escapeHtml(text)}</div>
        </div>
        <div class="greeting-banner-actions">
          <button type="button" class="btn btn-sm${this._awaitingGesture ? " btn-primary" : ""}" id="greetingReplayBtn">
            ${ICONS.volume}
            <span>${this._awaitingGesture ? "Bấm phát" : "Nghe lại"}</span>
          </button>
          <button type="button" class="icon-btn" id="greetingCloseBtn" title="Đóng lời chào" aria-label="Đóng lời chào">&times;</button>
        </div>
      </div>
    `;

    this.bannerEl.querySelector("#greetingReplayBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      this._clearGestureListener();
      this.playWelcome({ isPreview, previewConfig: cfg, fromUserGesture: true, username });
    });

    this.bannerEl.querySelector("#greetingCloseBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      this.stop();
    });

    this.bannerEl.classList.remove("hidden");
  }

  /**
   * Kich hoat loi chao khi mo music (hoac khi Admin bam Nghe thu).
   * - Khi chay trong Desktop App (pywebview) luc khoi dong: nhuong giong AI / MP3 / WAV native cho Python
   *   de tranh bi chan autoplay va tranh phat trung tieng, dong thoi van hien banner dep mat.
   */
  async playWelcome({
    isPreview = false,
    previewConfig = null,
    fromUserGesture = false,
    username = "",
    isStartup = false,
  } = {}) {
    const cfg = previewConfig || this.config;
    if (!cfg) return;

    const hasPywebview = Boolean(window.pywebview?.api?.trigger_startup_greeting);
    if (isStartup && hasPywebview) {
      // Luon goi bridge de huy fallback timer cua desktop_voice (neu da tat thi desktop_voice cung tu bo qua)
      const fmt = String(cfg.voice_file_format || "").toUpperCase();
      const desktopHandlesAudio =
        !cfg.enabled ||
        cfg.voice_mode !== "audio" ||
        NATIVE_MCI_FORMATS.has(fmt);

      try {
        await window.pywebview.api.trigger_startup_greeting(username || authStorage.getUser()?.username || "");
      } catch {
        // Neu bridge loi -> tiep tuc phat bang WebView
      }

      if (!cfg.enabled) return;
      if (desktopHandlesAudio) {
        this.isSpeaking = true;
        this._renderBanner(cfg, { isPreview: false, username });
        setTimeout(() => {
          this.isSpeaking = false;
          this._renderBanner(cfg, { isPreview: false, username });
          this._scheduleDismiss(3200);
        }, 3600);
        return;
      }
    }

    if (!isPreview && !cfg.enabled) return;

    this._clearGestureListener();
    this._clearDismissTimer();

    try {
      this.voiceAudio.pause();
      this.voiceAudio.currentTime = 0;
    } catch {
      // Bo qua
    }
    this._revokePreviewBlob();
    if ("speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Bo qua
      }
    }

    const useAudioFile = cfg.voice_mode === "audio" && Boolean(cfg.voice_url);
    const renderedMsg = this._formatMessage(cfg.message, username);

    if (!useAudioFile && !renderedMsg) return;

    this._renderBanner(cfg, { isPreview, username });

    if (useAudioFile) {
      this._playAudioUrl(cfg.voice_url, cfg, { isPreview, fromUserGesture, username });
      return;
    }

    // Che do TTS: neu chon giong AI tieng Viet -> thu phat MP3 AI tu backend truoc, fallback sang Web Speech TTS
    if (AI_VOICES.has(cfg.tts_voice_name || "")) {
      const playedAi = await this._tryPlayAiTts(cfg, { isPreview, fromUserGesture, username });
      if (playedAi) return;
    }

    this._playBrowserTts(renderedMsg, cfg, { isPreview, fromUserGesture, username });
  }

  async _tryPlayAiTts(cfg, { isPreview, fromUserGesture, username }) {
    try {
      let audioUrl;
      if (isPreview) {
        const token = authStorage.getAccessToken();
        const res = await fetch("/api/admin/greeting/preview-tts", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            message: cfg.message || "",
            tts_voice_name: cfg.tts_voice_name || "vi-VN-HoaiMyNeural",
            tts_rate: cfg.tts_rate || 1.0,
          }),
        });
        if (!res.ok) return false;
        const blob = await res.blob();
        this._revokePreviewBlob();
        this._previewBlobUrl = URL.createObjectURL(blob);
        audioUrl = this._previewBlobUrl;
      } else {
        const v = encodeURIComponent(cfg.updated_at || String(Date.now()));
        audioUrl = withMediaAuth(`/api/media/greeting-tts?v=${v}`);
        const probe = await fetch(audioUrl, { method: "GET" });
        if (!probe.ok) return false;
        const blob = await probe.blob();
        this._revokePreviewBlob();
        this._previewBlobUrl = URL.createObjectURL(blob);
        audioUrl = this._previewBlobUrl;
      }

      this._playAudioUrl(audioUrl, cfg, { isPreview, fromUserGesture, username });
      return true;
    } catch {
      return false;
    }
  }

  _armFirstInteractionRetry(cfg, isPreview, username) {
    this._clearGestureListener();
    this._awaitingGesture = true;
    this._renderBanner(cfg, { isPreview, username });

    this._gestureHandler = (evt) => {
      if (evt.target && evt.target.closest && evt.target.closest("#greetingCloseBtn")) {
        this._clearGestureListener();
        return;
      }
      this._clearGestureListener();
      this.playWelcome({ isPreview, previewConfig: cfg, fromUserGesture: true, username });
    };

    document.addEventListener("pointerdown", this._gestureHandler, true);
    document.addEventListener("keydown", this._gestureHandler, true);
  }

  _playAudioUrl(url, cfg, { isPreview, fromUserGesture, username }) {
    const audio = this.voiceAudio;
    audio.src = url;
    audio.volume = 1.0;

    audio.onplay = () => {
      this.isSpeaking = true;
      this._awaitingGesture = false;
      this._duckMusic();
      this._renderBanner(cfg, { isPreview, username });
    };

    audio.onended = () => {
      this.isSpeaking = false;
      this._restoreMusicVolume();
      this._renderBanner(cfg, { isPreview, username });
      this._scheduleDismiss(3200);
    };

    audio.onerror = () => {
      this.isSpeaking = false;
      this._restoreMusicVolume();
      this._scheduleDismiss(3500);
    };

    const playPromise = audio.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch(() => {
        this.isSpeaking = false;
        this._restoreMusicVolume();
        if (!fromUserGesture && !isPreview) {
          this._armFirstInteractionRetry(cfg, isPreview, username);
        } else {
          this._scheduleDismiss(4000);
        }
      });
    }
  }

  _pickSpeechVoice(preferredName) {
    if (!("speechSynthesis" in window)) return null;
    const voices = window.speechSynthesis.getVoices() || [];
    if (!voices.length) return null;

    if (preferredName && !AI_VOICES.has(preferredName)) {
      const exact = voices.find((v) => v.name === preferredName);
      if (exact) return exact;
    }

    const viVoice = voices.find((v) => (v.lang || "").toLowerCase().startsWith("vi"));
    return viVoice || voices[0] || null;
  }

  _playBrowserTts(renderedMsg, cfg, { isPreview, fromUserGesture, username }) {
    if (!("speechSynthesis" in window)) {
      this._scheduleDismiss(6000);
      return;
    }

    const speakNow = () => {
      const utter = new SpeechSynthesisUtterance(renderedMsg);
      utter.lang = "vi-VN";
      utter.rate = Math.min(2, Math.max(0.5, Number(cfg.tts_rate) || 1.0));
      utter.pitch = Math.min(2, Math.max(0.5, Number(cfg.tts_pitch) || 1.0));

      const voice = this._pickSpeechVoice(cfg.tts_voice_name);
      if (voice) {
        utter.voice = voice;
        if (voice.lang) utter.lang = voice.lang;
      }

      let started = false;
      utter.onstart = () => {
        started = true;
        this.isSpeaking = true;
        this._awaitingGesture = false;
        this._duckMusic();
        this._renderBanner(cfg, { isPreview, username });
      };

      utter.onend = () => {
        this.isSpeaking = false;
        this._restoreMusicVolume();
        this._renderBanner(cfg, { isPreview, username });
        this._scheduleDismiss(3200);
      };

      utter.onerror = () => {
        this.isSpeaking = false;
        this._restoreMusicVolume();
        if (!started && !fromUserGesture && !isPreview) {
          this._armFirstInteractionRetry(cfg, isPreview, username);
        } else {
          this._scheduleDismiss(4000);
        }
      };

      window.speechSynthesis.speak(utter);

      if (!fromUserGesture && !isPreview) {
        setTimeout(() => {
          if (!started && !window.speechSynthesis.speaking) {
            try {
              window.speechSynthesis.cancel();
            } catch {
              // Bo qua
            }
            this._armFirstInteractionRetry(cfg, isPreview, username);
          }
        }, 650);
      }
    };

    const voices = window.speechSynthesis.getVoices();
    if (voices && voices.length) {
      speakNow();
    } else {
      let spoken = false;
      const runOnce = () => {
        if (spoken) return;
        spoken = true;
        speakNow();
      };
      window.speechSynthesis.onvoiceschanged = runOnce;
      setTimeout(runOnce, 300);
    }
  }
}
