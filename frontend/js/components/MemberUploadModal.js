/**
 * Component MemberUploadModal:
 * Modal cho phep thanh vien da duoc Admin duyet:
 * 1. Tai len bai hat moi (MP3, WAV, FLAC, M4A <= 50MB) de gui Admin phe duyet.
 * 2. Xem danh sach nhac minh da upload kem trang thai (Cho duyet / Da duyet / Tu choi),
 *    nghe thu lai va go bo bai dang cho duyet/bi tu choi.
 */

import { api, withMediaAuth } from "../api.js";
import { escapeHtml, formatBytes, formatDateShort, formatTime, showToast } from "../utils.js";

const ALLOWED_AUDIO_EXT = [".mp3", ".wav", ".flac", ".m4a"];
const MAX_AUDIO_BYTES = 50 * 1024 * 1024;

const STATUS_META = {
  pending: { label: "Chờ duyệt", cls: "status-pending" },
  approved: { label: "Đã duyệt", cls: "status-approved" },
  rejected: { label: "Từ chối", cls: "status-rejected" },
};

export function openMemberUploadModal({ albums = [], onUploaded } = {}) {
  const backdrop = document.getElementById("modalBackdrop");
  const card = document.getElementById("modalCard");
  if (!backdrop || !card) return;

  let activeTab = "upload"; // 'upload' | 'my_uploads'
  let selectedFile = null;
  let mySongs = [];
  let loadingList = false;

  const close = () => {
    backdrop.classList.add("hidden");
    card.classList.remove("modal-card-wide");
    card.innerHTML = "";
  };

  const loadMyUploads = async () => {
    loadingList = true;
    render();
    try {
      const res = await api.myUploads();
      mySongs = res.songs || [];
    } catch (err) {
      showToast(err.message, true);
    } finally {
      loadingList = false;
      render();
    }
  };

  const render = () => {
    card.classList.add("modal-card-wide");

    const publicAlbums = albums.filter((a) => a.is_public !== false);
    const albumOptions = [
      `<option value="">-- Không thuộc album (Single) --</option>`,
      ...publicAlbums.map((a) => `<option value="${a.id}">${escapeHtml(a.title)} (${escapeHtml(a.artist)})</option>`),
    ].join("");

    card.innerHTML = `
      <div class="modal-header">
        <h3 class="modal-title">Đóng góp nhạc</h3>
        <button type="button" class="icon-btn" id="closeMemberUploadBtn" aria-label="Đóng">&times;</button>
      </div>

      <div class="tab-switch">
        <button type="button" class="tab-btn${activeTab === "upload" ? " active" : ""}" data-mu-tab="upload">Tải nhạc lên</button>
        <button type="button" class="tab-btn${activeTab === "my_uploads" ? " active" : ""}" data-mu-tab="my_uploads">Nhạc đã gửi (${mySongs.length})</button>
      </div>

      ${
        activeTab === "upload"
          ? `
            <p class="form-label" style="margin-bottom:12px; line-height:1.5;">
              Bài hát bạn tải lên sẽ được chuyển vào mục <strong>Chờ duyệt</strong> để Admin kiểm tra trước khi hiển thị công khai.
            </p>
            <form id="memberSongUploadForm">
              <div class="dropzone" id="memberAudioDropzone">
                <input type="file" id="memberAudioFileInput" accept=".mp3,.wav,.flac,.m4a,audio/*" class="hidden" />
                <div class="dropzone-main">${selectedFile ? escapeHtml(selectedFile.name) : "Kéo thả file nhạc vào đây"}</div>
                <div class="dropzone-sub">
                  ${selectedFile ? `Dung lượng: ${formatBytes(selectedFile.size)}` : "hoặc click để chọn (MP3, WAV, FLAC, M4A &le; 50MB)"}
                </div>
              </div>

              <div class="form-row-2">
                <div class="form-group">
                  <label class="form-label">Tên bài hát *</label>
                  <input class="form-input" id="memberSongTitle" name="title" required placeholder="Nhập tên bài hát..." />
                </div>
                <div class="form-group">
                  <label class="form-label">Nghệ sĩ *</label>
                  <input class="form-input" id="memberSongArtist" name="artist" required placeholder="Tên nghệ sĩ..." />
                </div>
              </div>

              <div class="form-group">
                <label class="form-label">Đề xuất album</label>
                <select class="form-select" name="album_id">${albumOptions}</select>
              </div>

              <div class="upload-progress hidden" id="memberUploadProgress">
                <div class="upload-progress-bar"><div class="upload-progress-fill" id="memberProgressFill"></div></div>
                <div class="upload-progress-text" id="memberProgressText">0%</div>
              </div>

              <button type="submit" id="memberUploadSubmitBtn" class="btn btn-primary" style="width:100%; border-radius:8px; margin-top:4px;">
                Gửi bài hát chờ duyệt
              </button>
            </form>
          `
          : `
            <div class="admin-preview-box" style="margin-bottom:12px;">
              <div class="admin-item-sub" id="memberPreviewLabel">Chọn "Nghe" để nghe thử bài hát đã gửi</div>
              <audio id="memberPreviewAudio" controls preload="metadata"></audio>
            </div>
            <div class="admin-item-list" style="max-height:290px; overflow-y:auto;">
              ${
                loadingList
                  ? `<div class="admin-item-sub">Đang tải danh sách...</div>`
                  : mySongs.length
                    ? mySongs
                        .map((s) => {
                          const meta = STATUS_META[s.approval_status] || STATUS_META.pending;
                          return `
                            <div class="admin-item admin-item-stacked">
                              <div class="admin-item-top">
                                <div class="admin-item-info">
                                  <div class="admin-item-title-row">
                                    <span class="admin-item-title">${escapeHtml(s.title)}</span>
                                    <span class="status-pill ${meta.cls}">${meta.label}</span>
                                  </div>
                                  <div class="admin-item-sub">
                                    ${escapeHtml(s.artist)} &middot; ${escapeHtml(s.album_title || "Single")} &middot; ${formatTime(s.duration)} &middot; ${escapeHtml(formatDateShort(s.created_at))}
                                  </div>
                                </div>
                              </div>
                              <div class="admin-item-actions admin-item-actions-row">
                                <button type="button" class="btn btn-sm" data-mu-preview="${s.id}">Nghe</button>
                                ${
                                  s.approval_status !== "approved"
                                    ? `<button type="button" class="btn btn-sm btn-danger" data-mu-delete="${s.id}">Gỡ bài</button>`
                                    : ""
                                }
                              </div>
                            </div>
                          `;
                        })
                        .join("")
                    : `<div class="admin-item-sub">Bạn chưa tải lên bài hát nào.</div>`
              }
            </div>
          `
      }
    `;

    card.querySelector("#closeMemberUploadBtn").addEventListener("click", close);
    card.querySelectorAll("[data-mu-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeTab = btn.dataset.muTab;
        if (activeTab === "my_uploads") {
          loadMyUploads();
        } else {
          render();
        }
      });
    });

    if (activeTab === "upload") {
      const dropzone = card.querySelector("#memberAudioDropzone");
      const fileInput = card.querySelector("#memberAudioFileInput");
      const titleInput = card.querySelector("#memberSongTitle");
      const artistInput = card.querySelector("#memberSongArtist");
      const form = card.querySelector("#memberSongUploadForm");
      const submitBtn = card.querySelector("#memberUploadSubmitBtn");

      const pickFile = (file) => {
        if (!file) return;
        const lower = file.name.toLowerCase();
        if (!ALLOWED_AUDIO_EXT.some((ext) => lower.endsWith(ext))) {
          showToast("Chỉ hỗ trợ file nhạc MP3, WAV, FLAC, M4A", true);
          return;
        }
        if (file.size > MAX_AUDIO_BYTES) {
          showToast("File nhạc vượt quá giới hạn 50MB", true);
          return;
        }
        selectedFile = file;
        dropzone.querySelector(".dropzone-main").textContent = file.name;
        dropzone.querySelector(".dropzone-sub").textContent = `Dung lượng: ${formatBytes(file.size)}`;
        if (!titleInput.value.trim()) {
          titleInput.value = file.name.replace(/\.[^.]+$/, "");
        }
      };

      dropzone.addEventListener("click", () => fileInput.click());
      fileInput.addEventListener("change", () => pickFile(fileInput.files[0]));
      dropzone.addEventListener("dragover", (e) => {
        e.preventDefault();
        dropzone.classList.add("drag-over");
      });
      dropzone.addEventListener("dragleave", () => dropzone.classList.remove("drag-over"));
      dropzone.addEventListener("drop", (e) => {
        e.preventDefault();
        dropzone.classList.remove("drag-over");
        pickFile(e.dataTransfer.files[0]);
      });

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (!selectedFile) {
          showToast("Vui lòng chọn file nhạc trước khi gửi", true);
          return;
        }

        const fd = new FormData();
        fd.append("file", selectedFile);
        fd.append("title", titleInput.value.trim());
        fd.append("artist", artistInput.value.trim() || "Unknown Artist");
        fd.append("album_id", form.album_id.value);
        fd.append("duration", "0");
        fd.append("is_public", "false");

        const progressWrap = card.querySelector("#memberUploadProgress");
        const progressFill = card.querySelector("#memberProgressFill");
        const progressText = card.querySelector("#memberProgressText");

        submitBtn.disabled = true;
        submitBtn.textContent = "Đang tải lên...";
        progressWrap.classList.remove("hidden");
        progressFill.style.width = "0%";
        progressText.textContent = "Đang tải lên: 0%";

        try {
          const res = await api.uploadSong(fd, (pct) => {
            progressFill.style.width = `${pct}%`;
            progressText.textContent = `Đang tải lên: ${pct}%`;
          });
          selectedFile = null;
          showToast(`Đã gửi "${res.song.title}" — đang chờ Admin phê duyệt!`);
          if (typeof onUploaded === "function") onUploaded(res.song);
          activeTab = "my_uploads";
          await loadMyUploads();
        } catch (err) {
          showToast(err.message, true);
          progressWrap.classList.add("hidden");
          submitBtn.disabled = false;
          submitBtn.textContent = "Gửi bài hát chờ duyệt";
        }
      });
    } else {
      const previewAudio = card.querySelector("#memberPreviewAudio");
      const previewLabelEl = card.querySelector("#memberPreviewLabel");

      card.querySelectorAll("[data-mu-preview]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const song = mySongs.find((s) => s.id === Number(btn.dataset.muPreview));
          if (!song) return;
          previewLabelEl.textContent = `Đang nghe thử: ${song.title} - ${song.artist}`;
          previewAudio.src = withMediaAuth(song.stream_url);
          previewAudio.play().catch(() => {});
        });
      });

      card.querySelectorAll("[data-mu-delete]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = Number(btn.dataset.muDelete);
          const song = mySongs.find((s) => s.id === id);
          if (!song || !confirm(`Gỡ bài hát "${song.title}" khỏi danh sách chờ duyệt?`)) return;
          try {
            await api.deleteMyUpload(id);
            showToast("Đã gỡ bài hát");
            await loadMyUploads();
          } catch (err) {
            showToast(err.message, true);
          }
        });
      });
    }
  };

  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };

  // Tai san so luong bai da upload cua thanh vien
  api
    .myUploads()
    .then((res) => {
      mySongs = res.songs || [];
      render();
    })
    .catch(() => render());

  render();
  backdrop.classList.remove("hidden");
}
