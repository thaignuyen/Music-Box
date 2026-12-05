/**
 * Component FullscreenPlayer:
 * Giao dien phat nhac toan man hinh tu dong mo khi phat nhac:
 * - Ben trai: Anh bia lon, ten bai hat, nghe si, thanh tua nhac, dieu khien phat & am luong.
 * - Ben phai: Danh sach nhac cua album dang phat (cuon len/xuong chon nhac).
 * - Moi o nhac co danh so thu tu (1, 2, 3...) cho phep chon bai phat truoc / phat sau bang:
 *   1) Chon truc tiep so thu tu (1..N) ngay tren tung o nhac.
 *   2) Nut mui ten len / xuong (phat truoc / phat sau) hoac keo tha (drag & drop).
 *   3) Che do "Chon thu tu 1-2-3" bam lan luot tung o nhac de gan so 1, 2, 3... roi Ap dung.
 */

import { withMediaAuth } from "../api.js";
import { escapeHtml, formatTime, ICONS, showToast } from "../utils.js?v=2";
import { createAudioProgressBar } from "./AudioProgressBar.js";
import { CrystalizedBall } from "./CrystalizedBall.js";
import { HoloCard } from "./HoloCard.js";
import { createVolumeControl } from "./VolumeControl.js";

export class FullscreenPlayer {
  constructor(mountEl, player) {
    this.mountEl = mountEl;
    this.player = player;

    this.pickMode = false;
    this.pickedIndices = [];
    this.dragSourceIdx = null;
    this.mobilePlaylistOpen = false;
    this._lastCoverKey = null;
    this.holoCard = null;
    this.crystalBall = null;

    this._renderShell();
    this._bindGlobalKeys();
    this._bindMobileDrawerGestures();
  }

