/**
 * Component MusicUpload:
 * Quan ly Upload Nhac gom 2 cach:
 * 1. Keo tha / chon file truc tiep tu may (Drag & Drop + thanh tien trinh %).
 * 2. Dan duong link nhac (URL) -> he thong tu truy cap tai ve -> tu upload len kho -> tu xoa vinh vien file tam local (kem thanh tien trinh).
 * Kem Trinh nghe thu cho Admin (Admin Music Preview) va danh sach quan ly bai hat (Sua, An/Hien, Xoa).
 */

import { api, withMediaAuth } from "../api.js";
import { escapeHtml, formatBytes, formatTime, showToast } from "../utils.js";

const ALLOWED_AUDIO_EXT = [".mp3", ".wav", ".flac", ".m4a"];
const MAX_AUDIO_BYTES = 150 * 1024 * 1024;

export function renderMusicManager(container, { albums, songs, previewSong, onPreviewChange, onChanged, onEditSongModal }) {
  let selectedAudioFile = null;
  let localPreviewUrl = "";
  let previewLabel = previewSong
    ? `Nghe thử từ server: ${previewSong.title} - ${previewSong.artist}`
    : "Chưa chọn bài hát nghe thử";
  let previewSrc = previewSong ? withMediaAuth(previewSong.stream_url) : "";

  const render = () => {
    const albumOptions = [
      `<option value="">-- Không thuộc album (Single) --</option>`,
      ...albums.map((a) => `<option value="${a.id}">${escapeHtml(a.title)} (${escapeHtml(a.artist)})</option>`),
    ].join("");

    container.innerHTML = `
      <!-- Phan 1: Tai nhac len R2 / Storage (bang file local hoac dan duong link URL) -->
      <div class="admin-section-block">
        <div class="admin-block-title">Tải Nhạc Lên</div>
        <form id="songUploadForm">
          <div class="dropzone" id="audioDropzone">
            <input type="file" id="audioFileInput" accept=".mp3,.wav,.flac,.m4a,audio/*" class="hidden" />
            <div class="dropzone-main">${selectedAudioFile ? escapeHtml(selectedAudioFile.name) : "Kéo thả file nhạc vào đây"}</div>
            <div class="dropzone-sub">
              ${selectedAudioFile ? `Dung lượng: ${formatBytes(selectedAudioFile.size)}` : "hoặc click để chọn (MP3, WAV, FLAC, M4A &le; 150MB)"}
            </div>
          </div>

          <div class="form-group">
            <label class="form-label">Dán đường link nhạc</label>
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
              <input class="form-input" id="songTitleInput" name="title" placeholder="Tự lấy từ link/file nếu để trống" />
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
                  .map(
                    (s) => `
                <div class="admin-item">
                  <div class="admin-item-info">
                    <div class="admin-item-title">${escapeHtml(s.title)}</div>
                    <div class="admin-item-sub">
                      ${escapeHtml(s.artist)} &middot; ${formatTime(s.duration)} &middot; ${escapeHtml(s.file_format)} &middot; ${s.is_public ? "Public" : "Ẩn"}
                    </div>
                  </div>
                  <div class="admin-item-actions">
                    <button type="button" class="btn btn-sm" data-preview-song="${s.id}">Nghe</button>
                    <button type="button" class="btn btn-sm" data-edit-song="${s.id}">Sửa</button>
                    <button type="button" class="btn btn-sm btn-danger" data-del-song="${s.id}">Xóa</button>
                  </div>
                </div>
              `
                  )
                  .join("")
              : `<div class="admin-item-sub">Chưa có bài hát nào trong kho.</div>`
          }
        </div>
      </div>
    `;

    // --- Logic 1: Keo tha / chon file nhac tu may local ---
    const dropzone = container.querySelector("#audioDropzone");
    const fileInput = container.querySelector("#audioFileInput");
    const urlInput = container.querySelector("#songSourceUrlInput");
    const titleInput = container.querySelector("#songTitleInput");
    const artistInput = container.querySelector("#songArtistInput");
    const previewAudio = container.querySelector("#adminPreviewAudio");
    const previewLabelEl = container.querySelector("#adminPreviewLabel");
    const submitBtn = container.querySelector("#songSubmitBtn");

    const pickAudio = (file) => {
      if (!file) return;
      const lower = file.name.toLowerCase();
      if (!ALLOWED_AUDIO_EXT.some((ext) => lower.endsWith(ext))) {
        showToast("Chỉ hỗ trợ file nhạc MP3, WAV, FLAC, M4A", true);
        return;
      }
      if (file.size > MAX_AUDIO_BYTES) {
        showToast("File nhạc vượt quá giới hạn 150MB", true);
        return;
      }

      selectedAudioFile = file;
      // Neu chon file local thi xoa o link de tranh nham lan giua 2 che do
      urlInput.value = "";
      if (localPreviewUrl) URL.revokeObjectURL(localPreviewUrl);
      localPreviewUrl = URL.createObjectURL(file);

      dropzone.querySelector(".dropzone-main").textContent = file.name;
      dropzone.querySelector(".dropzone-sub").textContent = `Dung lượng: ${formatBytes(file.size)}`;

      if (!titleInput.value.trim()) {
        titleInput.value = file.name.replace(/\.[^.]+$/, "");
      }

      // Nap vao trinh nghe thu cho Admin ngay lap tuc
      previewLabel = `Nghe thử file chọn: ${file.name}`;
      previewSrc = localPreviewUrl;
      previewLabelEl.textContent = previewLabel;
      previewAudio.src = localPreviewUrl;
    };

    // Khi Admin dan duong link -> bo chon file local de uu tien tai tu link
    urlInput.addEventListener("input", () => {
      if (urlInput.value.trim() && selectedAudioFile) {
        selectedAudioFile = null;
        dropzone.querySelector(".dropzone-main").textContent = "Kéo thả file nhạc vào đây";
        dropzone.querySelector(".dropzone-sub").textContent = "hoặc click để chọn (MP3, WAV, FLAC, M4A ≤ 150MB)";
      }
    });

    dropzone.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => pickAudio(fileInput.files[0]));
    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("drag-over");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("drag-over"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("drag-over");
      pickAudio(e.dataTransfer.files[0]);
    });

    // --- Logic 2: Xu ly submit -> Tu tai link (tai ve -> upload -> xoa tam) HOAC upload file local ---
    const form = container.querySelector("#songUploadForm");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();

      const sourceUrl = urlInput.value.trim();
      const titleVal = titleInput.value.trim();
      const artistVal = artistInput.value.trim();
      const rawAlbum = form.album_id.value;
      const isPublic = form.is_public.checked;

      const progressWrap = container.querySelector("#audioUploadProgress");
      const progressFill = container.querySelector("#audioProgressFill");
      const progressText = container.querySelector("#audioProgressText");

      const setProgress = (pct, text, isError = false) => {
        progressWrap.classList.remove("hidden");
        progressFill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
        progressText.textContent = text;
        progressText.style.color = isError ? "var(--danger)" : "";
      };

      // Truong hop A: Admin dan duong link nhac (URL)
      if (sourceUrl) {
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
            setProgress(st.progress, `${st.message} (${st.progress}%)`);

            if (st.stage === "done") {
              finalStatus = st;
              break;
            }
            if (st.stage === "error") {
              throw new Error(st.message || "Tải nhạc từ đường link thất bại");
            }
          }

          const uploaded = finalStatus.song;
          showToast(`Đã tải lên & xóa vĩnh viễn file tạm local: ${uploaded.title}`);
          if (typeof onPreviewChange === "function") onPreviewChange(uploaded);
          onChanged();
        } catch (err) {
          showToast(err.message, true);
          // Giu nguyen thong bao loi ngay duoi thanh tien trinh de Admin de doc nguyen nhan
          setProgress(0, `Lỗi: ${err.message}`, true);
          submitBtn.disabled = false;
          submitBtn.textContent = "Tải lên";
        }
        return;
      }

      // Truong hop B: Admin keo tha / chon file nhac truc tiep tu may
      if (!selectedAudioFile) {
        showToast("Vui lòng chọn file nhạc hoặc dán đường link nhạc", true);
        return;
      }

      const finalTitle = titleVal || selectedAudioFile.name.replace(/\.[^.]+$/, "");
      const finalArtist = artistVal || "Unknown Artist";

      const fd = new FormData();
      fd.append("file", selectedAudioFile);
      fd.append("title", finalTitle);
      fd.append("artist", finalArtist);
      fd.append("album_id", rawAlbum);
      fd.append("duration", "0");
      fd.append("is_public", isPublic ? "true" : "false");

      submitBtn.disabled = true;
      submitBtn.textContent = "Đang tải lên...";
      setProgress(0, "Đang tải nhạc lên kho lưu trữ: 0%");

      try {
        const res = await api.uploadSong(fd, (pct) => {
          setProgress(pct, `Đang tải nhạc lên kho lưu trữ: ${pct}%`);
        });

        const uploaded = res.song;
        showToast(`Đã tải lên thành công: ${uploaded.title}`);
        selectedAudioFile = null;
        if (typeof onPreviewChange === "function") onPreviewChange(uploaded);
        onChanged();
      } catch (err) {
        showToast(err.message, true);
        progressWrap.classList.add("hidden");
        submitBtn.disabled = false;
        submitBtn.textContent = "Tải lên";
      }
    });

    // --- Logic 3: Nut Nghe thu / Sua / Xoa trong danh sach bai hat Admin ---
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
