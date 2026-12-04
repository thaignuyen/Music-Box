/**
 * File dieu phoi chinh (app.js) cua Local Playlist Music:
 * - Quan ly trang thai nguoi dung, danh sach album, bai hat, tim kiem va bo loc album.
 * - Dieu huong SPA bang URL hash (#home, #album/<id>, #admin) de KHONG lam ngat nhac khi chuyen trang.
 * - Ket noi cac component: AlbumCarousel, SongRow, MusicPlayer, FullscreenPlayer, LoginForm,
 *   AdminSidebar, AlbumForm, MusicUpload, MemberApproval, SongApproval, MemberUploadModal.
 */

import { api, authStorage, withMediaAuth } from "./api.js";
import { renderAlbumCarousel } from "./components/AlbumCarousel.js";
import { renderAdminSidebar } from "./components/AdminSidebar.js";
import { renderAlbumManager } from "./components/AlbumForm.js";
import { FullscreenPlayer } from "./components/FullscreenPlayer.js";
import { GreetingManager } from "./components/GreetingManager.js";
import { renderGreetingSettings } from "./components/GreetingSettings.js";
import { openLoginModal } from "./components/LoginForm.js";
import { renderMemberApproval } from "./components/MemberApproval.js";
import { openMemberUploadModal } from "./components/MemberUploadModal.js";
import { MusicPlayer } from "./components/MusicPlayer.js";
import { renderMusicManager } from "./components/MusicUpload.js";
import { renderSongApproval } from "./components/SongApproval.js";
import { createSongRow } from "./components/SongRow.js";
import { escapeHtml, formatBytes, ICONS, showToast } from "./utils.js";

// Trang thai trung tam cua ung dung
const state = {
  user: authStorage.getUser(),
  albums: [],
  songs: [],
  adminAlbums: [],
  adminSongs: [],
  selectedAlbumId: null,
  selectedAlbumDetail: null,
  searchQuery: "",
  adminOpen: false,
  adminCollapsed: false,
  adminTab: "music",
  adminPreviewSong: null,
  pendingBadges: {
    pendingMembers: 0,
    pendingSongs: 0,
  },
  greetingConfig: null,
};

let fullscreenPlayer = null;

// Khoi tao trinh phat nhac trung tam + dong bo voi trinh phat toan man hinh
const player = new MusicPlayer(document.getElementById("musicPlayerMount"), {
  onStateChange: () => {
    renderSongs();
    renderQueueDrawer();
    if (fullscreenPlayer && player.isFullscreenOpen) {
      fullscreenPlayer.syncAll();
    }
  },
  onTimeUpdate: () => {
    if (fullscreenPlayer && player.isFullscreenOpen) {
      fullscreenPlayer.syncTime();
    }
  },
  onFullscreenChange: (open) => {
    if (fullscreenPlayer) {
      fullscreenPlayer.setVisible(open);
    }
  },
  onToggleQueue: () => {
    const drawer = document.getElementById("queueDrawer");
    drawer.classList.toggle("hidden");
    renderQueueDrawer();
  },
});

fullscreenPlayer = new FullscreenPlayer(document.getElementById("fullscreenPlayerMount"), player);
const greetingManager = new GreetingManager(document.getElementById("greetingBanner"), player);

const isAdmin = () => Boolean(state.user && state.user.role === "admin");
const isApprovedMember = () =>
  Boolean(state.user && state.user.role === "user" && state.user.approval_status === "approved");

// ==========================================================
// 1. HEADER: NUT DANG NHAP / PROFILE USER & ADMIN / TAI NHAC
// ==========================================================

