/**
 * Component MusicUpload:
 * Quan ly Nhac cho Admin:
 * 1. Chon / keo tha anh PNG rieng cho ban nhac (thay the khu vuc tai file nhac local).
 * 2. Dan duong link nhac (URL) -> he thong tu truy cap tai ve -> tu upload len kho -> tu xoa vinh vien file tam local
 *    -> tu dong gan anh PNG vua chon cho ban nhac do (kem thanh tien trinh).
 * 3. Kem Trinh nghe thu cho Admin (Admin Music Preview) va danh sach quan ly bai hat (Xem anh, Nghe, Sua, Xoa).
 */

import { api, withMediaAuth } from "../api.js";
import { escapeHtml, formatBytes, formatTime, ICONS, showToast } from "../utils.js";

const MAX_PNG_BYTES = 5 * 1024 * 1024;

export function renderMusicManager(container, { albums, songs, previewSong, onPreviewChange, onChanged, onEditSongModal }) {
  let selectedCoverFile = null;
  let coverPreviewUrl = "";
  let previewLabel = previewSong
    ? `Nghe thử từ server: ${previewSong.title} - ${previewSong.artist}`
    : "Chưa chọn bài hát nghe thử";
  let previewSrc = previewSong ? withMediaAuth(previewSong.stream_url) : "";

  const clearSelectedCover = () => {
    selectedCoverFile = null;
    if (coverPreviewUrl) {
      URL.revokeObjectURL(coverPreviewUrl);
      coverPreviewUrl = "";
    }
  };

  const render = () => {
    const albumOptions = [
      `<option value="">-- Không thuộc album (Single) --</option>`,
      ...albums.map((a) => `<option value="${a.id}">${escapeHtml(a.title)} (${escapeHtml(a.artist)})</option>`),
    ].join("");

    container.innerHTML = `
      <!-- Phan 1: Anh PNG cho ban nhac + Dan duong link nhac -->
      <div class="admin-section-block">
        <div class="admin-block-title">Thêm Bản Nhạc &amp; Ảnh PNG</div>
        <form id="songUploadForm">
          <div class="dropzone" id="songPngDropzone">
            <input type="file" id="songPngFileInput" accept=".png,image/png" class="hidden" />
            <div class="dropzone-main" id="songPngDropzoneMain">
              ${selectedCoverFile ? escapeHtml(selectedCoverFile.name) : "Kéo thả ảnh PNG cho bản nhạc vào đây"}
            </div>
            <div class="dropzone-sub" id="songPngDropzoneSub">
              ${
                selectedCoverFile
                  ? `Ảnh PNG &middot; Dung lượng: ${formatBytes(selectedCoverFile.size)}`
                  : "hoặc click để chọn ảnh bìa riêng cho bản nhạc (chỉ hỗ trợ PNG &le; 5MB)"
              }
            </div>
            <div id="songPngPreviewWrap" class="${coverPreviewUrl ? "" : "hidden"}">
              <img class="cover-preview-img" id="songPngPreviewImg" src="${coverPreviewUrl ? escapeHtml(coverPreviewUrl) : ""}" alt="Xem trước ảnh PNG bản nhạc" />
              <button type="button" class="btn btn-sm dropzone-clear-btn" id="clearSongPngBtn">Bỏ ảnh đã chọn</button>
            </div>
          </div>

          <div class="form-group">
            <label class="form-label">Dán đường link nhạc *</label>
            <input
              class="form-input"
              id="songSourceUrlInput"
              name="source_url"
              type="url"
              placeholder="https://... (MP3, WAV, FLAC, M4A, YouTube, SoundCloud)"
            />
          </div>

          <div class="form-row-2">
            <div class="form-group">
              <label class="form-label">Tên bài hát</label>
              <input class="form-input" id="songTitleInput" name="title" placeholder="Tự lấy từ link nếu để trống" />
            </div>
            <div class="form-group">
              <label class="form-label">Nghệ sĩ</label>
              <input class="form-input" id="songArtistInput" name="artist" placeholder="Tên nghệ sĩ..." />
            </div>
          </div>

          <div class="form-group">
            <label class="form-label">Chọn album</label>
            <select class="form-select" name="album_id">${albumOptions}</select>
          </div>

          <label class="checkbox-row">
            <input type="checkbox" name="is_public" checked />
            <span>Hiển thị công khai (Public)</span>
          </label>

          <div class="upload-progress hidden" id="audioUploadProgress">
            <div class="upload-progress-bar"><div class="upload-progress-fill" id="audioProgressFill"></div></div>
            <div class="upload-progress-text" id="audioProgressText">0%</div>
          </div>

          <button type="submit" id="songSubmitBtn" class="btn btn-primary" style="width:100%; border-radius:8px;">Tải lên</button>
        </form>
      </div>

      <!-- Phan 2: Che do nghe thu cho Admin (Admin Music Preview) -->
      <div class="admin-section-block">
        <div class="admin-block-title">Chế Độ Phát Nhạc (Nghe thử)</div>
        <div class="admin-preview-box">
          <div class="admin-item-sub" id="adminPreviewLabel">${escapeHtml(previewLabel)}</div>
          <audio id="adminPreviewAudio" controls preload="metadata" ${previewSrc ? `src="${escapeHtml(previewSrc)}"` : ""}></audio>
        </div>
      </div>

      <!-- Phan 3: Danh sach bai hat quan ly nhanh -->
      <div class="admin-section-block">
        <div class="admin-block-title">Kho Bài Hát (${songs.length})</div>
        <div class="admin-item-list">
          ${
            songs.length
              ? songs
                  .map((s) => {
                    const thumbHtml = s.cover_url
                      ? `<img src="${escapeHtml(withMediaAuth(s.cover_url))}" alt="${escapeHtml(s.title)}" loading="lazy" />`
                      : ICONS.music;
                    return `
                <div class="admin-item">
                  <button
                    type="button"
                    class="admin-song-thumb"
                    data-edit-song="${s.id}"
                    title="Bấm để đổi ảnh PNG hoặc sửa bài hát"
                    aria-label="Đổi ảnh PNG của ${escapeHtml(s.title)}"
                  >${thumbHtml}</button>
                  <div class="admin-item-info">
                    <div class="admin-item-title">${escapeHtml(s.title)}</div>
                    <div class="admin-item-sub">
                      ${escapeHtml(s.artist)} &middot; ${formatTime(s.duration)} &middot; ${escapeHtml(s.file_format)} &middot; ${s.is_public ? "Public" : "Ẩn"}${s.has_custom_cover ? " &middot; PNG" : ""}
                    </div>
                  </div>
                  <div class="admin-item-actions">
                    <button type="button" class="btn btn-sm" data-preview-song="${s.id}">Nghe</button>
                    <button type="button" class="btn btn-sm" data-edit-song="${s.id}">Sửa</button>
                    <button type="button" class="btn btn-sm btn-danger" data-del-song="${s.id}">Xóa</button>
                  </div>
                </div>
              `;
                  })
                  .join("")
              : `<div class="admin-item-sub">Chưa có bài hát nào trong kho.</div>`
          }
        </div>
      </div>
    `;

    // --- Logic 1: Keo tha / chon anh PNG cho ban nhac ---
    const dropzone = container.querySelector("#songPngDropzone");
    const fileInput = container.querySelector("#songPngFileInput");
    const dropzoneMain = container.querySelector("#songPngDropzoneMain");
    const dropzoneSub = container.querySelector("#songPngDropzoneSub");
    const previewWrap = container.querySelector("#songPngPreviewWrap");
    const previewImg = container.querySelector("#songPngPreviewImg");
    const clearPngBtn = container.querySelector("#clearSongPngBtn");
    const urlInput = container.querySelector("#songSourceUrlInput");
    const titleInput = container.querySelector("#songTitleInput");
    const artistInput = container.querySelector("#songArtistInput");
    const previewAudio = container.querySelector("#adminPreviewAudio");
    const previewLabelEl = container.querySelector("#adminPreviewLabel");
    const submitBtn = container.querySelector("#songSubmitBtn");

    const syncPngDropzoneUI = () => {
      if (selectedCoverFile && coverPreviewUrl) {
        dropzoneMain.textContent = selectedCoverFile.name;
        dropzoneSub.textContent = `Ảnh PNG · Dung lượng: ${formatBytes(selectedCoverFile.size)}`;
        previewImg.src = coverPreviewUrl;
        previewWrap.classList.remove("hidden");
      } else {
        dropzoneMain.textContent = "Kéo thả ảnh PNG cho bản nhạc vào đây";
        dropzoneSub.textContent = "hoặc click để chọn ảnh bìa riêng cho bản nhạc (chỉ hỗ trợ PNG ≤ 5MB)";
        previewImg.removeAttribute("src");
        previewWrap.classList.add("hidden");
      }
    };

    const pickPng = (file) => {
      if (!file) return;
      const lower = file.name.toLowerCase();
      if (!lower.endsWith(".png")) {
        showToast("Chỉ hỗ trợ ảnh định dạng PNG (.png)", true);
        return;
      }
      if (file.size > MAX_PNG_BYTES) {
        showToast("Ảnh PNG vượt quá giới hạn 5MB", true);
        return;
      }

      if (coverPreviewUrl) URL.revokeObjectURL(coverPreviewUrl);
      selectedCoverFile = file;
      coverPreviewUrl = URL.createObjectURL(file);
      syncPngDropzoneUI();
    };

    dropzone.addEventListener("click", (e) => {
      if (e.target.closest("#clearSongPngBtn")) return;
      fileInput.click();
    });
    fileInput.addEventListener("change", () => {
      pickPng(fileInput.files[0]);
      fileInput.value = "";
    });
    clearPngBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      clearSelectedCover();
      fileInput.value = "";
      syncPngDropzoneUI();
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

    // --- Logic 2: Xu ly submit -> Tai nhac tu duong link + gan anh PNG cho ban nhac do ---
    const form = container.querySelector("#songUploadForm");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();

      const sourceUrl = urlInput.value.trim();
      const titleVal = titleInput.value.trim();
      const artistVal = artistInput.value.trim();
      const rawAlbum = form.album_id.value;
      const isPublic = form.is_public.checked;

      if (!sourceUrl) {
        showToast("Vui lòng dán đường link nhạc", true);
        urlInput.focus();
        return;
      }

      const progressWrap = container.querySelector("#audioUploadProgress");
      const progressFill = container.querySelector("#audioProgressFill");
      const progressText = container.querySelector("#audioProgressText");

      const setProgress = (pct, text, isError = false) => {
        progressWrap.classList.remove("hidden");
        progressFill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
        progressText.textContent = text;
        progressText.style.color = isError ? "var(--danger)" : "";
      };

      const hasPng = Boolean(selectedCoverFile);
      const pngToUpload = selectedCoverFile;

      submitBtn.disabled = true;
      submitBtn.textContent = "Đang xử lý đường link...";
      setProgress(5, "Đang gửi đường link tới server...");

      try {
        const started = await api.importSongFromUrl({
          url: sourceUrl,
          title: titleVal,
          artist: artistVal,
          album_id: rawAlbum ? Number(rawAlbum) : null,
          is_public: isPublic,
        });

        // Theo doi tien trinh 3 buoc (tai ve -> tu dong upload -> xoa vinh vien file tam local)
        let finalStatus = null;
        while (true) {
          await new Promise((r) => setTimeout(r, 350));
          const st = await api.getImportStatus(started.job_id);
          const scaledPct = hasPng ? Math.round(st.progress * 0.88) : st.progress;
          setProgress(scaledPct, `${st.message} (${st.progress}%)`);

          if (st.stage === "done") {
            finalStatus = st;
            break;
          }
          if (st.stage === "error") {
            throw new Error(st.message || "Tải nhạc từ đường link thất bại");
          }
        }

        let uploaded = finalStatus.song;

        // Neu Admin da chon anh PNG -> tu dong tai anh PNG gan cho ban nhac vua tao
        if (pngToUpload && uploaded?.id) {
          submitBtn.textContent = "Đang tải ảnh PNG...";
          setProgress(90, "Đang tải ảnh PNG cho bản nhạc...");
          try {
            const coverRes = await api.uploadSongCover(uploaded.id, pngToUpload, (pct) => {
              setProgress(90 + Math.round(pct * 0.1), `Đang tải ảnh PNG cho bản nhạc: ${pct}%`);
            });
            uploaded = coverRes.song || uploaded;
            showToast(`Đã tải lên bản nhạc kèm ảnh PNG: ${uploaded.title}`);
          } catch (coverErr) {
            showToast(`Đã thêm bản nhạc nhưng chưa lưu được ảnh PNG: ${coverErr.message}`, true);
          }
        } else {
          showToast(`Đã tải lên & xóa vĩnh viễn file tạm local: ${uploaded.title}`);
        }

        clearSelectedCover();
        if (typeof onPreviewChange === "function") onPreviewChange(uploaded);
        onChanged();
      } catch (err) {
        showToast(err.message, true);
        setProgress(0, `Lỗi: ${err.message}`, true);
        submitBtn.disabled = false;
        submitBtn.textContent = "Tải lên";
      }
    });

    // --- Logic 3: Nut Nghe thu / Sua (va doi anh PNG) / Xoa trong danh sach bai hat Admin ---
    container.querySelectorAll("[data-preview-song]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const song = songs.find((s) => s.id === Number(btn.dataset.previewSong));
        if (!song) return;
        previewLabel = `Đang nghe thử: ${song.title} - ${song.artist}`;
        previewSrc = withMediaAuth(song.stream_url);
        previewLabelEl.textContent = previewLabel;
        previewAudio.src = previewSrc;
        previewAudio.play().catch(() => {});
      });
    });

    container.querySelectorAll("[data-edit-song]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const song = songs.find((s) => s.id === Number(btn.dataset.editSong));
        if (song && typeof onEditSongModal === "function") onEditSongModal(song);
      });
    });

    container.querySelectorAll("[data-del-song]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const song = songs.find((s) => s.id === Number(btn.dataset.delSong));
        if (!song || !confirm(`Xóa vĩnh viễn bài hát "${song.title}"?`)) return;
        try {
          await api.deleteSong(song.id);
          showToast("Đã xóa bài hát");
          onChanged();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
  };

  render();
}