  _renderShell() {
    this.mountEl.innerHTML = `
      <div class="fs-ambient-bg" id="fsAmbientBg"></div>
      <div class="fs-layout">
        <!-- Cot trai: Trinh phat nhac chinh -->
        <div class="fs-stage" id="fsStage">
          <div class="fs-topbar">
            <button type="button" class="icon-btn fs-top-icon fs-minimize-btn" id="fsMinimizeBtn" title="Thu nhỏ trình phát (Esc)" aria-label="Thu nhỏ trình phát">
              ${ICONS.chevronDown}
            </button>
            <div class="fs-context-pill" id="fsContextPill">Đang phát nhạc</div>
            <div class="fs-topbar-right">
              <button type="button" class="icon-btn fs-top-icon fs-browser-fs-btn" id="fsBrowserFsBtn" title="Toàn màn hình trình duyệt" aria-label="Toàn màn hình trình duyệt">
                ${ICONS.expand}
              </button>
              <button type="button" class="icon-btn fs-top-icon fs-playlist-toggle-btn" id="fsPlaylistToggleBtn" title="Mở danh sách nhạc album" aria-label="Mở danh sách nhạc album" aria-expanded="false" aria-controls="fsPlaylistPanel">
                ${ICONS.chevronLeft}
              </button>
            </div>
          </div>

          <div class="fs-center">
            <div class="fs-artwork-stage">
              <div class="fs-visualizer-layer" id="fsVisualizerMount" aria-hidden="true"></div>
              <div class="fs-artwork-box" id="fsArtworkBox">
                <div class="cover-placeholder">${ICONS.music}</div>
              </div>
            </div>
            <div class="fs-track-meta">
              <h1 class="fs-title" id="fsTitle">Chưa chọn bài hát</h1>
              <div class="fs-artist" id="fsArtist">Chọn một bài hát để bắt đầu nghe</div>
              <div class="fs-badges" id="fsBadges"></div>
            </div>
          </div>

          <div class="fs-controls-deck">
            <div class="fs-progress-wrap" id="fsProgressMount"></div>
            <div class="fs-time-row">
              <span id="fsTimeCurrent">0:00</span>
              <span id="fsTimeTotal">0:00</span>
            </div>

            <div class="fs-transport">
              <button type="button" class="ctrl-btn fs-ctrl-btn" id="fsBtnShuffle" title="Phát ngẫu nhiên">${ICONS.shuffle}</button>
              <button type="button" class="ctrl-btn fs-ctrl-btn" id="fsBtnPrev" title="Bài trước">${ICONS.prev}</button>
              <button type="button" class="fs-play-btn" id="fsBtnPlayPause" title="Phát / Tạm dừng">${ICONS.play}</button>
              <button type="button" class="ctrl-btn fs-ctrl-btn" id="fsBtnNext" title="Bài tiếp theo">${ICONS.next}</button>
              <button type="button" class="ctrl-btn fs-ctrl-btn" id="fsBtnRepeat" title="Lặp lại">${ICONS.repeat}</button>
            </div>

            <div class="fs-bottom-extras" id="fsVolumeMount"></div>
          </div>
        </div>

        <!-- Nen mo khi mo ngan keo danh sach nhac tren mobile -->
        <div class="fs-playlist-backdrop" id="fsPlaylistBackdrop" aria-hidden="true"></div>

        <!-- Cot phai (Desktop) / Ngan keo 1/2 man hinh tu mep phai (Mobile) -->
        <aside class="fs-playlist-panel" id="fsPlaylistPanel" aria-label="Danh sách nhạc trong album đang phát">
          <div class="fs-playlist-header">
            <div class="fs-playlist-heading">
              <div class="fs-playlist-heading-left">
                <button type="button" class="icon-btn fs-playlist-close-btn" id="fsPlaylistCloseBtn" title="Đóng danh sách nhạc" aria-label="Đóng danh sách nhạc">
                  ${ICONS.chevronRight}
                </button>
                <div class="fs-playlist-heading-text">
                  <div class="fs-playlist-title" id="fsAlbumHeading">Danh sách nhạc</div>
                  <div class="fs-playlist-sub" id="fsAlbumSub">0 bài hát</div>
                </div>
              </div>
              <div class="fs-playlist-tools">
                <button type="button" class="btn btn-sm" id="fsPickOrderBtn" title="Bấm từng ô nhạc để đánh số 1, 2, 3...">
                  ${ICONS.listOrdered}
                  <span class="fs-pick-label-full">Đánh số 1-2-3</span>
                  <span class="fs-pick-label-compact" aria-hidden="true">1-2-3</span>
                </button>
                <button type="button" class="icon-btn" id="fsResetOrderBtn" title="Đặt lại thứ tự gốc của album" aria-label="Đặt lại thứ tự gốc">
                  ${ICONS.reset}
                </button>
              </div>
            </div>
            <div class="fs-playlist-hint" id="fsPlaylistHint">
              Kéo lên/xuống để chọn nhạc &middot; Đổi số thứ tự ở mỗi ô để chọn bài phát trước / phát sau
            </div>
            <div class="fs-pick-bar hidden" id="fsPickBar">
              <span class="fs-pick-info" id="fsPickInfo">Bấm vào các ô nhạc theo thứ tự muốn phát (1, 2, 3...)</span>
              <div class="fs-pick-actions">
                <button type="button" class="btn btn-sm btn-primary" id="fsApplyOrderBtn">Áp dụng</button>
                <button type="button" class="btn btn-sm" id="fsApplyPlayBtn">Áp dụng &amp; Phát #1</button>
                <button type="button" class="btn btn-sm" id="fsCancelPickBtn">Hủy</button>
              </div>
            </div>
          </div>

          <div class="fs-track-list" id="fsTrackList"></div>
        </aside>
      </div>
    `;

    // Gan thanh tua nhac lon
    this.progressBar = createAudioProgressBar((ratio) => this.player.seekRatio(ratio));
    this.progressBar.element.classList.add("fs-progress-bar");
    this.mountEl.querySelector("#fsProgressMount").appendChild(this.progressBar.element);

    // Gan dieu khien am luong
    this.volumeControl = createVolumeControl(this.player.volume, (v) => this.player.setVolume(v));
    this.mountEl.querySelector("#fsVolumeMount").appendChild(this.volumeControl.element);

    // Tham chieu DOM
    this.elAmbientBg = this.mountEl.querySelector("#fsAmbientBg");
    this.elStage = this.mountEl.querySelector("#fsStage");
    this.elContextPill = this.mountEl.querySelector("#fsContextPill");
    this.elVisualizer = this.mountEl.querySelector("#fsVisualizerMount");
    this.elArtwork = this.mountEl.querySelector("#fsArtworkBox");
    this.elTitle = this.mountEl.querySelector("#fsTitle");
    this.elArtist = this.mountEl.querySelector("#fsArtist");
    this.elBadges = this.mountEl.querySelector("#fsBadges");
    this.elTimeCurrent = this.mountEl.querySelector("#fsTimeCurrent");
    this.elTimeTotal = this.mountEl.querySelector("#fsTimeTotal");
    this.btnPlayPause = this.mountEl.querySelector("#fsBtnPlayPause");
    this.btnShuffle = this.mountEl.querySelector("#fsBtnShuffle");
    this.btnRepeat = this.mountEl.querySelector("#fsBtnRepeat");
    this.btnPlaylistToggle = this.mountEl.querySelector("#fsPlaylistToggleBtn");
    this.btnPlaylistClose = this.mountEl.querySelector("#fsPlaylistCloseBtn");
    this.elPlaylistPanel = this.mountEl.querySelector("#fsPlaylistPanel");
    this.elPlaylistBackdrop = this.mountEl.querySelector("#fsPlaylistBackdrop");
    this.elAlbumHeading = this.mountEl.querySelector("#fsAlbumHeading");
    this.elAlbumSub = this.mountEl.querySelector("#fsAlbumSub");
    this.elTrackList = this.mountEl.querySelector("#fsTrackList");
    this.elPickOrderBtn = this.mountEl.querySelector("#fsPickOrderBtn");
    this.elPickBar = this.mountEl.querySelector("#fsPickBar");
    this.elPickInfo = this.mountEl.querySelector("#fsPickInfo");
    this.elPlaylistHint = this.mountEl.querySelector("#fsPlaylistHint");

    // Su kien dieu khien chinh
    this.mountEl.querySelector("#fsMinimizeBtn").addEventListener("click", () => {
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
      this.player.closeFullscreen();
    });

    this.mountEl.querySelector("#fsBrowserFsBtn").addEventListener("click", () => {
      if (!document.fullscreenElement) {
        this.mountEl.requestFullscreen?.().catch(() => {
          showToast("Trình duyệt không cho phép bật chế độ toàn màn hình hệ thống", true);
        });
      } else {
        document.exitFullscreen?.().catch(() => {});
      }
    });

    this.btnPlaylistToggle?.addEventListener("click", () => {
      this.setMobilePlaylistOpen(!this.mobilePlaylistOpen);
    });

    this.btnPlaylistClose?.addEventListener("click", () => {
      this.setMobilePlaylistOpen(false);
    });

    this.elPlaylistBackdrop?.addEventListener("click", () => {
      this.setMobilePlaylistOpen(false);
    });

    this.btnPlayPause.addEventListener("click", () => this.player.togglePlay());
    this.mountEl.querySelector("#fsBtnPrev").addEventListener("click", () => this.player.prev());
    this.mountEl.querySelector("#fsBtnNext").addEventListener("click", () => this.player.next());
    this.btnShuffle.addEventListener("click", () => this.player.toggleShuffle());
    this.btnRepeat.addEventListener("click", () => this.player.cycleRepeat());

    // Su kien che do danh so 1-2-3 & Dat lai thu tu
    this.elPickOrderBtn.addEventListener("click", () => {
      this.pickMode = !this.pickMode;
      this.pickedIndices = [];
      this.renderPlaylist();
    });

    this.mountEl.querySelector("#fsResetOrderBtn").addEventListener("click", () => {
      this.pickMode = false;
      this.pickedIndices = [];
      this.player.resetQueueOrder();
      showToast("Đã đặt lại thứ tự gốc của danh sách phát");
    });

    this.mountEl.querySelector("#fsCancelPickBtn").addEventListener("click", () => {
      this.pickMode = false;
      this.pickedIndices = [];
      this.renderPlaylist();
    });

    this.mountEl.querySelector("#fsApplyOrderBtn").addEventListener("click", () => {
      if (!this.pickedIndices.length) {
        showToast("Hãy bấm chọn ít nhất 1 bài hát để đánh số thứ tự", true);
        return;
      }
      const picks = [...this.pickedIndices];
      this.pickMode = false;
      this.pickedIndices = [];
      this.player.applyCustomOrder(picks, { playFirst: false });
      showToast("Đã cập nhật thứ tự phát nhạc theo số bạn chọn!");
    });

    this.mountEl.querySelector("#fsApplyPlayBtn").addEventListener("click", () => {
      if (!this.pickedIndices.length) {
        showToast("Hãy bấm chọn ít nhất 1 bài hát để đánh số thứ tự", true);
        return;
      }
      const picks = [...this.pickedIndices];
      this.pickMode = false;
      this.pickedIndices = [];
      this.player.applyCustomOrder(picks, { playFirst: true });
      showToast("Đã áp dụng thứ tự mới và bắt đầu phát bài #1!");
    });
  }

