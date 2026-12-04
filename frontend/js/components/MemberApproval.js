/**
 * Component MemberApproval:
 * Tab "Duyet thanh vien" trong Admin Panel (nam duoi Quan ly Album, tren Thong ke):
 * - Loc theo trang thai: Cho duyet, Da duyet, Tu choi, Tat ca.
 * - Xem thong tin thanh vien (username, email, ngay dang ky, so bai da tai len).
 * - Duyet, Tu choi / Khoa, Duyet lai hoac Xoa thanh vien.
 */

import { api } from "../api.js";
import { escapeHtml, formatDateShort, showToast } from "../utils.js";

const STATUS_META = {
  pending: { label: "Chờ duyệt", cls: "status-pending" },
  approved: { label: "Đã duyệt", cls: "status-approved" },
  rejected: { label: "Từ chối", cls: "status-rejected" },
};

export function renderMemberApproval(container, { initialFilter = "pending", onChanged } = {}) {
  let currentFilter = initialFilter;
  let members = [];
  let counts = { total: 0, pending: 0, approved: 0, rejected: 0 };
  let loading = true;
  let errorMsg = "";

  const load = async () => {
    loading = true;
    errorMsg = "";
    render();
    try {
      const res = await api.adminMembers(currentFilter);
      members = res.members || [];
      counts = res.counts || counts;
    } catch (err) {
      errorMsg = err.message || "Không thể tải danh sách thành viên";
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
        <div class="admin-block-title">Duyệt Thành Viên</div>
        <div class="admin-item-sub" style="white-space:normal; margin-bottom:10px;">
          Tài khoản thành viên đăng ký mới sẽ ở trạng thái <strong>Chờ duyệt</strong> cho đến khi Admin phê duyệt.
        </div>

        <div class="filter-pills">
          ${filters
            .map(
              (f) => `
            <button
              type="button"
              class="filter-pill${currentFilter === f.id ? " active" : ""}"
              data-member-filter="${f.id}"
            >${escapeHtml(f.label)}</button>
          `
            )
            .join("")}
        </div>

        ${errorMsg ? `<div class="form-error">${escapeHtml(errorMsg)}</div>` : ""}

        <div class="admin-item-list">
          ${
            loading
              ? `<div class="admin-item-sub">Đang tải danh sách thành viên...</div>`
              : members.length
                ? members
                    .map((m) => {
                      const meta = STATUS_META[m.approval_status] || STATUS_META.pending;
                      return `
                        <div class="admin-item admin-item-stacked">
                          <div class="admin-item-top">
                            <div class="admin-item-info">
                              <div class="admin-item-title-row">
                                <span class="admin-item-title">${escapeHtml(m.username)}</span>
                                <span class="status-pill ${meta.cls}">${meta.label}</span>
                              </div>
                              <div class="admin-item-sub">${escapeHtml(m.email)}</div>
                              <div class="admin-item-sub">
                                Đăng ký: ${escapeHtml(formatDateShort(m.created_at))} &middot; ${m.upload_count} bài upload
                              </div>
                            </div>
                          </div>
                          <div class="admin-item-actions admin-item-actions-row">
                            ${
                              m.approval_status !== "approved"
                                ? `<button type="button" class="btn btn-sm btn-approve" data-approve-member="${m.id}">Duyệt</button>`
                                : ""
                            }
                            ${
                              m.approval_status !== "rejected"
                                ? `<button type="button" class="btn btn-sm btn-danger" data-reject-member="${m.id}">${m.approval_status === "approved" ? "Khóa / Hủy duyệt" : "Từ chối"}</button>`
                                : ""
                            }
                            <button type="button" class="btn btn-sm btn-danger" data-delete-member="${m.id}">Xóa</button>
                          </div>
                        </div>
                      `;
                    })
                    .join("")
                : `<div class="admin-item-sub">Không có thành viên nào trong mục này.</div>`
          }
        </div>
      </div>
    `;

    // Chuyen bo loc trang thai
    container.querySelectorAll("[data-member-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        currentFilter = btn.dataset.memberFilter;
        load();
      });
    });

    // Nut Duyet thanh vien
    container.querySelectorAll("[data-approve-member]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.dataset.approveMember);
        btn.disabled = true;
        try {
          await api.updateMemberApproval(id, "approved");
          showToast("Đã duyệt tài khoản thành viên");
          await load();
          if (typeof onChanged === "function") onChanged();
        } catch (err) {
          showToast(err.message, true);
          btn.disabled = false;
        }
      });
    });

    // Nut Tu choi / Khoa thanh vien
    container.querySelectorAll("[data-reject-member]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.dataset.rejectMember);
        btn.disabled = true;
        try {
          await api.updateMemberApproval(id, "rejected");
          showToast("Đã từ chối / khóa tài khoản thành viên");
          await load();
          if (typeof onChanged === "function") onChanged();
        } catch (err) {
          showToast(err.message, true);
          btn.disabled = false;
        }
      });
    });

    // Nut Xoa thanh vien
    container.querySelectorAll("[data-delete-member]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.dataset.deleteMember);
        const target = members.find((m) => m.id === id);
        if (!target || !confirm(`Xóa vĩnh viễn tài khoản thành viên "${target.username}"?`)) return;
        btn.disabled = true;
        try {
          await api.deleteMember(id);
          showToast("Đã xóa tài khoản thành viên");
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
