/**
 * Component MusicPlayer:
 * Trinh phat nhac trung tam su dung HTML5 Audio API:
 * - Thanh Mini Player co dinh duoi day + dong bo tuc thi voi FullscreenPlayer.
 * - Tu dong mo toan man hinh phat nhac khi bat dau phat bai hat / album.
 * - Ho tro sap xep lai thu tu hang doi theo so thu tu (moveQueueItem, applyCustomOrder, resetQueueOrder)
 *   ma KHONG lam gian doan bai hat dang phat.
 * - Luu trang thai vao localStorage -> khong mat trang thai khi chuyen trang hoac tai lai.
 */

import { withMediaAuth } from "../api.js";
import { escapeHtml, formatTime, ICONS, showToast } from "../utils.js";
import { AudioAnalyser } from "./AudioAnalyser.js";
import { createAudioProgressBar } from "./AudioProgressBar.js";
import { createVolumeControl } from "./VolumeControl.js";

const PLAYER_STATE_KEY = "lpm_player_state";
const RECENT_SONGS_KEY = "lpm_recent_songs";
const BACKGROUND_PLAYBACK_KEY = "lpm_background_playback";
const MAX_RECENT_HISTORY = 30;

export class MusicPlayer {
  constructor(mountEl, { onStateChange, onToggleQueue, onTimeUpdate, onFullscreenChange } = {}) {
    this.mountEl = mountEl;
    this.onStateChange = onStateChange || (() => {});
    this.onToggleQueue = onToggleQueue || (() => {});
    this.onTimeUpdate = onTimeUpdate || (() => {});
    this.onFullscreenChange = onFullscreenChange || (() => {});

    this.backgroundPlayback = this._restoreBackgroundPlayback();

    // The <audio> duy nhat duoc giu song xuyen suot phien lam viec
    this.audio = new Audio();
    this.audio.crossOrigin = "anonymous";
    this.audio.preload = "metadata";
    this.audio.setAttribute("playsinline", "");
    this.audio.setAttribute("webkit-playsinline", "");
    this.audio.setAttribute("x-webkit-airplay", "allow");
    this.audio.setAttribute("aria-hidden", "true");
    this.audio.style.cssText =
      "position:fixed;width:0;height:0;opacity:0;pointer-events:none;left:-9999px;top:-9999px;";
    if (document.body) {
      document.body.appendChild(this.audio);
    }

    this.analyser = new AudioAnalyser(this.audio, {
      isBackgroundEnabled: () => this.backgroundPlayback,
    });

    // Trang thai phat nhac mac dinh
    this.queue = [];
    this.originalQueue = [];
    this.contextMeta = { albumId: null, title: "", artist: "" };
    this.currentIndex = -1;
    this.isPlaying = false;
    this.isFullscreenOpen = false;
    this.shuffle = false;
    this.repeatMode = "off"; // 'off' | 'all' | 'one'
    this.volume = 0.85;
    this._pendingRestoreTime = 0;
    this._lastMediaPosSync = 0;
    this.recentSongs = [];

    this._restoreState();
    this._renderShell();
    this._bindAudioEvents();
    this._bindBackgroundEvents();
    this._syncMediaSessionHandlers();
    this._renderCurrentTrack();
  }

  /** Doc tuy chon phat tren nen dien thoai tu localStorage (mac dinh bat) */
  _restoreBackgroundPlayback() {
    try {
      const raw = localStorage.getItem(BACKGROUND_PLAYBACK_KEY);
      if (raw === null) return true;
      return raw === "true" || raw === "1";
    } catch {
      return true;
    }
  }

  /** Lay trang thai bat/tat che do phat tren nen */
  getBackgroundPlayback() {
    return this.backgroundPlayback;
  }

  /** Bat/tat che do phat tren nen (khong dung Picture-in-Picture) */
  setBackgroundPlayback(enabled) {
    this.backgroundPlayback = Boolean(enabled);
    try {
      localStorage.setItem(BACKGROUND_PLAYBACK_KEY, String(this.backgroundPlayback));
    } catch {
      // Bo qua neu trinh duyet chan localStorage
    }
    this._syncMediaSessionHandlers();
    if (this.backgroundPlayback) {
      this._updateMediaSessionMetadata();
      this._updateMediaSessionPlaybackState();
      this._updateMediaSessionPositionState();
    }
    this.onStateChange();
    return this.backgroundPlayback;
  }