function renderAuthHeader() {
  const area = document.getElementById("authHeaderArea");
  area.innerHTML = "";

  // Neu chua dang nhap -> hien nut "Dang nhap" kem dropdown 2 lua chon (User / Admin)
  if (!state.user) {
    area.innerHTML = `
      <button type="button" class="btn" id="loginMenuBtn">
        ${ICONS.user}
        <span>Đăng nhập</span>
      </button>
      <div class="dropdown-menu hidden" id="loginDropdown">
        <button type="button" class="dropdown-item" id="loginUserOption">${ICONS.user}<span>Đăng nhập bằng User</span></button>
        <button type="button" class="dropdown-item" id="loginAdminOption">${ICONS.shield}<span>Đăng nhập bằng Admin</span></button>
      </div>
    `;

    const menu = area.querySelector("#loginDropdown");
    area.querySelector("#loginMenuBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      menu.classList.toggle("hidden");
    });
    area.querySelector("#loginUserOption").addEventListener("click", () => {
      menu.classList.add("hidden");
      openLoginModal("user", { onSuccess: handleAuthChanged });
    });
    area.querySelector("#loginAdminOption").addEventListener("click", () => {
      menu.classList.add("hidden");
      openLoginModal("admin", { onSuccess: handleAuthChanged });
    });
    return;
  }

  // Neu da dang nhap -> hien nut Admin Panel (Admin) hoac nut Tai nhac len (Thanh vien da duyet)
  area.innerHTML = `
    ${
      isAdmin()
        ? `<button type="button" class="btn" id="toggleAdminBtn">${ICONS.shield}<span>Admin Panel</span></button>`
        : isApprovedMember()
          ? `<button type="button" class="btn" id="openMemberUploadBtn">${ICONS.upload}<span>Tải nhạc lên</span></button>`
          : ""
    }
    <button type="button" class="btn" id="profileMenuBtn">
      ${isAdmin() ? ICONS.shield : ICONS.user}
      <span>${escapeHtml(state.user.username)}</span>
      <span class="role-badge">${escapeHtml(state.user.role)}</span>
    </button>
    <div class="dropdown-menu hidden" id="profileDropdown">
      <div class="dropdown-item" style="pointer-events:none; color:var(--text-secondary); font-size:12px;">
        ${escapeHtml(state.user.email)}
      </div>
      <div class="dropdown-divider"></div>
      <button type="button" class="dropdown-item danger" id="logoutBtn">Đăng xuất</button>
    </div>
  `;

  const toggleBtn = area.querySelector("#toggleAdminBtn");
  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      state.adminOpen = !state.adminOpen;
      if (state.adminOpen) state.adminCollapsed = false;
      window.location.hash = state.adminOpen ? "#admin" : "#home";
      syncAdminPanelVisibility();
    });
  }

  const memberUploadBtn = area.querySelector("#openMemberUploadBtn");
  if (memberUploadBtn) {
    memberUploadBtn.addEventListener("click", () => {
      openMemberUploadModal({
        albums: state.albums,
      });
    });
  }

  const profileMenu = area.querySelector("#profileDropdown");
  area.querySelector("#profileMenuBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    profileMenu.classList.toggle("hidden");
  });

  area.querySelector("#logoutBtn").addEventListener("click", async () => {
    const rt = authStorage.getRefreshToken();
    if (rt) {
      await api.logout(rt).catch(() => {});
    }
    authStorage.clear();
    state.user = null;
    state.adminOpen = false;
    state.adminCollapsed = false;
    window.location.hash = "#home";
    showToast("Đã đăng xuất");
    renderAuthHeader();
    syncAdminPanelVisibility();
    await loadLibrary();
  });
}

async function handleAuthChanged(user) {
  state.user = user;
  if (user.role === "admin") {
    state.adminOpen = true;
    state.adminCollapsed = false;
    window.location.hash = "#admin";
  }
  renderAuthHeader();
  syncAdminPanelVisibility();
  await loadLibrary();
}

// ==========================================================
// 2. TAI DU LIEU THU VIEN TU FASTAPI BACKEND (KHONG MOCK DATA)
// ==========================================================