  setMobilePlaylistOpen(open) {
    const next = Boolean(open);
    this.mobilePlaylistOpen = next;
    this.mountEl.classList.toggle("mobile-playlist-open", next);
    if (this.btnPlaylistToggle) {
      this.btnPlaylistToggle.setAttribute("aria-expanded", String(next));
      const label = next ? "Đóng danh sách nhạc album" : "Mở danh sách nhạc album";
      this.btnPlaylistToggle.title = label;
      this.btnPlaylistToggle.setAttribute("aria-label", label);
    }
    if (this.elPlaylistBackdrop) {
      this.elPlaylistBackdrop.setAttribute("aria-hidden", String(!next));
    }
    if (next) {
      requestAnimationFrame(() => this._scrollActiveIntoView());
    }
  }

  _bindMobileDrawerGestures() {
    let startX = 0;
    let startY = 0;
    let trackingOpen = false;
    let trackingClose = false;

    const isDrawerViewport = () => typeof window !== "undefined" && window.innerWidth <= 1024;

    this.elStage?.addEventListener(
      "touchstart",
      (e) => {
        if (!isDrawerViewport() || this.mobilePlaylistOpen || e.touches.length !== 1) return;
        const touch = e.touches[0];
        const nearRightEdge = touch.clientX >= window.innerWidth - 52;
        const onToggleBtn = Boolean(e.target?.closest?.("#fsPlaylistToggleBtn"));
        if (!nearRightEdge && !onToggleBtn) return;
        startX = touch.clientX;
        startY = touch.clientY;
        trackingOpen = true;
      },
      { passive: true }
    );

    this.elStage?.addEventListener(
      "touchend",
      (e) => {
        if (!trackingOpen) return;
        trackingOpen = false;
        const touch = e.changedTouches?.[0];
        if (!touch) return;
        const dx = touch.clientX - startX;
        const dy = touch.clientY - startY;
        if (dx <= -36 && Math.abs(dx) > Math.abs(dy) * 1.15) {
          this.setMobilePlaylistOpen(true);
        }
      },
      { passive: true }
    );

    this.elPlaylistPanel?.addEventListener(
      "touchstart",
      (e) => {
        if (!isDrawerViewport() || !this.mobilePlaylistOpen || e.touches.length !== 1) return;
        const touch = e.touches[0];
        startX = touch.clientX;
        startY = touch.clientY;
        trackingClose = true;
      },
      { passive: true }
    );

    this.elPlaylistPanel?.addEventListener(
      "touchend",
      (e) => {
        if (!trackingClose) return;
        trackingClose = false;
        const touch = e.changedTouches?.[0];
        if (!touch) return;
        const dx = touch.clientX - startX;
        const dy = touch.clientY - startY;
        if (dx >= 44 && Math.abs(dx) > Math.abs(dy) * 1.15) {
          this.setMobilePlaylistOpen(false);
        }
      },
      { passive: true }
    );

    window.addEventListener("resize", () => {
      if (!isDrawerViewport() && this.mobilePlaylistOpen) {
        this.setMobilePlaylistOpen(false);
      }
    });
  }