  /** Lay bai hat dang chon hien tai */
  getCurrentSong() {
    return this.currentIndex >= 0 && this.currentIndex < this.queue.length
      ? this.queue[this.currentIndex]
      : null;
  }

  /** Lay danh sach bai hat da tung nghe gan nhat (moi nhat len dau) */
  getRecentSongs(limit = 3) {
    if (limit === null || limit === undefined) {
      return [...this.recentSongs];
    }
    return this.recentSongs.slice(0, Math.max(0, Number(limit) || 0));
  }

  /** Xoa 1 bai hat khoi lich su nghe gan day (khi bai bi xoa khoi kho) */
  removeRecentSong(songId) {
    const id = Number(songId);
    if (!Number.isFinite(id)) return;
    const next = this.recentSongs.filter((item) => Number(item.id) !== id);
    if (next.length !== this.recentSongs.length) {
      this.recentSongs = next;
      this._persistRecentSongs();
    }
  }

  /** Dong bo metadata moi nhat (ten, nghe si, anh PNG...) vao hang doi & lich su dang phat */
  syncSongs(freshSongs) {
    if (!Array.isArray(freshSongs) || !freshSongs.length) return;
    const byId = new Map(freshSongs.map((s) => [Number(s.id), s]));
    let changed = false;

    const mergeList = (list) =>
      list.map((item) => {
        const fresh = byId.get(Number(item?.id));
        if (!fresh) return item;
        if (
          item.title !== fresh.title ||
          item.artist !== fresh.artist ||
          item.cover_url !== fresh.cover_url ||
          item.song_cover_url !== fresh.song_cover_url ||
          item.has_custom_cover !== fresh.has_custom_cover ||
          item.album_id !== fresh.album_id ||
          item.album_title !== fresh.album_title ||
          item.duration !== fresh.duration
        ) {
          changed = true;
          return { ...item, ...fresh };
        }
        return item;
      });

    this.queue = mergeList(this.queue);
    this.originalQueue = mergeList(this.originalQueue);
    const nextRecent = mergeList(this.recentSongs);

    if (changed) {
      this.recentSongs = nextRecent;
      this._renderCurrentTrack();
      this._persistState();
      this._persistRecentSongs();
      this.onStateChange();
    }
  }

  /** Khoi phuc hang doi, bai dang nghe, thoi gian, am luong tu localStorage */
  _restoreState() {
    try {
      const saved = JSON.parse(localStorage.getItem(PLAYER_STATE_KEY) || "null");
      if (saved) {
        this.queue = Array.isArray(saved.queue) ? saved.queue : [];
        this.originalQueue = Array.isArray(saved.originalQueue)
          ? saved.originalQueue
          : [...this.queue];
        this.contextMeta = saved.contextMeta || { albumId: null, title: "", artist: "" };
        this.currentIndex = Number.isInteger(saved.currentIndex) ? saved.currentIndex : -1;
        this.shuffle = Boolean(saved.shuffle);
        this.repeatMode = ["off", "all", "one"].includes(saved.repeatMode) ? saved.repeatMode : "off";
        this.volume = typeof saved.volume === "number" ? saved.volume : 0.85;
        this._pendingRestoreTime = Number(saved.currentTime) || 0;
      }
    } catch {
      // Bo qua neu du lieu luu bi hong
    }
    this.audio.volume = this.volume;

    // Nap lai source cua bai hat cuoi cung nhung khong tu auto-play de tranh bi trinh duyet chan
    const song = this.getCurrentSong();
    if (song && song.stream_url) {
      this.audio.src = withMediaAuth(song.stream_url);
    }

    this._restoreRecentSongs();
  }

