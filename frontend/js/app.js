/**
 * File dieu phoi chinh (app.js) cua Local Playlist Music:
 * - Quan ly trang thai nguoi dung, danh sach album, bai hat, tim kiem va bo loc album.
 * - Dieu huong SPA bang URL hash (#home, #album/<id>, #admin) de KHONG lam ngat nhac khi chuyen trang.
 * - Ket noi cac component: AlbumCarousel, SongRow, MusicPlayer, FullscreenPlayer, LoginForm,
 *   AdminSidebar, AlbumForm, MusicUpload, MemberApproval, SongApproval, MemberUploadModal.
 */

import { api, authStorage, tryRefreshToken, withMediaAuth } from "./api.js";
import { renderAlbumCarousel } from "./components/AlbumCarousel.js?v=2";
import { renderAdminSidebar } from "./components/AdminSidebar.js";
import { renderAlbumManager } from "./components/AlbumForm.js";
import { FullscreenPlayer } from "./components/FullscreenPlayer.js?v=2";
import { GreetingManager } from "./components/GreetingManager.js";
import { renderGreetingSettings } from "./components/GreetingSettings.js";
import { openLoginModal } from "./components/LoginForm.js";
import { renderMemberApproval } from "./components/MemberApproval.js";
import { openMemberUploadModal } from "./components/MemberUploadModal.js";
import { MusicPlayer } from "./components/MusicPlayer.js?v=5";
import { renderMusicManager } from "./components/MusicUpload.js?v=2";
import { renderBackgroundPlaybackSetting } from "./components/PlaybackSettings.js";
import { renderSongApproval } from "./components/SongApproval.js";
import { createSongRow } from "./components/SongRow.js";
import { showStartupSplash } from "./components/SplashScreen.js";
import { escapeHtml, formatBytes, ICONS, showToast } from "./utils.js";

// Hien thi man hinh logo "Music Box" kem hieu ung NeonLogo & lam mo nen ngay khi mo trang (tat sau 1s)
showStartupSplash(document.getElementById("startupSplash"));

const MAX_RECENT_SONGS = 3;

// Trang thai trung tam cua ung dung
const state = {
  user: authStorage.getUser(),
  albums: [],
  songs: [],
  libraryLoaded: false,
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
    quotaAlerts: 0,
  },
  monthlyAlertToastShown: false,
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

function openSettingsModal() {
  const backdrop = document.getElementById("modalBackdrop");
  const card = document.getElementById("modalCard");
  if (!backdrop || !card) return;

  card.classList.remove("modal-card-wide");
  card.innerHTML = `
    <div class="modal-header">
      <h3 class="modal-title">Cài đặt</h3>
      <button type="button" class="icon-btn" id="closeSettingsModalBtn" aria-label="Đóng cài đặt">&times;</button>
    </div>
    <div id="userPlaybackSettingsMount"></div>
  `;

  renderBackgroundPlaybackSetting(card.querySelector("#userPlaybackSettingsMount"), {
    enabled: player.getBackgroundPlayback(),
    onToggle: (enabled) => {
      player.setBackgroundPlayback(enabled);
      const adminPlaybackMount = document.getElementById("playbackSettingsMount");
      if (adminPlaybackMount) {
        renderBackgroundPlaybackSetting(adminPlaybackMount, {
          enabled,
          onToggle: (next) => player.setBackgroundPlayback(next),
        });
      }
    },
  });

  card.querySelector("#closeSettingsModalBtn").addEventListener("click", () => {
    backdrop.classList.add("hidden");
  });
  backdrop.classList.remove("hidden");
}