async function loadLibrary() {
  try {
    const q = state.searchQuery.trim();

    if (q) {
      // Tim kiem dong thoi ca album va bai hat
      const res = await api.search(q);
      state.albums = res.albums || [];
      state.songs = res.songs || [];
      state.selectedAlbumDetail = null;
      renderSelectedAlbumBanner(null);
    } else if (state.selectedAlbumId !== null) {
      // Dang xem chi tiet 1 album cu the
      const [albumsRes, detailRes] = await Promise.all([
        api.listAlbums("", false),
        api.getAlbum(state.selectedAlbumId),
      ]);
      state.albums = albumsRes.albums || [];
      state.songs = detailRes.songs || [];
      state.selectedAlbumDetail = detailRes.album || null;
      renderSelectedAlbumBanner(detailRes.album);
    } else {
      // Trang chu: tai danh sach album public va bai hat public
      const [albumsRes, songsRes] = await Promise.all([
        api.listAlbums("", false),
        api.listSongs({ includePrivate: false }),
      ]);
      state.albums = albumsRes.albums || [];
      state.songs = songsRes.songs || [];
      state.selectedAlbumDetail = null;
      renderSelectedAlbumBanner(null);
    }

    renderAlbums();
    renderSongs();

    // Neu la Admin va dang mo Admin Panel -> tai them du lieu quan tri & bo dem cho duyet
    if (isAdmin() && state.adminOpen) {
      await loadAdminData();
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

async function refreshAdminBadges() {
  if (!isAdmin()) return;
  try {
    const stats = await api.adminStats();
    state.pendingBadges = {
      pendingMembers: Number(stats.users?.pending || 0),
      pendingSongs: Number(stats.songs?.pending || 0),
    };
    const sidebarMount = document.getElementById("adminSidebarMount");
    if (sidebarMount) {
      renderAdminSidebar(
        sidebarMount,
        state.adminTab,
        (tabId) => {
          state.adminTab = tabId;
          renderAdminPanelContent();
        },
        state.pendingBadges
      );
    }
  } catch {
    // Bo qua neu loi tam thoi
  }
}

async function refreshLibraryAndAdminBadgesOnly() {
  try {
    const q = state.searchQuery.trim();
    if (q) {
      const res = await api.search(q);
      state.albums = res.albums || [];
      state.songs = res.songs || [];
    } else if (state.selectedAlbumId !== null) {
      const [albumsRes, detailRes] = await Promise.all([
        api.listAlbums("", false),
        api.getAlbum(state.selectedAlbumId),
      ]);
      state.albums = albumsRes.albums || [];
      state.songs = detailRes.songs || [];
      state.selectedAlbumDetail = detailRes.album || null;
      renderSelectedAlbumBanner(detailRes.album);
    } else {
      const [albumsRes, songsRes] = await Promise.all([
        api.listAlbums("", false),
        api.listSongs({ includePrivate: false }),
      ]);
      state.albums = albumsRes.albums || [];
      state.songs = songsRes.songs || [];
    }
    renderAlbums();
    renderSongs();

    if (isAdmin()) {
      const [albRes, songRes] = await Promise.all([
        api.listAlbums("", true),
        api.listSongs({ includePrivate: true }),
      ]);
      state.adminAlbums = albRes.albums || [];
      state.adminSongs = songRes.songs || [];
      await refreshAdminBadges();
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

async function loadAdminData() {
  if (!isAdmin()) return;
  try {
    const [albRes, songRes, stats] = await Promise.all([
      api.listAlbums("", true),
      api.listSongs({ includePrivate: true }),
      api.adminStats(),
    ]);
    state.adminAlbums = albRes.albums || [];
    state.adminSongs = songRes.songs || [];
    state.pendingBadges = {
      pendingMembers: Number(stats.users?.pending || 0),
      pendingSongs: Number(stats.songs?.pending || 0),
    };
    renderAdminPanelContent();
  } catch (err) {
    showToast(err.message, true);
  }
}

// ==========================================================
// 3. PHAT NHAC KEM DANH SACH ALBUM DAY DU & TU DONG TOAN MAN HINH
// ==========================================================

async function playSongWithAlbumContext(song) {
  // Neu bai hat thuoc 1 album cu the -> nap tron danh sach bai hat cua album do vao cot ben phai
  if (song.album_id) {
    if (
      state.selectedAlbumDetail &&
      Number(state.selectedAlbumDetail.id) === Number(song.album_id) &&
      state.songs.length
    ) {
      player.playSongInContext(song, state.songs, {
        context: {
          albumId: state.selectedAlbumDetail.id,
          title: state.selectedAlbumDetail.title,
          artist: state.selectedAlbumDetail.artist,
        },
        autoFullscreen: true,
      });
      return;
    }

    try {
      const detail = await api.getAlbum(song.album_id);
      if (detail.songs && detail.songs.length) {
        const idx = detail.songs.findIndex((s) => Number(s.id) === Number(song.id));
        player.playList(detail.songs, idx >= 0 ? idx : 0, {
          context: {
            albumId: detail.album.id,
            title: detail.album.title,
            artist: detail.album.artist,
          },
          autoFullscreen: true,
        });
        return;
      }
    } catch {
      // Fallback sang danh sach hien tai neu khong tai duoc chi tiet album
    }
  }

  player.playSongInContext(song, state.songs, {
    context: {
      albumId: null,
      title: state.searchQuery.trim() ? `Kết quả: ${state.searchQuery.trim()}` : "Nhạc Đề Xuất",
      artist: "",
    },
    autoFullscreen: true,
  });
}

// ==========================================================
// 4. RENDER ALBUM CAROUSEL, BANNER & DANH SACH BAI HAT
// ==========================================================

function renderAlbums() {
  const mount = document.getElementById("albumCarouselMount");
  document.getElementById("albumCountLabel").textContent = state.albums.length
    ? `${state.albums.length} album`
    : "";

  renderAlbumCarousel(mount, state.albums, {
    selectedAlbumId: state.selectedAlbumId,
    onSelectAlbum: (album) => {
      if (Number(state.selectedAlbumId) === Number(album.id)) {
        state.selectedAlbumId = null;
        window.location.hash = "#home";
      } else {
        state.selectedAlbumId = album.id;
        window.location.hash = `#album/${album.id}`;
      }
      loadLibrary();
    },
    onPlayAlbum: async (album) => {
      try {
        const detail = await api.getAlbum(album.id);
        if (!detail.songs.length) {
          showToast(`Album "${album.title}" chưa có bài hát nào`);
          return;
        }
        player.playList(detail.songs, 0, {
          context: {
            albumId: detail.album.id,
            title: detail.album.title,
            artist: detail.album.artist,
          },
          autoFullscreen: true,
        });
      } catch (err) {
        showToast(err.message, true);
      }
    },
  });
}

function renderSelectedAlbumBanner(album) {
  const banner = document.getElementById("selectedAlbumBanner");
  const titleEl = document.getElementById("songSectionTitle");

  if (!album) {
    banner.classList.add("hidden");
    banner.innerHTML = "";
    titleEl.textContent = state.searchQuery.trim()
      ? `Kết quả tìm kiếm: "${state.searchQuery.trim()}"`
      : "Nhạc Đề Xuất";
    return;
  }

  titleEl.textContent = `Bài hát trong ${album.title}`;
  banner.classList.remove("hidden");
  banner.innerHTML = `
    <div class="album-banner-left">
      ${
        album.cover_url
          ? `<img class="album-banner-thumb" src="${escapeHtml(withMediaAuth(album.cover_url))}" alt="${escapeHtml(album.title)}" />`
          : `<div class="album-banner-thumb cover-placeholder">${ICONS.music}</div>`
      }
      <div>
        <div style="font-weight:600; font-size:15px;">${escapeHtml(album.title)} &mdash; ${escapeHtml(album.artist)}</div>
        <div class="album-banner-desc">${escapeHtml(album.description || `${album.song_count} bài hát`)}</div>
      </div>
    </div>
    <div style="display:flex; gap:8px;">
      <button type="button" class="btn btn-primary btn-sm" id="playSelectedAlbumBtn">Phát album</button>
      <button type="button" class="btn btn-sm" id="clearAlbumFilterBtn">Tất cả bài hát</button>
    </div>
  `;

  banner.querySelector("#playSelectedAlbumBtn").addEventListener("click", () => {
    if (!state.songs.length) {
      showToast("Album này chưa có bài hát nào");
      return;
    }
    player.playList(state.songs, 0, {
      context: {
        albumId: album.id,
        title: album.title,
        artist: album.artist,
      },
      autoFullscreen: true,
    });
  });
  banner.querySelector("#clearAlbumFilterBtn").addEventListener("click", () => {
    state.selectedAlbumId = null;
    window.location.hash = "#home";
    loadLibrary();
  });
}

function renderSongs() {
  const mount = document.getElementById("songListMount");
  document.getElementById("songCountLabel").textContent = state.songs.length
    ? `${state.songs.length} bài hát`
    : "";
  mount.innerHTML = "";

  if (!state.songs.length) {
    mount.innerHTML = `
      <div class="empty-state">
        <strong>Chưa có bài hát nào</strong>
        ${
          state.searchQuery.trim()
            ? "Không tìm thấy bài hát phù hợp với từ khóa."
            : "Kho nhạc hiện đang trống. Admin có thể tải nhạc lên từ Admin Panel."
        }
      </div>
    `;
    return;
  }

  const currentSong = player.getCurrentSong();
  state.songs.forEach((song) => {
    const row = createSongRow(song, {
      isActive: Boolean(currentSong && Number(currentSong.id) === Number(song.id)),
      isPlaying: player.isPlaying,
      isAdmin: isAdmin(),
      onPlay: (s) => playSongWithAlbumContext(s),
      onPlayNext: (s) => player.playNextInQueue(s),
      onAddToQueue: (s) => player.addToQueue(s),
      onOpenAlbum: (albumId) => {
        state.selectedAlbumId = albumId;
        window.location.hash = `#album/${albumId}`;
        loadLibrary();
      },
      onEditSong: (s) => openEditSongModal(s),
      onTogglePublic: async (s) => {
        try {
          await api.updateSong(s.id, { is_public: !s.is_public });
          showToast(s.is_public ? "Đã ẩn bài hát" : "Đã công khai bài hát");
          await loadLibrary();
        } catch (err) {
          showToast(err.message, true);
        }
      },
      onDeleteSong: async (s) => {
        if (!confirm(`Xóa vĩnh viễn bài hát "${s.title}"?`)) return;
        try {
          await api.deleteSong(s.id);
          showToast("Đã xóa bài hát");
          await loadLibrary();
        } catch (err) {
          showToast(err.message, true);
        }
      },
    });
    mount.appendChild(row);
  });
}

// ==========================================================
// 5. HANG DOI PHAT NHAC (QUEUE DRAWER)
// ==========================================================

function renderQueueDrawer() {
  const listMount = document.getElementById("queueListMount");
  if (!listMount) return;

  if (!player.queue.length) {
    listMount.innerHTML = `<div class="admin-item-sub" style="padding:12px;">Hàng đợi đang trống.</div>`;
    return;
  }

  listMount.innerHTML = player.queue
    .map(
      (s, idx) => `
      <button type="button" class="dropdown-item" data-queue-idx="${idx}" style="${
        idx === player.currentIndex ? "background:#222; font-weight:600;" : ""
      }">
        <span style="flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
          ${idx + 1}. ${escapeHtml(s.title)} &mdash; ${escapeHtml(s.artist)}
        </span>
      </button>
    `
    )
    .join("");

  listMount.querySelectorAll("[data-queue-idx]").forEach((btn) => {
    btn.addEventListener("click", () => player.jumpToIndex(Number(btn.dataset.queueIdx)));
  });
}

// ==========================================================
// 6. ADMIN PANEL (THU GON MUI TEN LEN + 6 TAB QUAN TRI)
// ==========================================================

function syncAdminCollapseUI() {
  const panel = document.getElementById("adminPanel");
  const collapseBtn = document.getElementById("collapseAdminPanelBtn");
  if (!panel || !collapseBtn) return;

  panel.classList.toggle("collapsed", state.adminCollapsed);
  collapseBtn.setAttribute("aria-expanded", String(!state.adminCollapsed));
  const label = state.adminCollapsed ? "Mở rộng Admin Panel" : "Thu gọn Admin Panel";
  collapseBtn.title = label;
  collapseBtn.setAttribute("aria-label", label);
}

function syncAdminPanelVisibility() {
  const panel = document.getElementById("adminPanel");
  if (isAdmin() && state.adminOpen) {
    panel.classList.remove("hidden");
    syncAdminCollapseUI();
    loadAdminData();
  } else {
    panel.classList.add("hidden");
  }
}

async function renderAdminPanelContent() {
  const sidebarMount = document.getElementById("adminSidebarMount");
  const contentMount = document.getElementById("adminContentMount");

  renderAdminSidebar(
    sidebarMount,
    state.adminTab,
    (tabId) => {
      state.adminTab = tabId;
      renderAdminPanelContent();
    },
    state.pendingBadges
  );

  if (state.adminTab === "music") {
    renderMusicManager(contentMount, {
      albums: state.adminAlbums,
      songs: state.adminSongs,
      previewSong: state.adminPreviewSong,
      onPreviewChange: (song) => {
        state.adminPreviewSong = song;
      },
      onChanged: () => loadLibrary(),
      onEditSongModal: openEditSongModal,
    });
    return;
  }

  if (state.adminTab === "albums") {
    renderAlbumManager(contentMount, state.adminAlbums, {
      onChanged: () => loadLibrary(),
    });
    return;
  }

  if (state.adminTab === "members") {
    renderMemberApproval(contentMount, {
      onChanged: () => refreshAdminBadges(),
    });
    return;
  }

  if (state.adminTab === "song_approvals") {
    renderSongApproval(contentMount, {
      onChanged: () => refreshLibraryAndAdminBadgesOnly(),
      onEditSongModal: openEditSongModal,
    });
    return;
  }

  // Tab Thong ke hoac Cai dat -> goi API /api/admin/stats
  try {
    const stats = await api.adminStats();
    state.pendingBadges = {
      pendingMembers: Number(stats.users?.pending || 0),
      pendingSongs: Number(stats.songs?.pending || 0),
    };
    renderAdminSidebar(
      sidebarMount,
      state.adminTab,
      (tabId) => {
        state.adminTab = tabId;
        renderAdminPanelContent();
      },
      state.pendingBadges
    );

    if (state.adminTab === "stats") {
      contentMount.innerHTML = `
        <div class="admin-section-block">
          <div class="admin-block-title">Tổng quan kho nhạc</div>
          <div class="stats-grid">
            <div class="stat-card">
              <div class="stat-value">${stats.albums.total}</div>
              <div class="stat-label">Album (${stats.albums.public} công khai)</div>
            </div>
            <div class="stat-card">
              <div class="stat-value">${stats.songs.total}</div>
              <div class="stat-label">Bài hát (${stats.songs.public} công khai)</div>
            </div>
            <div class="stat-card">
              <div class="stat-value">${stats.users.total}</div>
              <div class="stat-label">Tài khoản (${stats.users.pending || 0} chờ duyệt)</div>
            </div>
            <div class="stat-card">
              <div class="stat-value">${stats.songs.pending || 0}</div>
              <div class="stat-label">Nhạc upload chờ duyệt</div>
            </div>
          </div>
          <div class="admin-block-title">Hạn mức lưu trữ (${formatBytes(stats.storage.used_bytes)} / ${formatBytes(stats.storage.limit_bytes)} &mdash; ${stats.storage.used_percent}%)</div>
          <div class="upload-progress-bar">
            <div class="upload-progress-fill" style="width:${Math.min(100, stats.storage.used_percent)}%;"></div>
          </div>
        </div>
      `;
    } else {
      const greetingRes = await api.getGreeting().catch(() => ({ greeting: state.greetingConfig }));
      state.greetingConfig = greetingRes.greeting || state.greetingConfig;
      greetingManager.setConfig(state.greetingConfig);

      contentMount.innerHTML = `
        <div id="greetingSettingsMount"></div>
        <div class="admin-section-block">
          <div class="admin-block-title">Cấu hình hệ thống hiện tại</div>
          <div class="admin-item-list">
            <div class="admin-item">
              <div class="admin-item-info">
                <div class="admin-item-title">Kho lưu trữ (Storage)</div>
                <div class="admin-item-sub">${stats.storage.backend === "r2" ? "Cloudflare R2 (S3 API)" : "Local Storage (sẵn sàng chuyển sang R2 qua .env)"}</div>
              </div>
            </div>
            <div class="admin-item">
              <div class="admin-item-info">
                <div class="admin-item-title">Cơ sở dữ liệu (Database)</div>
                <div class="admin-item-sub">${stats.storage.db_backend === "d1" ? "Cloudflare D1 Database" : "SQLAlchemy (SQLite/PostgreSQL - hỗ trợ chuyển sang Cloudflare D1 qua .env)"}</div>
              </div>
            </div>
            <div class="admin-item">
              <div class="admin-item-info">
                <div class="admin-item-title">Giới hạn Upload</div>
                <div class="admin-item-sub">Nhạc tối đa ${stats.storage.max_audio_mb}MB/file &middot; Ảnh bìa tối đa ${stats.storage.max_image_mb}MB &middot; Tổng kho ${formatBytes(stats.storage.limit_bytes)}</div>
              </div>
            </div>
          </div>
        </div>
      `;

      renderGreetingSettings(contentMount.querySelector("#greetingSettingsMount"), {
        greeting: state.greetingConfig,
        onUpdated: (cfg) => {
          state.greetingConfig = cfg;
          greetingManager.setConfig(cfg);
        },
        onPreview: (cfg) => {
          greetingManager.playWelcome({
            isPreview: true,
            previewConfig: cfg,
            fromUserGesture: true,
          });
        },
      });
    }
  } catch (err) {
    contentMount.innerHTML = `<div class="form-error">${escapeHtml(err.message)}</div>`;
  }
}

/** Modal sua metadata bai hat (doi ten, nghe si, doi album, thoi luong, an/hien) */
function openEditSongModal(song) {
  const backdrop = document.getElementById("modalBackdrop");
  const card = document.getElementById("modalCard");

  const albumChoices = state.adminAlbums.length ? state.adminAlbums : state.albums;
  const optionsHtml = [
    `<option value="">-- Không thuộc album (Single) --</option>`,
    ...albumChoices.map(
      (a) =>
        `<option value="${a.id}" ${Number(song.album_id) === Number(a.id) ? "selected" : ""}>${escapeHtml(a.title)}</option>`
    ),
  ].join("");

  const close = () => {
    backdrop.classList.add("hidden");
    card.classList.remove("modal-card-wide");
    card.innerHTML = "";
  };

  card.classList.remove("modal-card-wide");
  card.innerHTML = `
    <div class="modal-header">
      <h3 class="modal-title">Sửa bài hát</h3>
      <button type="button" class="icon-btn" id="closeEditSongBtn">&times;</button>
    </div>
    <form id="editSongForm">
      <div class="form-group">
        <label class="form-label">Tên bài hát</label>
        <input class="form-input" name="title" required value="${escapeHtml(song.title)}" />
      </div>
      <div class="form-group">
        <label class="form-label">Nghệ sĩ</label>
        <input class="form-input" name="artist" required value="${escapeHtml(song.artist)}" />
      </div>
      <div class="form-group">
        <label class="form-label">Album</label>
        <select class="form-select" name="album_id">${optionsHtml}</select>
      </div>
      <div class="form-group">
        <label class="form-label">Thời lượng (giây)</label>
        <input class="form-input" name="duration" type="number" min="0" value="${song.duration}" />
      </div>
      <label class="checkbox-row">
        <input type="checkbox" name="is_public" ${song.is_public ? "checked" : ""} />
        <span>Công khai (Public)</span>
      </label>
      <button type="submit" class="btn btn-primary" style="width:100%; border-radius:8px;">Lưu thay đổi</button>
    </form>
  `;

  card.querySelector("#closeEditSongBtn").addEventListener("click", close);
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };

  card.querySelector("#editSongForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.target;
    const rawAlbum = form.album_id.value;
    try {
      await api.updateSong(song.id, {
        title: form.title.value.trim(),
        artist: form.artist.value.trim(),
        album_id: rawAlbum ? Number(rawAlbum) : null,
        clear_album: rawAlbum === "",
        duration: Number(form.duration.value) || 0,
        is_public: form.is_public.checked,
      });
      showToast("Đã cập nhật bài hát");
      close();
      await loadLibrary();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  backdrop.classList.remove("hidden");
}

// ==========================================================
// 7. KHOI TAO SU KIEN TOAN CUC & DIEU HUONG HASH ROUTING
// ==========================================================

function applyRouteFromHash() {
  const hash = window.location.hash || "#home";
  if (hash.startsWith("#album/")) {
    const id = Number(hash.replace("#album/", ""));
    state.selectedAlbumId = Number.isInteger(id) && id > 0 ? id : null;
  } else if (hash === "#admin" && isAdmin()) {
    state.adminOpen = true;
  } else {
    state.selectedAlbumId = null;
  }
  syncAdminPanelVisibility();
}

function triggerDesktopStartupGreeting(username) {
  const safeName = typeof username === "string" ? username.trim() : "";
  const invoke = () => {
    try {
      const bridge = window.pywebview && window.pywebview.api;
      if (bridge && typeof bridge.trigger_startup_greeting === "function") {
        bridge.trigger_startup_greeting(safeName);
        return true;
      }
    } catch {
      // Bo qua neu dang mo bang trinh duyet thong thuong (khong phai desktop app)
    }
    return false;
  };

  if (!invoke()) {
    window.addEventListener("pywebviewready", () => {
      invoke();
    }, { once: true });
  }
}

async function bootstrap() {
  // Xac minh lai phien dang nhap cu neu con Access Token hoac Refresh Token
  if (authStorage.getAccessToken() || authStorage.getRefreshToken()) {
    try {
      const me = await api.me();
      state.user = me.user;
      authStorage.saveSession({ user: me.user });
    } catch {
      authStorage.clear();
      state.user = null;
    }
  }

  // Gui ten user dang dang nhap cho ung dung desktop phat loi chao AI giong nu
  triggerDesktopStartupGreeting(state.user ? state.user.username : "");

  // Gan su kien tim kiem co debounce 250ms
  let searchTimer = null;
  document.getElementById("searchInput").addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => loadLibrary(), 250);
  });

  // Click logo -> quay ve trang chu ma khong dung trinh phat nhac
  document.getElementById("logoLink").addEventListener("click", (e) => {
    e.preventDefault();
    state.selectedAlbumId = null;
    state.searchQuery = "";
    document.getElementById("searchInput").value = "";
    window.location.hash = "#home";
    loadLibrary();
  });

  // Nut mui ten tro len tren -> thu gon / mo rong Admin Panel
  const collapseBtn = document.getElementById("collapseAdminPanelBtn");
  if (collapseBtn) {
    collapseBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      state.adminCollapsed = !state.adminCollapsed;
      syncAdminCollapseUI();
    });
  }

  // Click vao thanh tieu de Admin Panel khi dang thu gon -> mo rong lai nhanh chong
  const panelHeader = document.getElementById("adminPanelHeader");
  if (panelHeader) {
    panelHeader.addEventListener("click", (e) => {
      if (state.adminCollapsed && !e.target.closest("button")) {
        state.adminCollapsed = false;
        syncAdminCollapseUI();
      }
    });
  }

  // Dong Admin Panel & Queue Drawer
  document.getElementById("closeAdminPanelBtn").addEventListener("click", () => {
    state.adminOpen = false;
    state.adminCollapsed = false;
    if (window.location.hash === "#admin") window.location.hash = "#home";
    syncAdminPanelVisibility();
  });
  document.getElementById("closeQueueBtn").addEventListener("click", () => {
    document.getElementById("queueDrawer").classList.add("hidden");
  });

  // Dong moi dropdown khi click ra ngoai
  document.addEventListener("click", () => {
    document.querySelectorAll(".dropdown-menu").forEach((m) => m.classList.add("hidden"));
  });

  // Lang nghe thay doi URL hash (chuyen trang khong mat trang thai player)
  window.addEventListener("hashchange", () => {
    applyRouteFromHash();
    loadLibrary();
  });

  renderAuthHeader();
  applyRouteFromHash();
  await loadLibrary();

  // Tai cau hinh cau thoai chao va tu dong chao khi mo Local Playlist Music (Web & Desktop App)
  try {
    const gRes = await api.getGreeting();
    state.greetingConfig = gRes.greeting || null;
    greetingManager.setConfig(state.greetingConfig);
    if (state.greetingConfig) {
      greetingManager.playWelcome({
        isStartup: true,
        username: state.user?.username || "",
      });
    }
  } catch {
    // Bo qua neu khong tai duoc cau hinh loi chao
  }
}

bootstrap();