  _bindGlobalKeys() {
    document.addEventListener("keydown", (e) => {
      if (!this.player.isFullscreenOpen) return;
      if (e.key === "Escape") {
        if (this.pickMode) {
          this.pickMode = false;
          this.pickedIndices = [];
          this.renderPlaylist();
        } else if (this.mobilePlaylistOpen) {
          this.setMobilePlaylistOpen(false);
        } else {
          this.player.closeFullscreen();
        }
      }
    });
  }

  _ensureVisualizer() {
    if (this.crystalBall || !this.elVisualizer) return;
    this.crystalBall = new CrystalizedBall(this.elVisualizer, {
      preset: "plasma",
      color: "#F25BD0",
      size: 0.7,
      crackle: 0.85,
      fill: 0.5,
      interactive: true,
      hoverStrength: 0.7,
      intro: true,
      paused: false,
      getAudio: () => this.player.getAudioMetrics(),
      onAudioSample: (metrics) => {
        if (this.holoCard) {
          this.holoCard.setAudioPulse(metrics.beatPulse * 0.75 + metrics.bass * 0.35);
        }
      },
    });
  }

  _setArtworkCover(coverSrc, altText) {
    if (!coverSrc) {
      if (this.holoCard) {
        this.holoCard.destroy();
        this.holoCard = null;
      }
      this.elArtwork.classList.remove("has-holo");
      this.elArtwork.innerHTML = `<div class="cover-placeholder">${ICONS.music}</div>`;
      return;
    }

    if (!this.holoCard) {
      this.elArtwork.innerHTML = "";
      this.elArtwork.classList.add("has-holo");
      this.holoCard = new HoloCard(this.elArtwork, {
        image: coverSrc,
        alt: altText,
        preset: "glitter",
        intensity: 0.65,
        scale: 1.05,
        edgeSparkle: 0.8,
        frame: 3.5,
        glare: 0.5,
        foilColor: "#e2e6ec",
        width: "100%",
        radius: 18,
        tiltMax: 14,
        hoverScale: 1.04,
        idle: true,
        shadow: true,
        aspectRatio: 1,
        className: "fs-holo-card",
      });
    } else {
      this.elArtwork.classList.add("has-holo");
      this.holoCard.setImage(coverSrc, altText);
    }
  }

