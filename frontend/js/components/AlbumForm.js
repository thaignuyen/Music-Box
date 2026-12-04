/**
 * Component AlbumForm:
 * Quan ly tao / sua / xoa Album va upload anh bia bang Drag & Drop.
 * Hien thi tien trinh upload anh bia va danh sach album hien co (bao gom Private).
 */

import { api } from "../api.js";
import { escapeHtml, showToast } from "../utils.js";

const ALLOWED_IMG_EXT = [".jpg", ".jpeg", ".png", ".webp"];
const MAX_IMG_BYTES = 5 * 1024 * 1024;

export function renderAlbumManager(container, albums, { onChanged }) {
  let editingAlbum = null;
  let selectedCoverFile = null;
  let previewUrl = "";

  const render = () => {
    const isEdit = Boolean(editingAlbum);

    container.innerHTML = `
      <div class="admin-section-block">
        <div class="admin-block-title">${isEdit ? `Sửa Album: ${escapeHtml(editingAlbum.title)}` : "Thêm Album Mới"}</div>
        <form id="albumCrudForm">
          <div class="form-group">
            <label class="form-label">Tên album *</label>
            <input class="form-input" name="title" required placeholder="Tên album..." value="${isEdit ? escapeHtml(editingAlbum.title) : ""}" />
          </div>
          <div class="form-group">
            <label class="form-label">Nghệ sĩ *</label>
            <input class="form-input" name="artist" required placeholder="Tên nghệ sĩ..." value="${isEdit ? escapeHtml(editingAlbum.artist) : ""}" />
          </div>
          <div class="form-group">
            <label class="form-label">Mô tả</label>
            <textarea class="form-textarea" name="description" rows="2" placeholder="Mô tả ngắn về album...">${isEdit ? escapeHtml(editingAlbum.description) : ""}</textarea>
          </div>
          <label class="checkbox-row">
            <input type="checkbox" name="is_public" ${!isEdit || editingAlbum.is_public ? "checked" : ""} />
            <span>Công khai (Public)</span>
          </label>

          <!-- Vung keo tha anh bia album -->
          <div class="dropzone" id="coverDropzone">
            <input type="file" id="coverFileInput" accept=".jpg,.jpeg,.png,.webp,image/*" class="hidden" />
            <div class="dropzone-main">${selectedCoverFile ? escapeHtml(selectedCoverFile.name) : "Kéo thả ảnh vào đây"}</div>
            <div class="dropzone-sub">hoặc click để chọn (JPG, PNG, WEBP &le; 5MB)</div>
            ${previewUrl ? `<img class="cover-preview-img" src="${previewUrl}" alt="Xem trước ảnh bìa" />` : ""}
          </div>

          <div class="upload-progress hidden" id="coverUploadProgress">
            <div class="upload-progress-bar"><div class="upload-progress-fill" id="coverProgressFill"></div></div>
            <div class="upload-progress-text" id="coverProgressText">0%</div>
          </div>

          <div style="display:flex; gap:8px;">
            <button type="submit" class="btn btn-secondary" style="flex:1;">
              ${isEdit ? "Lưu thay đổi" : "Thêm Album"}
            </button>
            ${isEdit ? `<button type="button" class="btn btn-sm" id="cancelEditAlbumBtn">Hủy</button>` : ""}
          </div>
        </form>
      </div>

      <div class="admin-section-block">
        <div class="admin-block-title">Danh sách Album (${albums.length})</div>
        <div class="admin-item-list" id="adminAlbumList">
          ${
            albums.length
              ? albums
                  .map(
                    (a) => `
                <div class="admin-item">
                  <div class="admin-item-info">
                    <div class="admin-item-title">${escapeHtml(a.title)}</div>
                    <div class="admin-item-sub">${escapeHtml(a.artist)} &middot; ${a.song_count} bài &middot; ${a.is_public ? "Public" : "Private"}</div>
                  </div>
                  <div class="admin-item-actions">
                    <button type="button" class="btn btn-sm" data-edit-album="${a.id}">Sửa</button>
                    <button type="button" class="btn btn-sm btn-danger" data-del-album="${a.id}">Xóa</button>
                  </div>
                </div>
              `
                  )
                  .join("")
              : `<div class="admin-item-sub">Chưa có album nào.</div>`
          }
        </div>
      </div>
    `;

    // --- Logic 1: Kiem tra & chon anh bia bang click hoac keo tha ---
    const dropzone = container.querySelector("#coverDropzone");
    const fileInput = container.querySelector("#coverFileInput");

    const pickCover = (file) => {
      if (!file) return;
      const lower = file.name.toLowerCase();
      if (!ALLOWED_IMG_EXT.some((ext) => lower.endsWith(ext))) {
        showToast("Chỉ hỗ trợ ảnh JPG, PNG, WEBP", true);
        return;
      }
      if (file.size > MAX_IMG_BYTES) {
        showToast("Ảnh bìa vượt quá giới hạn 5MB", true);
        return;
      }
      selectedCoverFile = file;
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = URL.createObjectURL(file);
      render();
    };

    dropzone.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => pickCover(fileInput.files[0]));
    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("drag-over");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("drag-over"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("drag-over");
      pickCover(e.dataTransfer.files[0]);
    });

    // --- Logic 2: Gui form tao / cap nhat album va upload anh bia ---
    const form = container.querySelector("#albumCrudForm");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const payload = {
        title: String(fd.get("title") || "").trim(),
        artist: String(fd.get("artist") || "").trim(),
        description: String(fd.get("description") || "").trim(),
        is_public: fd.get("is_public") === "on",
      };

      const progressWrap = container.querySelector("#coverUploadProgress");
      const progressFill = container.querySelector("#coverProgressFill");
      const progressText = container.querySelector("#coverProgressText");

      try {
        let savedAlbum;
        if (editingAlbum) {
          savedAlbum = (await api.updateAlbum(editingAlbum.id, payload)).album;
        } else {
          savedAlbum = (await api.createAlbum(payload)).album;
        }

        // Neu Admin chon anh bia -> upload len R2/Storage kem thanh tien trinh
        if (selectedCoverFile) {
          progressWrap.classList.remove("hidden");
          await api.uploadAlbumCover(savedAlbum.id, selectedCoverFile, (pct) => {
            progressFill.style.width = `${pct}%`;
            progressText.textContent = `Đang tải ảnh bìa: ${pct}%`;
          });
        }

        showToast(editingAlbum ? "Đã cập nhật album" : "Đã tạo album mới");
        editingAlbum = null;
        selectedCoverFile = null;
        if (previewUrl) {
          URL.revokeObjectURL(previewUrl);
          previewUrl = "";
        }
        onChanged();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    // Nut huy che do sua
    const cancelBtn = container.querySelector("#cancelEditAlbumBtn");
    if (cancelBtn) {
      cancelBtn.addEventListener("click", () => {
        editingAlbum = null;
        selectedCoverFile = null;
        render();
      });
    }

    // --- Logic 3: Nut Sua & Xoa trong danh sach Album ---
    container.querySelectorAll("[data-edit-album]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = Number(btn.dataset.editAlbum);
        editingAlbum = albums.find((a) => a.id === id) || null;
        selectedCoverFile = null;
        render();
      });
    });

    container.querySelectorAll("[data-del-album]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.dataset.delAlbum);
        const target = albums.find((a) => a.id === id);
        if (!target || !confirm(`Xóa album "${target.title}"? (Bài hát bên trong vẫn được giữ lại)`)) return;
        try {
          await api.deleteAlbum(id);
          showToast("Đã xóa album");
          onChanged();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
  };

  render();
}