function renderAuthHeader() {
  const area = document.getElementById("authHeaderArea");
  area.innerHTML = "";

  // Neu chua dang nhap -> hien nut "Cai dat" + nut "Dang nhap" kem dropdown 2 lua chon (User / Admin)
  if (!state.user) {
    area.innerHTML = `
      <button type="button" class="btn" id="openSettingsBtn" title="Cài đặt" aria-label="Cài đặt">
        ${ICONS.settings}
        <span>Cài đặt</span>
      </button>
      <button type="button" class="btn" id="loginMenuBtn">
        ${ICONS.user}
        <span>Đăng nhập</span>
      </button>
      <div class="dropdown-menu hidden" id="loginDropdown">
        <button type="button" class="dropdown-item" id="loginUserOption">${ICONS.user}<span>Đăng nhập bằng User</span></button>
        <button type="button" class="dropdown-item" id="loginAdminOption">${ICONS.shield}<span>Đăng nhập bằng Admin</span></button>
      </div>
    `;

    area.querySelector("#openSettingsBtn").addEventListener("click", openSettingsModal);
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

  // Neu da dang nhap -> hien nut Cai dat + Admin Panel (Admin) hoac Tai nhac len (Thanh vien da duyet)
  area.innerHTML = `
    <button type="button" class="btn" id="openSettingsBtn" title="Cài đặt" aria-label="Cài đặt">
      ${ICONS.settings}
      <span>Cài đặt</span>
    </button>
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

  area.querySelector("#openSettingsBtn").addEventListener("click", openSettingsModal);

  const toggleBtn = area.querySelector("#toggleAdminBtn");
  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      if (state.adminOpen && state.adminCollapsed) {
        state.adminCollapsed = false;
        syncAdminCollapseUI();
        return;
      }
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
    await api.logout().catch(() => {});
    authStorage.clear();
    state.user = null;
    state.adminOpen = false;
    state.adminCollapsed = false;
    state.pendingBadges = { pendingMembers: 0, pendingSongs: 0 };
    syncAdminCollapsedBadge();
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
    } else if (state.selectedAlbumId !== null) {
      // Dang xem chi tiet 1 album cu the
      const [albumsRes, detailRes] = await Promise.all([
        api.listAlbums("", false),
        api.getAlbum(state.selectedAlbumId),
      ]);
      state.albums = albumsRes.albums || [];
      state.songs = detailRes.songs || [];
      state.selectedAlbumDetail = detailRes.album || null;
    } else {
      // Trang chu: tai danh sach album public va bai hat public
      const [albumsRes, songsRes] = await Promise.all([
        api.listAlbums("", false),
        api.listSongs({ includePrivate: false }),
      ]);
      state.albums = albumsRes.albums || [];
      state.songs = songsRes.songs || [];
      state.selectedAlbumDetail = null;
    }

    state.libraryLoaded = true;
    player.syncSongs(state.songs);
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
      quotaAlerts: Number(stats.cloudflare_usage?.monthly_alerts?.length || 0),
    };
    syncAdminCollapsedBadge();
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
      state.selectedAlbumDetail = null;
    } else if (state.selectedAlbumId !== null) {
      const [albumsRes, detailRes] = await Promise.all([
        api.listAlbums("", false),
        api.getAlbum(state.selectedAlbumId),
      ]);
      state.albums = albumsRes.albums || [];
      state.songs = detailRes.songs || [];
      state.selectedAlbumDetail = detailRes.album || null;
    } else {
      const [albumsRes, songsRes] = await Promise.all([
        api.listAlbums("", false),
        api.listSongs({ includePrivate: false }),
      ]);
      state.albums = albumsRes.albums || [];
      state.songs = songsRes.songs || [];
      state.selectedAlbumDetail = null;
    }
    state.libraryLoaded = true;
    player.syncSongs(state.songs);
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
    player.syncSongs(state.adminSongs);
    state.pendingBadges = {
      pendingMembers: Number(stats.users?.pending || 0),
      pendingSongs: Number(stats.songs?.pending || 0),
      quotaAlerts: Number(stats.cloudflare_usage?.monthly_alerts?.length || 0),
    };
    if (stats.cloudflare_usage?.monthly_alert_active && !state.monthlyAlertToastShown) {
      state.monthlyAlertToastShown = true;
      showToast(
        `CẢNH BÁO THÁNG ${stats.cloudflare_usage.month}: Có chỉ số R2/Workers chạm >= 90% ngưỡng tính phí! Hãy mở tab Thống kê.`,
        true
      );
    }
    syncAdminCollapsedBadge();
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
        player.playSongInContext(song, detail.songs, {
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

  player.playSongInContext(song, getDisplayedSongs(), {
    context: {
      albumId: null,
      title: state.searchQuery.trim() ? `Kết quả: ${state.searchQuery.trim()}` : "Nghe Gần Đây",
      artist: "",
    },
    autoFullscreen: true,
  });
}

// ==========================================================
// 4. RENDER ALBUM CAROUSEL & DANH SACH BAI HAT
// ==========================================================

function isHomeRecentView() {
  return !state.searchQuery.trim() && state.selectedAlbumId === null;
}

function getRecentSongsForDisplay(limit = MAX_RECENT_SONGS) {
  if (!state.libraryLoaded) return [];
  const songById = new Map(state.songs.map((s) => [Number(s.id), s]));
  const result = [];
  const seen = new Set();

  for (const item of player.getRecentSongs(null)) {
    const id = Number(item?.id);
    if (!Number.isFinite(id) || seen.has(id)) continue;
    const fresh = songById.get(id);
    if (!fresh) continue;
    seen.add(id);
    result.push(fresh);
    if (result.length >= limit) break;
  }

  return result;
}

function getDisplayedSongs() {
  if (isHomeRecentView()) {
    return getRecentSongsForDisplay(MAX_RECENT_SONGS);
  }
  return state.songs;
}

function updateSongSectionTitle() {
  const titleEl = document.getElementById("songSectionTitle");
  if (!titleEl) return;

  if (state.searchQuery.trim()) {
    titleEl.textContent = `Kết quả tìm kiếm: "${state.searchQuery.trim()}"`;
  } else if (state.selectedAlbumDetail) {
    titleEl.textContent = `Bài hát trong ${state.selectedAlbumDetail.title}`;
  } else {
    titleEl.textContent = "Nghe Gần Đây";
  }
}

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

function renderSongs() {
  updateSongSectionTitle();

  const mount = document.getElementById("songListMount");
  const displayedSongs = getDisplayedSongs();
  document.getElementById("songCountLabel").textContent = displayedSongs.length
    ? `${displayedSongs.length} bài hát`
    : "";
  mount.innerHTML = "";

  if (!displayedSongs.length) {
    if (state.searchQuery.trim()) {
      mount.innerHTML = `
        <div class="empty-state">
          <strong>Chưa có bài hát nào</strong>
          Không tìm thấy bài hát phù hợp với từ khóa.
        </div>
      `;
    } else if (state.selectedAlbumDetail) {
      mount.innerHTML = `
        <div class="empty-state">
          <strong>Album chưa có bài hát nào</strong>
          Admin có thể tải nhạc vào album này từ Admin Panel.
        </div>
      `;
    } else {
      mount.innerHTML = `
        <div class="empty-state">
          <strong>Chưa có bài hát nào nghe gần đây</strong>
          Hãy chọn một album hoặc phát một bài hát để hiển thị 3 bản nhạc đã nghe gần nhất tại đây.
        </div>
      `;
    }
    return;
  }

  const currentSong = player.getCurrentSong();
  displayedSongs.forEach((song) => {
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
          player.removeRecentSong(s.id);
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
// 6. ADMIN PANEL (LEP VAO GOC PHAI MAN HINH + 6 TAB QUAN TRI)
// ==========================================================

function syncAdminCollapsedBadge() {
  const badge = document.getElementById("adminCollapsedBadge");
  if (!badge) return;
  const totalPending =
    Number(state.pendingBadges.pendingMembers || 0) +
    Number(state.pendingBadges.pendingSongs || 0) +
    Number(state.pendingBadges.quotaAlerts || 0);
  if (totalPending > 0) {
    badge.textContent = totalPending > 99 ? "99+" : String(totalPending);
    badge.classList.remove("hidden");
    badge.setAttribute("aria-label", `${totalPending} mục chờ duyệt`);
  } else {
    badge.textContent = "";
    badge.classList.add("hidden");
  }
}

function syncAdminCollapseUI() {
  const panel = document.getElementById("adminPanel");
  const panelHeader = document.getElementById("adminPanelHeader");
  const collapseBtn = document.getElementById("collapseAdminPanelBtn");
  if (!panel || !collapseBtn) return;

  panel.classList.toggle("collapsed", state.adminCollapsed);
  collapseBtn.setAttribute("aria-expanded", String(!state.adminCollapsed));
  const label = state.adminCollapsed ? "Mở rộng Admin Panel" : "Thu gọn vào góc phải";
  collapseBtn.title = label;
  collapseBtn.setAttribute("aria-label", label);
  if (panelHeader) {
    panelHeader.title = state.adminCollapsed ? "Mở rộng Admin Panel" : "";
  }
  syncAdminCollapsedBadge();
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
      quotaAlerts: Number(stats.cloudflare_usage?.monthly_alerts?.length || 0),
    };
    syncAdminCollapsedBadge();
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
      const cf = stats.cloudflare_usage || null;
      const fmtNum = (n) => Number(n || 0).toLocaleString("vi-VN");
      const barColorClass = (pct) => (pct >= 90 ? "quota-fill-danger" : pct >= 75 ? "quota-fill-warn" : "quota-fill-ok");

      const cfMonitorHtml = cf
        ? (() => {
            const monthlyAlerts = Array.isArray(cf.monthly_alerts) ? cf.monthly_alerts : [];
            const hasMonthlyAlert = Boolean(cf.monthly_alert_active || monthlyAlerts.length > 0);
            const warnThreshold = Number(cf.warning_threshold_percent || 90);

            const badgeClass =
              cf.guard_status === "blocked"
                ? "quota-badge-danger"
                : cf.guard_status === "warning" || hasMonthlyAlert
                  ? "quota-badge-warn"
                  : "quota-badge-ok";
            const badgeText =
              cf.guard_status === "blocked"
                ? "ĐÃ TỰ NGẮT BẢO VỆ 0đ"
                : hasMonthlyAlert || cf.guard_status === "warning"
                  ? `LỆNH CẢNH BÁO THÁNG ${cf.month || ""} (>= ${warnThreshold}%)`
                  : "AN TOÀN — 0đ";

            const storagePct = Math.min(100, Number(cf.r2_storage?.used_percent_of_cap || 0));
            const readFreePct = Math.min(100, Number(cf.r2_class_b_month?.used_percent_of_free_tier || 0));
            const writeFreePct = Math.min(100, Number(cf.r2_class_a_month?.used_percent_of_free_tier || 0));
            const dailyFreePct = Math.min(
              100,
              Number(
                cf.worker_requests_today?.used_percent_of_free_tier ??
                  cf.worker_requests_today?.used_percent_of_cap ??
                  0
              )
            );

            const monthlyAlertBannerHtml = hasMonthlyAlert
              ? `
                <div class="quota-monthly-alert">
                  <div class="quota-monthly-alert-head">
                    <strong>LỆNH CẢNH BÁO BẮT BUỘC THÁNG ${escapeHtml(cf.month || "")} — CHẠM NGƯỠNG ${warnThreshold}% TÍNH PHÍ</strong>
                    <span>Duy trì cảnh báo suốt tháng ${escapeHtml(cf.month || "")}</span>
                  </div>
                  ${monthlyAlerts
                    .map(
                      (a) =>
                        `<div class="quota-monthly-alert-item">&bull; ${escapeHtml(a.message)} <em>(Đỉnh: ${Number(a.peak_percent || 0)}%)</em></div>`
                    )
                    .join("")}
                </div>
              `
              : "";

            const blockedHtml =
              Array.isArray(cf.blocked_reasons) && cf.blocked_reasons.length
                ? `<div class="quota-alert">${cf.blocked_reasons.map((r) => `<div>&bull; ${escapeHtml(r)}</div>`).join("")}</div>`
                : "";

            return `
              <div class="admin-section-block quota-monitor-block">
                <div class="quota-header">
                  <div>
                    <div class="admin-block-title" style="margin-bottom:2px;">Thống Kê R2 Object Storage &amp; Giám Sát Hạn Mức 0đ</div>
                    <div class="admin-item-sub">Chu kỳ tháng UTC: <strong>${escapeHtml(cf.month || "")}</strong> &middot; Hôm nay: ${escapeHtml(cf.day || "")} &middot; Cảnh báo bắt buộc: <strong>&ge; ${warnThreshold}%</strong></div>
                  </div>
                  <span class="quota-badge ${badgeClass}">${badgeText}</span>
                </div>
                ${monthlyAlertBannerHtml}
                ${blockedHtml}

                <div class="quota-list">
                  <div class="quota-row">
                    <div class="quota-row-head">
                      <span>Dung lượng R2 Object Storage (tải tối thiểu 8 GB / Free Tier 10 GB)</span>
                      <strong>${formatBytes(cf.r2_storage.used_bytes)} / ${formatBytes(cf.r2_storage.hard_cap_bytes)} (${cf.r2_storage.used_percent_of_cap}% trần &middot; ${cf.r2_storage.used_percent_of_free_tier}% Free)</strong>
                    </div>
                    <div class="upload-progress-bar quota-bar-marked">
                      <div class="upload-progress-fill ${barColorClass(storagePct)}" style="width:${storagePct}%;"></div>
                      <span class="quota-threshold-mark" style="left:${warnThreshold}%;" title="Ngưỡng đặt lệnh cảnh báo tháng (${warnThreshold}%)"></span>
                    </div>
                  </div>

                  <div class="quota-row">
                    <div class="quota-row-head">
                      <span>Lượt đọc tháng này — R2 Class B (Free: ${fmtNum(cf.r2_class_b_month.free_tier)} req)</span>
                      <strong>${fmtNum(cf.r2_class_b_month.used)} / ${fmtNum(cf.r2_class_b_month.free_tier)} (${cf.r2_class_b_month.used_percent_of_free_tier}% Free)</strong>
                    </div>
                    <div class="upload-progress-bar quota-bar-marked">
                      <div class="upload-progress-fill ${barColorClass(readFreePct)}" style="width:${readFreePct}%;"></div>
                      <span class="quota-threshold-mark" style="left:${warnThreshold}%;" title="Ngưỡng đặt lệnh cảnh báo tháng (${warnThreshold}%)"></span>
                    </div>
                  </div>

                  <div class="quota-row">
                    <div class="quota-row-head">
                      <span>Lượt ghi tháng này — R2 Class A (Free: ${fmtNum(cf.r2_class_a_month.free_tier)} req)</span>
                      <strong>${fmtNum(cf.r2_class_a_month.used)} / ${fmtNum(cf.r2_class_a_month.free_tier)} (${cf.r2_class_a_month.used_percent_of_free_tier}% Free)</strong>
                    </div>
                    <div class="upload-progress-bar quota-bar-marked">
                      <div class="upload-progress-fill ${barColorClass(writeFreePct)}" style="width:${writeFreePct}%;"></div>
                      <span class="quota-threshold-mark" style="left:${warnThreshold}%;" title="Ngưỡng đặt lệnh cảnh báo tháng (${warnThreshold}%)"></span>
                    </div>
                  </div>

                  <div class="quota-row">
                    <div class="quota-row-head">
                      <span>Request API hôm nay (Workers Free: ${fmtNum(cf.worker_requests_today.free_tier)}/ngày)</span>
                      <strong>${fmtNum(cf.worker_requests_today.used)} / ${fmtNum(cf.worker_requests_today.free_tier)} (${dailyFreePct}% Free)</strong>
                    </div>
                    <div class="upload-progress-bar quota-bar-marked">
                      <div class="upload-progress-fill ${barColorClass(dailyFreePct)}" style="width:${dailyFreePct}%;"></div>
                      <span class="quota-threshold-mark" style="left:${warnThreshold}%;" title="Ngưỡng đặt lệnh cảnh báo tháng (${warnThreshold}%)"></span>
                    </div>
                  </div>

                  <div class="quota-summary-grid">
                    <div class="quota-mini-stat">
                      <div class="quota-mini-label">Tổng request API tháng này</div>
                      <div class="quota-mini-val">${fmtNum(cf.worker_requests_month)} req</div>
                    </div>
                    <div class="quota-mini-stat">
                      <div class="quota-mini-label">Băng thông tải ra (R2 Egress)</div>
                      <div class="quota-mini-val">${formatBytes(cf.r2_egress_month_bytes)} <span class="quota-free-tag">0đ</span></div>
                    </div>
                  </div>
                </div>
                <div class="admin-item-sub" style="margin-top:8px; white-space:normal;">
                  Quy tắc bắt buộc: Cho phép tải tối thiểu <strong>8 GB</strong>. Nếu bất kỳ điều kiện tính phí nào chạm <strong>&ge; ${warnThreshold}%</strong>, hệ thống tự động đặt <strong>lệnh cảnh báo duy trì suốt tháng ${escapeHtml(cf.month || "")}</strong> và buộc dừng trước ngưỡng phát sinh chi phí 0đ.
                </div>
              </div>
            `;
          })()
        : "";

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
        ${cfMonitorHtml}
      `;
    } else {
      const greetingRes = await api.getGreeting().catch(() => ({ greeting: state.greetingConfig }));
      state.greetingConfig = greetingRes.greeting || state.greetingConfig;
      greetingManager.setConfig(state.greetingConfig);

      contentMount.innerHTML = `
        <div id="playbackSettingsMount"></div>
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

      renderBackgroundPlaybackSetting(contentMount.querySelector("#playbackSettingsMount"), {
        enabled: player.getBackgroundPlayback(),
        onToggle: (enabled) => {
          player.setBackgroundPlayback(enabled);
        },
      });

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

/** Modal sua metadata bai hat (doi ten, nghe si, doi album, thoi luong, anh PNG rieng, an/hien) */
function openEditSongModal(song) {
  const backdrop = document.getElementById("modalBackdrop");
  const card = document.getElementById("modalCard");
  const MAX_PNG_BYTES = 5 * 1024 * 1024;

  const albumChoices = state.adminAlbums.length ? state.adminAlbums : state.albums;
  const optionsHtml = [
    `<option value="">-- Không thuộc album (Single) --</option>`,
    ...albumChoices.map(
      (a) =>
        `<option value="${a.id}" ${Number(song.album_id) === Number(a.id) ? "selected" : ""}>${escapeHtml(a.title)}</option>`
    ),
  ].join("");

  let selectedPngFile = null;
  let previewBlobUrl = "";
  let removeExistingPng = false;
  const existingCustomUrl = song.has_custom_cover && song.song_cover_url ? withMediaAuth(song.song_cover_url) : "";

  const close = () => {
    if (previewBlobUrl) {
      URL.revokeObjectURL(previewBlobUrl);
      previewBlobUrl = "";
    }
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
        <label class="form-label">Ảnh PNG cho bản nhạc</label>
        <div class="dropzone" id="editSongPngDropzone">
          <input type="file" id="editSongPngInput" accept=".png,image/png" class="hidden" />
          <div class="dropzone-main" id="editSongPngMain"></div>
          <div class="dropzone-sub" id="editSongPngSub"></div>
          <div id="editSongPngPreviewWrap" class="hidden">
            <img class="cover-preview-img" id="editSongPngPreviewImg" alt="Ảnh PNG của bản nhạc" />
            <button type="button" class="btn btn-sm dropzone-clear-btn" id="editSongPngClearBtn"></button>
          </div>
        </div>
      </div>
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
      <div class="upload-progress hidden" id="editSongPngProgress">
        <div class="upload-progress-bar"><div class="upload-progress-fill" id="editSongPngProgressFill"></div></div>
        <div class="upload-progress-text" id="editSongPngProgressText">0%</div>
      </div>
      <button type="submit" id="editSongSubmitBtn" class="btn btn-primary" style="width:100%; border-radius:8px;">Lưu thay đổi</button>
    </form>
  `;

  const dropzone = card.querySelector("#editSongPngDropzone");
  const fileInput = card.querySelector("#editSongPngInput");
  const dropMain = card.querySelector("#editSongPngMain");
  const dropSub = card.querySelector("#editSongPngSub");
  const previewWrap = card.querySelector("#editSongPngPreviewWrap");
  const previewImg = card.querySelector("#editSongPngPreviewImg");
  const clearBtn = card.querySelector("#editSongPngClearBtn");
  const submitBtn = card.querySelector("#editSongSubmitBtn");

  const syncPngUI = () => {
    if (selectedPngFile && previewBlobUrl) {
      dropMain.textContent = selectedPngFile.name;
      dropSub.textContent = `Ảnh PNG mới · ${formatBytes(selectedPngFile.size)}`;
      previewImg.src = previewBlobUrl;
      clearBtn.textContent = "Bỏ chọn ảnh mới";
      clearBtn.classList.remove("btn-danger");
      previewWrap.classList.remove("hidden");
    } else if (!removeExistingPng && existingCustomUrl) {
      dropMain.textContent = "Đang dùng ảnh PNG riêng (click hoặc kéo thả để thay)";
      dropSub.textContent = "Chỉ hỗ trợ định dạng PNG ≤ 5MB";
      previewImg.src = existingCustomUrl;
      clearBtn.textContent = "Xóa ảnh PNG riêng";
      clearBtn.classList.add("btn-danger");
      previewWrap.classList.remove("hidden");
    } else {
      dropMain.textContent = "Kéo thả ảnh PNG cho bản nhạc vào đây";
      dropSub.textContent = removeExistingPng
        ? "Sẽ xóa ảnh PNG riêng khi lưu (quay về ảnh album nếu có)"
        : "hoặc click để chọn (chỉ hỗ trợ PNG ≤ 5MB)";
      previewImg.removeAttribute("src");
      previewWrap.classList.add("hidden");
    }
  };

  const pickPng = (file) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".png")) {
      showToast("Chỉ hỗ trợ ảnh định dạng PNG (.png)", true);
      return;
    }
    if (file.size > MAX_PNG_BYTES) {
      showToast("Ảnh PNG vượt quá giới hạn 5MB", true);
      return;
    }
    if (previewBlobUrl) URL.revokeObjectURL(previewBlobUrl);
    selectedPngFile = file;
    previewBlobUrl = URL.createObjectURL(file);
    removeExistingPng = false;
    syncPngUI();
  };

  dropzone.addEventListener("click", (e) => {
    if (e.target.closest("#editSongPngClearBtn")) return;
    fileInput.click();
  });
  fileInput.addEventListener("change", () => {
    pickPng(fileInput.files[0]);
    fileInput.value = "";
  });
  clearBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (selectedPngFile) {
      selectedPngFile = null;
      if (previewBlobUrl) {
        URL.revokeObjectURL(previewBlobUrl);
        previewBlobUrl = "";
      }
    } else if (existingCustomUrl) {
      removeExistingPng = true;
    }
    syncPngUI();
  });
  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("drag-over");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("drag-over"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("drag-over");
    pickPng(e.dataTransfer.files[0]);
  });

  syncPngUI();

  card.querySelector("#closeEditSongBtn").addEventListener("click", close);
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };

  card.querySelector("#editSongForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.target;
    const rawAlbum = form.album_id.value;
    const progressWrap = card.querySelector("#editSongPngProgress");
    const progressFill = card.querySelector("#editSongPngProgressFill");
    const progressText = card.querySelector("#editSongPngProgressText");

    submitBtn.disabled = true;
    submitBtn.textContent = "Đang lưu...";

    try {
      let updatedRes = await api.updateSong(song.id, {
        title: form.title.value.trim(),
        artist: form.artist.value.trim(),
        album_id: rawAlbum ? Number(rawAlbum) : null,
        clear_album: rawAlbum === "",
        duration: Number(form.duration.value) || 0,
        is_public: form.is_public.checked,
      });

      if (selectedPngFile) {
        progressWrap.classList.remove("hidden");
        updatedRes = await api.uploadSongCover(song.id, selectedPngFile, (pct) => {
          progressFill.style.width = `${pct}%`;
          progressText.textContent = `Đang tải ảnh PNG: ${pct}%`;
        });
      } else if (removeExistingPng && song.has_custom_cover) {
        updatedRes = await api.deleteSongCover(song.id);
      }

      if (updatedRes?.song) {
        player.syncSongs([updatedRes.song]);
      }
      showToast("Đã cập nhật bài hát");
      close();
      await loadLibrary();
    } catch (err) {
      showToast(err.message, true);
      progressWrap.classList.add("hidden");
      submitBtn.disabled = false;
      submitBtn.textContent = "Lưu thay đổi";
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
  // Tu dong phuc hoi phien dang nhap qua HttpOnly cookie (nho thiet bi, khong can dang nhap lai)
  try {
    const sess = await api.session();
    if (sess && sess.authenticated && sess.user) {
      state.user = sess.user;
      authStorage.saveSession({ user: sess.user });
    } else {
      // Ho tro chuyen tiep 1 lan duy nhat tu phien localStorage cu sang HttpOnly cookie moi
      const legacyRefresh = authStorage.consumeLegacyRefreshToken();
      if (legacyRefresh && (await tryRefreshToken(legacyRefresh))) {
        const upgraded = authStorage.getUser();
        state.user = upgraded;
      } else {
        authStorage.clear();
        state.user = null;
      }
    }
  } catch {
    authStorage.clear();
    state.user = null;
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