  setVisible(open) {
    this.mountEl.classList.toggle("hidden", !open);
    if (open) {
      this.mountEl.scrollLeft = 0;
      this.setMobilePlaylistOpen(false);
      this._ensureVisualizer();
      this.crystalBall?.setPaused(false);
      this.holoCard?.setPaused(false);
      this.syncAll();
      requestAnimationFrame(() => {
        this.crystalBall?.resize();
      });
      if (typeof window === "undefined" || window.innerWidth > 1024) {
        this._scrollActiveIntoView();
      }
    } else {
      this.setMobilePlaylistOpen(false);
      this.crystalBall?.setPaused(true);
      this.holoCard?.setPaused(true);
      this.pickMode = false;
      this.pickedIndices = [];
    }
  }

  syncAll() {
    this.syncTrackInfo();
    this.syncControls();
    this.syncTime();
    this.renderPlaylist();
  }

  syncTrackInfo() {
    const song = this.player.getCurrentSong();
    const ctx = this.player.contextMeta || {};

    if (!song) {
      this.elAmbientBg.style.backgroundImage = "";
      this._setArtworkCover("", "");
      this.elArtwork.classList.remove("is-playing");
      this.elTitle.textContent = "Chưa chọn bài hát";
      this.elArtist.textContent = "Chọn một bài hát để bắt đầu nghe";
      this.elBadges.innerHTML = "";
      this.elContextPill.textContent = "Đang phát nhạc";
      this._lastCoverKey = null;
      return;
    }

    const coverSrc = song.cover_url ? withMediaAuth(song.cover_url) : "";
    const coverKey = `${song.id}|${coverSrc}`;
    if (this._lastCoverKey !== coverKey) {
      this._lastCoverKey = coverKey;
      this.elAmbientBg.style.backgroundImage = coverSrc ? `url("${coverSrc.replace(/"/g, '\\"')}")` : "";
      this._setArtworkCover(coverSrc, song.title);
    }
    this.elArtwork.classList.toggle("is-playing", this.player.isPlaying);

    this.elTitle.textContent = song.title;
    this.elArtist.textContent = song.artist;

    const albumLabel = ctx.title || song.album_title || "Single";
    this.elContextPill.textContent =
      ctx.albumId || song.album_id ? `Album: ${albumLabel}` : `Danh sách: ${albumLabel}`;

    this.elBadges.innerHTML = `
      <span class="fs-meta-chip">${escapeHtml(albumLabel)}</span>
      ${song.file_format ? `<span class="fs-meta-chip">${escapeHtml(song.file_format)}</span>` : ""}
      <span class="fs-meta-chip">Bài ${this.player.currentIndex + 1} / ${this.player.queue.length}</span>
    `;
  }