  /** Khoi phuc lich su bai hat da nghe gan day tu localStorage */
  _restoreRecentSongs() {
    let raw = null;
    try {
      raw = localStorage.getItem(RECENT_SONGS_KEY);
    } catch {
      this.recentSongs = [];
      return;
    }

    if (raw === null) {
      // Lan dau cap nhat: neu truoc do da co bai dang phat trong lpm_player_state thi khoi tao tu bai do
      const current = this.getCurrentSong();
      if (current && Number.isFinite(Number(current.id))) {
        this.recentSongs = [{ ...current }];
        this._persistRecentSongs();
      } else {
        this.recentSongs = [];
      }
      return;
    }

    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        this.recentSongs = [];
        return;
      }
      const seen = new Set();
      const cleaned = [];
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const id = Number(item.id);
        if (!Number.isFinite(id) || seen.has(id)) continue;
        seen.add(id);
        cleaned.push(item);
        if (cleaned.length >= MAX_RECENT_HISTORY) break;
      }
      this.recentSongs = cleaned;
    } catch {
      this.recentSongs = [];
    }
  }

  /** Luu lich su bai hat da nghe gan day xuong localStorage */
  _persistRecentSongs() {
    try {
      localStorage.setItem(
        RECENT_SONGS_KEY,
        JSON.stringify(this.recentSongs.slice(0, MAX_RECENT_HISTORY))
      );
    } catch {
      // Bo qua neu trinh duyet chan localStorage
    }
  }

  /** Ghi nhan 1 bai hat vua duoc phat len dau lich su nghe gan day */
  _recordRecentSong(song) {
    if (!song || typeof song !== "object") return;
    const id = Number(song.id);
    if (!Number.isFinite(id)) return;
    const nextEntry = { ...song };
    const filtered = this.recentSongs.filter((item) => Number(item.id) !== id);
    this.recentSongs = [nextEntry, ...filtered].slice(0, MAX_RECENT_HISTORY);
    this._persistRecentSongs();
  }

  /** Luu trang thai hien tai xuong localStorage de giu nguyen khi chuyen trang / reload */
  _persistState() {
    try {
      localStorage.setItem(
        PLAYER_STATE_KEY,
        JSON.stringify({
          queue: this.queue.slice(0, 100),
          originalQueue: this.originalQueue.slice(0, 100),
          contextMeta: this.contextMeta,
          currentIndex: this.currentIndex,
          shuffle: this.shuffle,
          repeatMode: this.repeatMode,
          volume: this.volume,
          currentTime: Math.floor(this.audio.currentTime || 0),
        })
      );
    } catch {
      // Bo qua neu trinh duyet chan localStorage
    }
  }

  /** Ve khung giao dien co dinh cua thanh Music Player */
  _renderShell() {
    this.mountEl.innerHTML = "";

    // Thanh tua nhac sat mep tren
    this.progressBar = createAudioProgressBar((ratio) => this.seekRatio(ratio));
    this.mountEl.appendChild(this.progressBar.element);

    const inner = document.createElement("div");
    inner.className = "player-inner";
    inner.innerHTML = `
      <div class="player-track player-track-clickable" id="playerTrackInfo" title="Bấm để mở toàn màn hình phát nhạc">
        <div class="player-thumb" id="playerThumb">${ICONS.music}</div>
        <div class="song-meta">
          <div class="player-track-title" id="playerTitle">Chưa chọn bài hát</div>
          <div class="player-track-artist" id="playerArtist">Chọn một bài hát để bắt đầu nghe</div>
        </div>
      </div>

      <div class="player-controls">
        <button type="button" class="ctrl-btn" id="btnShuffle" title="Phát ngẫu nhiên">${ICONS.shuffle}</button>
        <button type="button" class="ctrl-btn" id="btnPrev" title="Bài trước">${ICONS.prev}</button>
        <button type="button" class="player-play-btn" id="btnPlayPause" title="Phát / Tạm dừng">${ICONS.play}</button>
        <button type="button" class="ctrl-btn" id="btnNext" title="Bài tiếp theo">${ICONS.next}</button>
        <button type="button" class="ctrl-btn" id="btnRepeat" title="Lặp lại">${ICONS.repeat}</button>
      </div>

      <div class="player-right" id="playerRightArea">
        <span class="player-time" id="playerTime">0:00 / 0:00</span>
      </div>
    `;
    this.mountEl.appendChild(inner);

    // Gan VolumeControl, nut Hang doi & nut Mo toan man hinh
    const rightArea = inner.querySelector("#playerRightArea");
    this.volumeControl = createVolumeControl(this.volume, (v) => this.setVolume(v));
    rightArea.appendChild(this.volumeControl.element);

    const queueBtn = document.createElement("button");
    queueBtn.type = "button";
    queueBtn.className = "ctrl-btn";
    queueBtn.id = "btnQueueToggle";
    queueBtn.title = "Hàng đợi phát";
    queueBtn.innerHTML = ICONS.queue;
    queueBtn.addEventListener("click", () => this.onToggleQueue());
    rightArea.appendChild(queueBtn);

    const fsBtn = document.createElement("button");
    fsBtn.type = "button";
    fsBtn.className = "ctrl-btn";
    fsBtn.id = "btnOpenFullscreen";
    fsBtn.title = "Mở toàn màn hình phát nhạc";
    fsBtn.innerHTML = ICONS.expand;
    fsBtn.addEventListener("click", () => {
      if (!this.getCurrentSong()) {
        showToast("Hãy chọn một bài hát trước để mở trình phát toàn màn hình");
        return;
      }
      this.openFullscreen();
    });
    rightArea.appendChild(fsBtn);

    // Luu tham chieu cac phan tu DOM
    this.elThumb = inner.querySelector("#playerThumb");
    this.elTitle = inner.querySelector("#playerTitle");
    this.elArtist = inner.querySelector("#playerArtist");
    this.elTime = inner.querySelector("#playerTime");
    this.btnPlayPause = inner.querySelector("#btnPlayPause");
    this.btnShuffle = inner.querySelector("#btnShuffle");
    this.btnRepeat = inner.querySelector("#btnRepeat");

    // Click vao khu vuc ten bai hat duoi thanh player -> mo toan man hinh
    inner.querySelector("#playerTrackInfo").addEventListener("click", () => {
      if (this.getCurrentSong()) this.openFullscreen();
    });

    // Gan su kien cac nut dieu khien
    this.btnPlayPause.addEventListener("click", () => this.togglePlay());
    inner.querySelector("#btnPrev").addEventListener("click", () => this.prev());
    inner.querySelector("#btnNext").addEventListener("click", () => this.next());
    this.btnShuffle.addEventListener("click", () => this.toggleShuffle());
    this.btnRepeat.addEventListener("click", () => this.cycleRepeat());

    this._syncModeButtons();
  }

  /** Gan cac su kien chuan cua HTML5 Audio */
  _bindAudioEvents() {
    this.audio.addEventListener("loadedmetadata", () => {
      if (this._pendingRestoreTime > 0 && this.audio.duration > this._pendingRestoreTime) {
        this.audio.currentTime = this._pendingRestoreTime;
        this._pendingRestoreTime = 0;
      }
      this._syncTimeUI();
      this._updateMediaSessionPositionState();
    });

    let lastSavedSec = -1;
    this.audio.addEventListener("timeupdate", () => {
      this._syncTimeUI();
      const now = Date.now();
      if (now - this._lastMediaPosSync >= 1000) {
        this._lastMediaPosSync = now;
        this._updateMediaSessionPositionState();
      }
      const sec = Math.floor(this.audio.currentTime);
      if (sec !== lastSavedSec && sec % 3 === 0) {
        lastSavedSec = sec;
        this._persistState();
      }
    });

    this.audio.addEventListener("play", () => {
      this.analyser.ensureConnected();
      this.isPlaying = true;
      const current = this.getCurrentSong();
      if (current) {
        this._recordRecentSong(current);
      }
      this._syncPlayButton();
      this._updateMediaSessionMetadata();
      this._updateMediaSessionPlaybackState();
      this._updateMediaSessionPositionState();
      this.onStateChange();
    });

    this.audio.addEventListener("pause", () => {
      this.isPlaying = false;
      this._syncPlayButton();
      this._updateMediaSessionPlaybackState();
      this._updateMediaSessionPositionState();
      this._persistState();
      this.onStateChange();
    });

    // Tu dong chuyen bai theo dung thu tu da xep khi phat het bai hien tai
    this.audio.addEventListener("ended", () => {
      if (this.repeatMode === "one") {
        this.audio.currentTime = 0;
        this.audio.play().catch(() => {});
        return;
      }
      this.next(true);
    });

    // Xu ly loi khi file nhac bi xoa hoac khong ton tai tren kho luu tru
    this.audio.addEventListener("error", () => {
      const current = this.getCurrentSong();
      if (!current) return;
      this.isPlaying = false;
      this._syncPlayButton();
      this._updateMediaSessionPlaybackState();
      showToast(`Không thể phát "${current.title}" (file không tồn tại hoặc bị hạn chế)`, true);
      this.onStateChange();
    });
  }

  /** Lang nghe su kien chuyen tab / khoa man hinh de phat tren nen hoac tam dung theo cai dat */
  _bindBackgroundEvents() {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        this._persistState();
        if (!this.backgroundPlayback && !this.audio.paused) {
          this.audio.pause();
        }
        return;
      }

      if (this.isPlaying) {
        this.analyser.resumeIfNeeded();
      }
      this._updateMediaSessionPlaybackState();
      this._updateMediaSessionPositionState();
    });

    window.addEventListener("pagehide", () => {
      this._persistState();
    });
  }

  /** Chuyen URL tuong doi thanh URL tuyet doi cho Media Session artwork */
  _resolveArtworkUrl(rawUrl) {
    try {
      return new URL(rawUrl, window.location.origin).href;
    } catch {
      return "";
    }
  }

  /** Dang ky / go bo nut dieu khien Media Session (man hinh khoa & notification tren dien thoai) */
  _syncMediaSessionHandlers() {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;

    const actions = [
      ["play", () => {
        if (this.audio.paused) this.togglePlay();
      }],
      ["pause", () => {
        if (!this.audio.paused) this.audio.pause();
      }],
      ["previoustrack", () => this.prev()],
      ["nexttrack", () => this.next()],
      ["stop", () => {
        this.audio.pause();
        this.audio.currentTime = 0;
        this._syncTimeUI();
      }],
      ["seekbackward", (details) => {
        const offset = details?.seekOffset || 10;
        this.audio.currentTime = Math.max(0, (this.audio.currentTime || 0) - offset);
        this._syncTimeUI();
        this._updateMediaSessionPositionState();
      }],
      ["seekforward", (details) => {
        const offset = details?.seekOffset || 10;
        const dur = isFinite(this.audio.duration) ? this.audio.duration : Infinity;
        this.audio.currentTime = Math.min(dur, (this.audio.currentTime || 0) + offset);
        this._syncTimeUI();
        this._updateMediaSessionPositionState();
      }],
      ["seekto", (details) => {
        if (typeof details?.seekTime !== "number" || !isFinite(details.seekTime)) return;
        if (details.fastSeek && typeof this.audio.fastSeek === "function") {
          this.audio.fastSeek(details.seekTime);
        } else {
          this.audio.currentTime = Math.max(0, details.seekTime);
        }
        this._syncTimeUI();
        this._updateMediaSessionPositionState();
      }],
    ];

    for (const [action, handler] of actions) {
      try {
        ms.setActionHandler(action, this.backgroundPlayback ? handler : null);
      } catch {
        // Trinh duyet khong ho tro action nay
      }
    }

    if (!this.backgroundPlayback) {
      try {
        ms.metadata = null;
        ms.playbackState = "none";
      } catch {
        // Bo qua
      }
    }
  }

  /** Cap nhat thong tin bai hat & anh bia len man hinh khoa dien thoai */
  _updateMediaSessionMetadata() {
    if (
      !this.backgroundPlayback ||
      typeof navigator === "undefined" ||
      !("mediaSession" in navigator) ||
      typeof window.MediaMetadata !== "function"
    ) {
      return;
    }

    const song = this.getCurrentSong();
    if (!song) {
      navigator.mediaSession.metadata = null;
      return;
    }

    const coverSrc = song.cover_url
      ? this._resolveArtworkUrl(withMediaAuth(song.cover_url))
      : this._resolveArtworkUrl("/assets/app_icon.png");

    const artwork = coverSrc
      ? [
          { src: coverSrc, sizes: "192x192", type: "image/png" },
          { src: coverSrc, sizes: "512x512", type: "image/png" },
        ]
      : [];

    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: song.title || "Local Playlist",
        artist: song.artist || "Không rõ nghệ sĩ",
        album: song.album_title || this.contextMeta?.title || "Local Playlist Music",
        artwork,
      });
    } catch {
      // Bo qua neu trinh duyet khong ho tro MediaMetadata
    }
  }

  /** Cap nhat trang thai dang phat / tam dung cho Media Session */
  _updateMediaSessionPlaybackState() {
    if (!this.backgroundPlayback || typeof navigator === "undefined" || !("mediaSession" in navigator)) {
      return;
    }
    try {
      navigator.mediaSession.playbackState = this.isPlaying ? "playing" : "paused";
    } catch {
      // Bo qua
    }
  }

  /** Cap nhat thanh tien trinh phat nhac tren man hinh khoa */
  _updateMediaSessionPositionState() {
    if (
      !this.backgroundPlayback ||
      typeof navigator === "undefined" ||
      !("mediaSession" in navigator) ||
      typeof navigator.mediaSession.setPositionState !== "function"
    ) {
      return;
    }
    const song = this.getCurrentSong();
    const duration =
      isFinite(this.audio.duration) && this.audio.duration > 0
        ? this.audio.duration
        : Number(song?.duration) || 0;
    if (!duration || duration <= 0) return;

    const position = Math.min(duration, Math.max(0, this.audio.currentTime || 0));
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: this.audio.playbackRate || 1,
        position,
      });
    } catch {
      // Bo qua neu vi tri khong hop le
    }
  }

  /** Tua nhac theo ty le 0..1 */
  seekRatio(ratio) {
    if (!this.audio.duration || !isFinite(this.audio.duration)) return;
    this.audio.currentTime = Math.min(1, Math.max(0, ratio)) * this.audio.duration;
    this._syncTimeUI();
    this._updateMediaSessionPositionState();
    this._persistState();
  }

  /** Dieu chinh am luong 0..1 dong bo giua mini player va fullscreen player */
  setVolume(val) {
    const v = Math.min(1, Math.max(0, Number(val) || 0));
    this.volume = v;
    this.audio.volume = v;
    this.volumeControl.setVolume(v);
    this._persistState();
    this.onStateChange();
  }

  /** Mo / Dong che do toan man hinh phat nhac */
  openFullscreen() {
    if (this.isFullscreenOpen) {
      this.onFullscreenChange(true);
      return;
    }
    this.isFullscreenOpen = true;
    document.body.classList.add("fullscreen-player-open");
    const drawer = document.getElementById("queueDrawer");
    if (drawer) drawer.classList.add("hidden");
    this.onFullscreenChange(true);
  }

  closeFullscreen() {
    if (!this.isFullscreenOpen) return;
    this.isFullscreenOpen = false;
    document.body.classList.remove("fullscreen-player-open");
    this.onFullscreenChange(false);
  }

  /** Nap danh sach phat moi va phat ngay tai chi so startIndex (tu dong mo toan man hinh) */
  playList(songs, startIndex = 0, { context = null, autoFullscreen = true } = {}) {
    if (!songs || !songs.length) return;
    this.queue = [...songs];
    this.originalQueue = [...songs];
    this.currentIndex = Math.max(0, Math.min(startIndex, this.queue.length - 1));

    const activeSong = this.queue[this.currentIndex];
    if (context) {
      this.contextMeta = {
        albumId: context.albumId ?? null,
        title: context.title || activeSong?.album_title || "Danh sách phát",
        artist: context.artist || "",
      };
    } else {
      this.contextMeta = {
        albumId: activeSong?.album_id ?? null,
        title: activeSong?.album_id ? activeSong.album_title || "Album" : "Danh sách đang phát",
        artist: "",
      };
    }

    this._loadAndPlayCurrent();
    if (autoFullscreen) this.openFullscreen();
  }

  /** Phat 1 bai hat: neu dang phat dung bai do thi mo toan man hinh (hoac toggle pause/play) */
  playSongInContext(song, contextSongs, { context = null, autoFullscreen = true } = {}) {
    const current = this.getCurrentSong();
    if (current && Number(current.id) === Number(song.id)) {
      if (this.audio.paused) {
        this.togglePlay();
        if (autoFullscreen) this.openFullscreen();
      } else if (autoFullscreen && !this.isFullscreenOpen) {
        this.openFullscreen();
      } else {
        this.togglePlay();
      }
      return;
    }
    const list = contextSongs && contextSongs.length ? contextSongs : [song];
    const idx = list.findIndex((s) => Number(s.id) === Number(song.id));
    this.playList(list, idx >= 0 ? idx : 0, { context, autoFullscreen });
  }

  /** Di chuyen 1 bai hat tu vi tri fromIndex sang toIndex ma khong ngat bai dang phat */
  moveQueueItem(fromIndex, toIndex) {
    if (
      fromIndex < 0 ||
      fromIndex >= this.queue.length ||
      toIndex < 0 ||
      toIndex >= this.queue.length ||
      fromIndex === toIndex
    ) {
      return;
    }

    const [moved] = this.queue.splice(fromIndex, 1);
    this.queue.splice(toIndex, 0, moved);

    // Giu dung chi so cua bai dang phat
    if (this.currentIndex === fromIndex) {
      this.currentIndex = toIndex;
    } else if (fromIndex < this.currentIndex && toIndex >= this.currentIndex) {
      this.currentIndex -= 1;
    } else if (fromIndex > this.currentIndex && toIndex <= this.currentIndex) {
      this.currentIndex += 1;
    }

    // Neu dang bat Shuffle -> tat de dam bao phat dung thu tu so nguoi dung vua sap xep
    if (this.shuffle) {
      this.shuffle = false;
      this._syncModeButtons();
      showToast("Đã tắt phát ngẫu nhiên để phát theo thứ tự số bạn chọn");
    }

    this._persistState();
    this.onStateChange();
  }

  /** Ap dung thu tu danh so 1-2-3 do nguoi dung bam chon */
  applyCustomOrder(orderedIndices, { playFirst = false } = {}) {
    if (!Array.isArray(orderedIndices) || !orderedIndices.length || !this.queue.length) return;

    const seen = new Set();
    const validPicked = [];
    for (const idx of orderedIndices) {
      if (Number.isInteger(idx) && idx >= 0 && idx < this.queue.length && !seen.has(idx)) {
        seen.add(idx);
        validPicked.push(idx);
      }
    }
    if (!validPicked.length) return;

    const remaining = [];
    for (let i = 0; i < this.queue.length; i += 1) {
      if (!seen.has(i)) remaining.push(i);
    }

    const finalOrder = [...validPicked, ...remaining];
    const oldCurrentIdx = this.currentIndex;
    const newQueue = finalOrder.map((oldIdx) => this.queue[oldIdx]);
    const newCurrentIdx = finalOrder.indexOf(oldCurrentIdx);

    this.queue = newQueue;
    if (this.shuffle) {
      this.shuffle = false;
      this._syncModeButtons();
    }

    if (playFirst) {
      this.currentIndex = 0;
      this._loadAndPlayCurrent();
    } else {
      this.currentIndex = newCurrentIdx >= 0 ? newCurrentIdx : 0;
      this._persistState();
      this.onStateChange();
    }
  }

  /** Dat lai thu tu goc ban dau cua album / danh sach phat */
  resetQueueOrder() {
    if (!this.originalQueue.length) return;
    const currentSong = this.getCurrentSong();
    this.queue = [...this.originalQueue];
    if (currentSong) {
      const idx = this.queue.findIndex((s) => Number(s.id) === Number(currentSong.id));
      this.currentIndex = idx >= 0 ? idx : 0;
    } else {
      this.currentIndex = this.queue.length ? 0 : -1;
    }
    this._persistState();
    this.onStateChange();
  }

  /** Chen 1 bai hat vao ngay sau bai dang phat */
  playNextInQueue(song) {
    if (!this.queue.length) {
      this.playList([song], 0);
      return;
    }
    const insertPos = this.currentIndex + 1;
    this.queue.splice(insertPos, 0, song);
    this._persistState();
    this.onStateChange();
    showToast(`Sẽ phát tiếp theo: ${song.title}`);
  }

  /** Them 1 bai hat vao cuoi hang doi */
  addToQueue(song) {
    if (!this.queue.length) {
      this.playList([song], 0);
      return;
    }
    this.queue.push(song);
    this._persistState();
    this.onStateChange();
    showToast(`Đã thêm vào hàng đợi: ${song.title}`);
  }

  /** Chuyen nhanh den 1 bai trong hang doi */
  jumpToIndex(index) {
    if (index < 0 || index >= this.queue.length) return;
    this.currentIndex = index;
    this._loadAndPlayCurrent();
  }

  /** Bat / Tam dung bai hien tai */
  togglePlay() {
    const song = this.getCurrentSong();
    if (!song) {
      showToast("Chưa có bài hát nào trong hàng đợi");
      return;
    }
    if (!this.audio.src) {
      this._loadAndPlayCurrent();
      return;
    }
    if (this.audio.paused) {
      this.analyser.ensureConnected();
      this.audio.play().catch(() => showToast("Không thể phát bài hát này", true));
    } else {
      this.audio.pause();
    }
  }

  /** Chuyen bai tiep theo (ho tro Shuffle & Repeat All) */
  next(autoEnded = false) {
    if (!this.queue.length) return;

    if (this.shuffle && this.queue.length > 1) {
      let rand = this.currentIndex;
      while (rand === this.currentIndex) {
        rand = Math.floor(Math.random() * this.queue.length);
      }
      this.currentIndex = rand;
      this._loadAndPlayCurrent();
      return;
    }

    if (this.currentIndex + 1 < this.queue.length) {
      this.currentIndex += 1;
      this._loadAndPlayCurrent();
    } else if (this.repeatMode === "all" || !autoEnded) {
      this.currentIndex = 0;
      this._loadAndPlayCurrent();
    } else {
      this.isPlaying = false;
      this._syncPlayButton();
      this.onStateChange();
    }
  }

  /** Quay lai bai truoc (neu da phat > 3 giay thi tua ve dau bai hien tai) */
  prev() {
    if (!this.queue.length) return;
    if (this.audio.currentTime > 3) {
      this.audio.currentTime = 0;
      return;
    }
    this.currentIndex = this.currentIndex > 0 ? this.currentIndex - 1 : this.queue.length - 1;
    this._loadAndPlayCurrent();
  }

  /** Bat/tat che do phat ngau nhien */
  toggleShuffle() {
    this.shuffle = !this.shuffle;
    this._syncModeButtons();
    this._persistState();
    this.onStateChange();
  }

  /** Xoay vong che do lap: Off -> Repeat All -> Repeat One */
  cycleRepeat() {
    const order = ["off", "all", "one"];
    const nextIdx = (order.indexOf(this.repeatMode) + 1) % order.length;
    this.repeatMode = order[nextIdx];
    this._syncModeButtons();
    this._persistState();
    this.onStateChange();
  }

  /** Nap URL stream cua bai hien tai va bat dau phat */
  _loadAndPlayCurrent() {
    const song = this.getCurrentSong();
    if (!song) return;
    this._pendingRestoreTime = 0;
    this.audio.src = withMediaAuth(song.stream_url);
    this._recordRecentSong(song);
    this._renderCurrentTrack();
    this._persistState();
    this.analyser.ensureConnected();
    this.audio.play().catch(() => {});
    this.onStateChange();
  }

  /** Tra ve chi so am thanh thoi gian thuc (bass/mid/high/energy/beat) cho visualizer */
  getAudioMetrics() {
    return this.analyser.sample(this.isPlaying);
  }

  /** Cap nhat anh bia, ten bai hat, nghe si tren thanh player */
  _renderCurrentTrack() {
    const song = this.getCurrentSong();
    if (!song) {
      this.elThumb.innerHTML = ICONS.music;
      this.elTitle.textContent = "Chưa chọn bài hát";
      this.elArtist.textContent = "Chọn một bài hát để bắt đầu nghe";
      this.elTime.textContent = "0:00 / 0:00";
      return;
    }
    this.elThumb.innerHTML = song.cover_url
      ? `<img src="${escapeHtml(withMediaAuth(song.cover_url))}" alt="${escapeHtml(song.title)}" />`
      : ICONS.music;
    this.elTitle.textContent = song.title;
    this.elArtist.textContent = song.artist;
    this._updateMediaSessionMetadata();
    this._syncTimeUI();
  }

  /** Cap nhat icon Play/Pause */
  _syncPlayButton() {
    this.btnPlayPause.innerHTML = this.isPlaying ? ICONS.pause : ICONS.play;
  }

  /** Cap nhat trang thai nut Shuffle & Repeat */
  _syncModeButtons() {
    this.btnShuffle.classList.toggle("active", this.shuffle);
    this.btnRepeat.classList.toggle("active", this.repeatMode !== "off");
    const badge = this.repeatMode === "one" ? `<span class="repeat-badge">1</span>` : "";
    this.btnRepeat.innerHTML = `${ICONS.repeat}${badge}`;
    const titles = { off: "Lặp lại: Tắt", all: "Lặp lại: Tất cả", one: "Lặp lại: 1 bài" };
    this.btnRepeat.title = titles[this.repeatMode];
  }

  /** Cap nhat dong ho thoi gian va thanh progress */
  _syncTimeUI() {
    const current = this.audio.currentTime || 0;
    const song = this.getCurrentSong();
    const total =
      isFinite(this.audio.duration) && this.audio.duration > 0
        ? this.audio.duration
        : song?.duration || 0;
    this.elTime.textContent = `${formatTime(current)} / ${formatTime(total)}`;
    this.progressBar.setProgress(current, total);
    this.onTimeUpdate();
  }
}
