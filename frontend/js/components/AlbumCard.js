/**
 * Component AlbumCard:
 * Hien thi 1 card album gom: anh bia (hoac icon mac dinh), hieu ung hover scale + nut Play,
 * ten album, nghe si va so luong bai hat.
 */

import { withMediaAuth } from "../api.js";
import { escapeHtml, ICONS } from "../utils.js";

export function createAlbumCard(album, { isSelected = false, onSelect, onPlayAlbum }) {
  const card = document.createElement("article");
  card.className = `album-card${isSelected ? " selected" : ""}`;
  card.dataset.albumId = String(album.id);

  const coverHtml = album.cover_url
    ? `<img class="album-cover-img" src="${escapeHtml(withMediaAuth(album.cover_url))}" alt="${escapeHtml(album.title)}" loading="lazy" />`
    : `<div class="cover-placeholder">${ICONS.music}</div>`;

  const privacyBadge = !album.is_public
    ? `<span class="album-privacy-tag">Riêng tư</span>`
    : "";

  card.innerHTML = `
    <div class="album-cover-wrap">
      ${coverHtml}
      ${privacyBadge}
      <button type="button" class="album-play-overlay" title="Phát album" aria-label="Phát album ${escapeHtml(album.title)}">
        ${ICONS.play}
      </button>
    </div>
    <div class="album-card-info">
      <div class="album-card-title">${escapeHtml(album.title)}</div>
      <div class="album-card-artist">${escapeHtml(album.artist)}</div>
      <div class="album-card-count">${album.song_count} bài hát</div>
    </div>
  `;

  // Click vao nut Play tren card -> phat ngay album ma khong chi mo chi tiet
  const playBtn = card.querySelector(".album-play-overlay");
  playBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (typeof onPlayAlbum === "function") onPlayAlbum(album);
  });

  // Click vao card -> loc danh sach bai hat theo album nay
  card.addEventListener("click", () => {
    if (typeof onSelect === "function") onSelect(album);
  });

  return card;
}