  syncControls() {
    this.btnPlayPause.innerHTML = this.player.isPlaying ? ICONS.pause : ICONS.play;
    this.elArtwork.classList.toggle("is-playing", this.player.isPlaying);
    this.btnShuffle.classList.toggle("active", this.player.shuffle);
    this.btnRepeat.classList.toggle("active", this.player.repeatMode !== "off");
    const badge = this.player.repeatMode === "one" ? `<span class="repeat-badge">1</span>` : "";
    this.btnRepeat.innerHTML = `${ICONS.repeat}${badge}`;
    const titles = { off: "Lặp lại: Tắt", all: "Lặp lại: Tất cả", one: "Lặp lại: 1 bài" };
    this.btnRepeat.title = titles[this.player.repeatMode];
    this.volumeControl.setVolume(this.player.volume);
  }

  syncTime() {
    const current = this.player.audio.currentTime || 0;
    const song = this.player.getCurrentSong();
    const total =
      isFinite(this.player.audio.duration) && this.player.audio.duration > 0
        ? this.player.audio.duration
        : song?.duration || 0;
    this.elTimeCurrent.textContent = formatTime(current);
    this.elTimeTotal.textContent = formatTime(total);
    this.progressBar.setProgress(current, total);
  }

  renderPlaylist() {
    const queue = this.player.queue || [];
    const ctx = this.player.contextMeta || {};
    const currentIdx = this.player.currentIndex;

    const albumTitle = ctx.title || (queue[currentIdx]?.album_title) || "Danh sách đang phát";
    this.elAlbumHeading.textContent =
      ctx.albumId || queue[currentIdx]?.album_id ? `Album: ${albumTitle}` : albumTitle;
    this.elAlbumSub.textContent = `${queue.length} bài hát${ctx.artist ? ` · ${ctx.artist}` : ""}`;

    // Hien thi thanh cong cu che do chon thu tu 1-2-3
    this.elPickOrderBtn.classList.toggle("btn-primary", this.pickMode);
    this.elPickBar.classList.toggle("hidden", !this.pickMode);
    this.elPlaylistHint.classList.toggle("hidden", this.pickMode);
    if (this.pickMode) {
      this.elPickInfo.textContent = this.pickedIndices.length
        ? `Đã chọn ${this.pickedIndices.length}/${queue.length} bài — bấm tiếp hoặc nhấn Áp dụng`
        : "Bấm lần lượt vào các ô nhạc để đánh số 1, 2, 3...";
    }

    if (!queue.length) {
      this.elTrackList.innerHTML = `<div class="empty-state" style="margin:12px;">Chưa có bài hát nào trong danh sách phát.</div>`;
      return;
    }

    const totalCount = queue.length;
    const optionListHtml = (selectedPos) => {
      let opts = "";
      for (let i = 1; i <= totalCount; i += 1) {
        opts += `<option value="${i}"${i === selectedPos ? " selected" : ""}>${i}</option>`;
      }
      return opts;
    };

    this.elTrackList.innerHTML = queue
      .map((song, idx) => {
        const isActive = idx === currentIdx;
        const pickRank = this.pickedIndices.indexOf(idx);
        const isPicked = pickRank >= 0;
        const thumbHtml = song.cover_url
          ? `<img src="${escapeHtml(withMediaAuth(song.cover_url))}" alt="${escapeHtml(song.title)}" loading="lazy" />`
          : ICONS.music;

        const orderCellHtml = this.pickMode
          ? `
            <span class="fs-pick-badge${isPicked ? " picked" : ""}" title="Thứ tự phát">
              ${isPicked ? pickRank + 1 : "&bull;"}
            </span>
          `
          : `
            <div class="fs-order-box" title="Chọn số thứ tự phát (1 đến ${totalCount})">
              <select class="fs-order-select" data-order-select="${idx}" aria-label="Thứ tự phát của ${escapeHtml(song.title)}">
                ${optionListHtml(idx + 1)}
              </select>
            </div>
          `;

        const moveControlsHtml = this.pickMode
          ? ""
          : `
            <div class="fs-move-btns">
              <button type="button" class="fs-move-btn" data-move-up="${idx}" ${idx === 0 ? "disabled" : ""} title="Phát trước (lên vị trí ${idx})">
                ${ICONS.arrowUp}
              </button>
              <button type="button" class="fs-move-btn" data-move-down="${idx}" ${idx === totalCount - 1 ? "disabled" : ""} title="Phát sau (xuống vị trí ${idx + 2})">
                ${ICONS.arrowDown}
              </button>
            </div>
          `;

        return `
          <div
            class="fs-track-card${isActive ? " active" : ""}${this.pickMode ? " pick-mode" : ""}${isPicked ? " is-picked" : ""}"
            data-track-idx="${idx}"
            draggable="${this.pickMode ? "false" : "true"}"
          >
            ${orderCellHtml}
            <div class="fs-track-main" data-track-click="${idx}">
              <div class="fs-track-thumb">${thumbHtml}</div>
              <div class="fs-track-info">
                <div class="fs-track-title">
                  <span>${escapeHtml(song.title)}</span>
                  ${isActive ? `<span class="fs-now-tag">${this.player.isPlaying ? "Đang phát" : "Tạm dừng"}</span>` : ""}
                </div>
                <div class="fs-track-artist">${escapeHtml(song.artist)}</div>
              </div>
            </div>
            <div class="fs-track-right">
              ${moveControlsHtml}
              <span class="fs-track-dur">${formatTime(song.duration)}</span>
            </div>
          </div>
        `;
      })
      .join("");

    // Gan su kien tuong tac tren tung o nhac
    if (this.pickMode) {
      this.elTrackList.querySelectorAll(".fs-track-card").forEach((card) => {
        card.addEventListener("click", () => {
          const idx = Number(card.dataset.trackIdx);
          const pos = this.pickedIndices.indexOf(idx);
          if (pos >= 0) {
            this.pickedIndices.splice(pos, 1);
          } else {
            this.pickedIndices.push(idx);
          }
          this.renderPlaylist();
        });
      });
      return;
    }

    // 1) Click vao ten/anh bai hat -> phat ngay bai do
    this.elTrackList.querySelectorAll("[data-track-click]").forEach((el) => {
      el.addEventListener("click", () => {
        const idx = Number(el.dataset.trackClick);
        if (idx === this.player.currentIndex) {
          this.player.togglePlay();
        } else {
          this.player.jumpToIndex(idx);
        }
      });
    });

    // 2) Doi so thu tu truc tiep tren o nhac (dropdown 1..N)
    this.elTrackList.querySelectorAll("[data-order-select]").forEach((sel) => {
      sel.addEventListener("click", (e) => e.stopPropagation());
      sel.addEventListener("change", (e) => {
        e.stopPropagation();
        const fromIdx = Number(sel.dataset.orderSelect);
        const toIdx = Number(sel.value) - 1;
        const song = this.player.queue[fromIdx];
        this.player.moveQueueItem(fromIdx, toIdx);
        if (song && fromIdx !== toIdx) {
          showToast(`Đã chuyển "${song.title}" sang thứ tự #${toIdx + 1}`);
        }
      });
    });

    // 3) Nut mui ten len / xuong de dua bai phat truoc / phat sau
    this.elTrackList.querySelectorAll("[data-move-up]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const idx = Number(btn.dataset.moveUp);
        if (idx > 0) this.player.moveQueueItem(idx, idx - 1);
      });
    });

    this.elTrackList.querySelectorAll("[data-move-down]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const idx = Number(btn.dataset.moveDown);
        if (idx < this.player.queue.length - 1) this.player.moveQueueItem(idx, idx + 1);
      });
    });

    // 4) Keo tha (Drag & Drop) sap xep thu tu o nhac
    this.elTrackList.querySelectorAll(".fs-track-card").forEach((card) => {
      card.addEventListener("dragstart", (e) => {
        this.dragSourceIdx = Number(card.dataset.trackIdx);
        card.classList.add("dragging");
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", String(this.dragSourceIdx));
        }
      });

      card.addEventListener("dragover", (e) => {
        e.preventDefault();
        if (this.dragSourceIdx === null) return;
        card.classList.add("drag-target");
      });

      card.addEventListener("dragleave", () => {
        card.classList.remove("drag-target");
      });

      card.addEventListener("drop", (e) => {
        e.preventDefault();
        card.classList.remove("drag-target");
        const targetIdx = Number(card.dataset.trackIdx);
        if (this.dragSourceIdx !== null && this.dragSourceIdx !== targetIdx) {
          const movedSong = this.player.queue[this.dragSourceIdx];
          this.player.moveQueueItem(this.dragSourceIdx, targetIdx);
          if (movedSong) {
            showToast(`Đã xếp "${movedSong.title}" vào thứ tự #${targetIdx + 1}`);
          }
        }
        this.dragSourceIdx = null;
      });

      card.addEventListener("dragend", () => {
        card.classList.remove("dragging");
        this.dragSourceIdx = null;
        this.elTrackList.querySelectorAll(".drag-target").forEach((c) => c.classList.remove("drag-target"));
      });
    });
  }

  _scrollActiveIntoView() {
    const active = this.elTrackList?.querySelector(".fs-track-card.active");
    if (!active || !this.elTrackList) return;
    // Chi cuon doc ben trong container .fs-track-list (khong dung scrollIntoView de tranh lam lech khung fullscreen)
    const listTop = this.elTrackList.scrollTop;
    const listHeight = this.elTrackList.clientHeight;
    const itemTop = active.offsetTop - this.elTrackList.offsetTop;
    const itemHeight = active.offsetHeight;
    if (itemTop < listTop) {
      this.elTrackList.scrollTo({ top: Math.max(0, itemTop - 8), behavior: "smooth" });
    } else if (itemTop + itemHeight > listTop + listHeight) {
      this.elTrackList.scrollTo({
        top: Math.max(0, itemTop + itemHeight - listHeight + 8),
        behavior: "smooth",
      });
    }
  }
}
