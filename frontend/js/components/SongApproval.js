/**
 * Component SongApproval:
 * Tab "Duyet nhac upload" (boi thanh vien) trong Admin Panel:
 * - Loc theo trang thai: Cho duyet, Da duyet, Tu choi, Tat ca.
 * - Nghe thu truc tiep file nhac thanh vien gui len truoc khi quyet dinh.
 * - Duyet (cong khai ngay vao thu vien/album), Tu choi, Sua thong tin, hoac Xoa vinh vien.
 */

import { api, withMediaAuth } from "../api.js";
import { escapeHtml, formatBytes, formatDateShort, formatTime, showToast } from "../utils.js";

const STATUS_META = {
  pending: { label: "Chờ duyệt", cls: "status-pending" },
  approved: { label: "Đã duyệt", cls: "status-approved" },
  rejected: { label: "Từ chối", cls: "status-rejected" },
};

export function renderSongApproval(
  container,
  { initialFilter = "pending", onChanged, onEditSongModal } = {}
) {
  let currentFilter = initialFilter;
  let songs = [];
  let counts = { total: 0, pending: 0, approved: 0, rejected: 0 };
  let loading = true;
  let errorMsg = "";
  let previewLabel = "Chọn \"Nghe\" trên bài hát bất kỳ để kiểm tra trước khi duyệt";
  let previewSrc = "";

  const load = async () => {
    loading = true;
    errorMsg = "";
    render();
    try {
      const res = await api.adminSongSubmissions(currentFilter);
      songs = res.songs || [];
      counts = res.counts || counts;
    } catch (err) {
      errorMsg = err.message || "Không thể tải danh sách nhạc chờ duyệt";
    } finally {
      loading = false;
      render();
    }
  };

  const render = () => {
    const filters = [
      { id: "pending", label: `Chờ duyệt (${counts.pending})` },
      { id: "approved", label: `Đã duyệt (${counts.approved})` },
      { id: "rejected", label: `Từ chối (${counts.rejected})` },
      { id: "all", label: `Tất cả (${counts.total})` },
    ];

    container.innerHTML = `
      <div class="admin-section-block">
        <div class="admin-block-title">Duyệt Nhạc Upload (Thành Viên)</div>
        <div class="admin-item-sub" style="white-space:normal; margin-bottom:10px;">
          Kiểm tra, nghe thử và phê duyệt bài hát do thành viên đóng góp trước khi hiển thị công khai.
        </div>

        <div class="admin-preview-box" style="margin-bottom:12px;">
          <div class="admin-item-sub" id="approvalPreviewLabel">${escapeHtml(previewLabel)}</div>
          <audio id="approvalPreviewAudio" controls preload="metadata" ${previewSrc ? `src="${escapeHtml(previewSrc)}"` : ""}></audio>
        </div>

        <div class="filter-pills">
          ${filters
            .map(
              (f) => `
            <button
              type="button"
              class="filter-pill${currentFilter === f.id ? " active" : ""}"
              data-sub-filter="${f.id}"
            >${escapeHtml(f.label)}</button>
          `
            )
            .join("")}
        </div>

        ${errorMsg ? `<div class="form-error">${escapeHtml(errorMsg)}</div>` : ""}

        <div class="admin-item-list">
          ${
            loading
              ? `<div class="admin-item-sub">Đang tải danh sách nhạc upload...</div>`
              : songs.length
                ? songs
                    .map((s) => {
                      const meta = STATUS_META[s.approval_status] || STATUS_META.pending;
                      const uploaderText = s.uploader_username
                        ? `${s.uploader_username}${s.uploader_email ? ` (${s.uploader_email})` : ""}`
                        : "Không rõ";
                      return `
                        <div class="admin-item admin-item-stacked">
                          <div class="admin-item-top">
                            <div class="admin-item-info">
                              <div class="admin-item-title-row">
                                <span class="admin-item-title">${escapeHtml(s.title)}</span>
                                <span class="status-pill ${meta.cls}">${meta.label}</span>
                              </div>
                              <div class="admin-item-sub">
                                ${escapeHtml(s.artist)} &middot; Album: ${escapeHtml(s.album_title || "Single")}
                              </div>
                              <div class="admin-item-sub">
                                ${formatTime(s.duration)} &middot; ${escapeHtml(s.file_format)} &middot; ${formatBytes(s.file_size)}
                              </div>
                              <div class="admin-item-sub">
                                Upload bởi: <strong>${escapeHtml(uploaderText)}</strong> &middot; ${escapeHtml(formatDateShort(s.created_at))}
                              </div>
                            </div>
                          </div>
                          <div class="admin-item-actions admin-item-actions-row">
                            <button type="button" class="btn btn-sm" data-sub-preview="${s.id}">Nghe</button>
                            ${
                              s.approval_status !== "approved"
                                ? `<button type="button" class="btn btn-sm btn-approve" data-sub-approve="${s.id}">Duyệt</button>`
                                : ""
                            }
                            ${
                              s.approval_status !== "rejected"
                                ? `<button type="button" class="btn btn-sm btn-danger" data-sub-reject="${s.id}">Từ chối</button>`
                                : ""
                            }
                            <button type="button" class="btn btn-sm" data-sub-edit="${s.id}">Sửa</button>
                            <button type="button" class="btn btn-sm btn-danger" data-sub-delete="${s.id}">Xóa</button>
                          </div>
                        </div>
                      `;
                    })
                    .join("")
                : `<div class="admin-item-sub">Không có bài hát upload nào trong mục này.</div>`
          }
        </div>
      </div>
    `;

    const previewAudio = container.querySelector("#approvalPreviewAudio");
    const previewLabelEl = container.querySelector("#approvalPreviewLabel");

    container.querySelectorAll("[data-sub-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        currentFilter = btn.dataset.subFilter;
        load();
      });
    });

    container.querySelectorAll("[data-sub-preview]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const song = songs.find((s) => s.id === Number(btn.dataset.subPreview));
        if (!song) return;
        previewLabel = `Đang nghe thử: ${song.title} - ${song.artist}`;
        previewSrc = withMediaAuth(song.stream_url);
        previewLabelEl.textContent = previewLabel;
        previewAudio.src = previewSrc;
        previewAudio.play().catch(() => {});
      });
    });

    container.querySelectorAll("[data-sub-approve]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.dataset.subApprove);
        btn.disabled = true;
        try {
          await api.updateSongSubmissionApproval(id, { status: "approved" });
          showToast("Đã duyệt và công khai bài hát!");
          await load();
          if (typeof onChanged === "function") onChanged();
        } catch (err) {
          showToast(err.message, true);
          btn.disabled = false;
        }
      });
    });

    container.querySelectorAll("[data-sub-reject]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.dataset.subReject);
        btn.disabled = true;
        try {
          await api.updateSongSubmissionApproval(id, { status: "rejected" });
          showToast("Đã từ chối bài hát upload");
          await load();
          if (typeof onChanged === "function") onChanged();
        } catch (err) {
          showToast(err.message, true);
          btn.disabled = false;
        }
      });
    });

    container.querySelectorAll("[data-sub-edit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const song = songs.find((s) => s.id === Number(btn.dataset.subEdit));
        if (song && typeof onEditSongModal === "function") onEditSongModal(song);
      });
    });

    container.querySelectorAll("[data-sub-delete]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.dataset.subDelete);
        const song = songs.find((s) => s.id === id);
        if (!song || !confirm(`Xóa vĩnh viễn bài hát "${song.title}" khỏi kho lưu trữ?`)) return;
        btn.disabled = true;
        try {
          await api.deleteSong(id);
          showToast("Đã xóa bài hát");
          await load();
          if (typeof onChanged === "function") onChanged();
        } catch (err) {
          showToast(err.message, true);
          btn.disabled = false;
        }
      });
    });
  };

  load();
}
