/**
 * Component SongRow:
 * Hien thi 1 dong bai hat trong danh sach:
 * Thumbnail, Ten bai hat, Nghe si, Thoi luong, nut Play/Pause, va menu More actions.
 */

import { withMediaAuth } from "../api.js";
import { escapeHtml, formatTime, ICONS } from "../utils.js";

export function createSongRow(song, options) {
  const {
    isActive = false,
    isPlaying = false,
    isAdmin = false,
    onPlay,
    onAddToQueue,
    onPlayNext,
    onOpenAlbum,
    onEditSong,
    onTogglePublic,
    onDeleteSong,
  } = options;

  const row = document.createElement("div");
  row.className = `song-row${isActive ? " active" : ""}`;
  row.dataset.songId = String(song.id);

  const thumbHtml = song.cover_url
    ? `<img src="${escapeHtml(withMediaAuth(song.cover_url))}" alt="${escapeHtml(song.title)}" loading="lazy" />`
    : ICONS.music;

  const privacyLabel = !song.is_public ? ` &middot; <em>Ẩn</em>` : "";

  row.innerHTML = `
    <div class="song-row-left">
      <div class="song-thumb">${thumbHtml}</div>
      <div class="song-meta">
        <div class="song-title">${escapeHtml(song.title)}</div>
        <div class="song-artist">${escapeHtml(song.artist)}${privacyLabel}</div>
      </div>
    </div>
    <div class="song-row-right">
      <span class="song-duration">${formatTime(song.duration)}</span>
      <button type="button" class="song-play-circle" title="${isActive && isPlaying ? "Tạm dừng" : "Phát"}">
        ${isActive && isPlaying ? ICONS.pause : ICONS.play}
      </button>
      <button type="button" class="icon-btn more-btn" title="Tùy chọn khác" aria-label="Tùy chọn bài hát">
        ${ICONS.more}
      </button>
      <div class="dropdown-menu hidden"></div>
    </div>
  `;

  // Click vao vung thong tin hoac nut Play/Pause de phat/tam dung bai hat
  row.querySelector(".song-row-left").addEventListener("click", () => onPlay(song));
  row.querySelector(".song-play-circle").addEventListener("click", (e) => {
    e.stopPropagation();
    onPlay(song);
  });

  // Xu ly menu More actions (Them vao hang doi, Phat tiep theo, Xem album, va nut Admin)
  const moreBtn = row.querySelector(".more-btn");
  const menu = row.querySelector(".dropdown-menu");

  moreBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    // Dong cac dropdown khac dang mo truoc khi mo menu nay
    document.querySelectorAll(".song-row .dropdown-menu").forEach((m) => {
      if (m !== menu) m.classList.add("hidden");
    });

    if (!menu.classList.contains("hidden")) {
      menu.classList.add("hidden");
      return;
    }

    // Dung danh sach hanh dong cua menu
    const items = [
      { label: "Phát tiếp theo", action: () => onPlayNext(song) },
      { label: "Thêm vào hàng đợi", action: () => onAddToQueue(song) },
    ];
    if (song.album_id) {
      items.push({ label: `Xem album: ${song.album_title}`, action: () => onOpenAlbum(song.album_id) });
    }
    if (isAdmin) {
      items.push({ divider: true });
      items.push({ label: "Sửa thông tin bài hát", action: () => onEditSong(song) });
      items.push({
        label: song.is_public ? "Ẩn bài hát (Private)" : "Công khai bài hát (Public)",
        action: () => onTogglePublic(song),
      });
      items.push({ label: "Xóa bài hát", danger: true, action: () => onDeleteSong(song) });
    }

    menu.innerHTML = "";
    items.forEach((item) => {
      if (item.divider) {
        const div = document.createElement("div");
        div.className = "dropdown-divider";
        menu.appendChild(div);
        return;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `dropdown-item${item.danger ? " danger" : ""}`;
      btn.textContent = item.label;
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        menu.classList.add("hidden");
        item.action();
      });
      menu.appendChild(btn);
    });
    menu.classList.remove("hidden");
  });

  return row;
}
