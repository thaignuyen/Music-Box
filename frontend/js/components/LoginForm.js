/**
 * Component LoginForm:
 * Hien thi modal dang nhap / dang ky tach biet 2 che do:
 * - Che do 'user': Dang nhap hoac Dang ky tai khoan User nghe nhac public.
 * - Che do 'admin': Dang nhap Admin (neu DB chua co Admin nao -> hien form khoi tao Admin dau tien).
 */

import { api, authStorage } from "../api.js";
import { escapeHtml, showToast } from "../utils.js";

export async function openLoginModal(mode, { onSuccess }) {
  const backdrop = document.getElementById("modalBackdrop");
  const card = document.getElementById("modalCard");
  if (!backdrop || !card) return;

  // Kiem tra he thong da co Admin hay chua (khong hardcode tai khoan Admin)
  let hasAdmin = true;
  if (mode === "admin") {
    try {
      const st = await api.authStatus();
      hasAdmin = Boolean(st.has_admin);
    } catch {
      hasAdmin = true;
    }
  }

  let subTab = mode === "admin" ? (hasAdmin ? "admin_login" : "admin_setup") : "user_login";

  const close = () => {
    backdrop.classList.add("hidden");
    card.innerHTML = "";
  };

  const render = () => {
    const isUserMode = mode === "user";
    const titleMap = {
      user_login: "Đăng nhập User",
      user_register: "Đăng ký tài khoản User",
      admin_login: "Đăng nhập Admin",
      admin_setup: "Khởi tạo tài khoản Admin đầu tiên",
    };

    const tabsHtml = isUserMode
      ? `
        <div class="tab-switch">
          <button type="button" class="tab-btn${subTab === "user_login" ? " active" : ""}" data-tab="user_login">Đăng nhập</button>
          <button type="button" class="tab-btn${subTab === "user_register" ? " active" : ""}" data-tab="user_register">Đăng ký</button>
        </div>
      `
      : "";

    const isRegisterLike = subTab === "user_register" || subTab === "admin_setup";

    card.innerHTML = `
      <div class="modal-header">
        <h3 class="modal-title">${escapeHtml(titleMap[subTab])}</h3>
        <button type="button" class="icon-btn" id="closeModalBtn" aria-label="Đóng">&times;</button>
      </div>
      ${tabsHtml}
      ${
        subTab === "admin_setup"
          ? `<p class="form-label" style="margin-bottom:12px;">Hệ thống chỉ cho phép duy nhất 1 tài khoản Admin. Tạo tài khoản Admin duy nhất để quản lý kho nhạc.</p>`
          : ""
      }
      <form id="authModalForm">
        ${
          isRegisterLike
            ? `
              <div class="form-group">
                <label class="form-label">Tên đăng nhập</label>
                <input class="form-input" name="username" required minlength="3" placeholder="vd: music_lover" />
              </div>
              <div class="form-group">
                <label class="form-label">Email</label>
                <input class="form-input" type="email" name="email" required placeholder="email@example.com" />
              </div>
            `
            : `
              <div class="form-group">
                <label class="form-label">Username hoặc Email</label>
                <input class="form-input" name="identifier" required autocomplete="username" placeholder="Nhập username hoặc email..." />
              </div>
            `
        }
        <div class="form-group">
          <label class="form-label">Mật khẩu</label>
          <input class="form-input" type="password" name="password" required autocomplete="${isRegisterLike ? "new-password" : "current-password"}" minlength="${subTab === "admin_setup" ? 8 : 6}" placeholder="Nhập mật khẩu..." />
        </div>
        ${
          subTab !== "user_register"
            ? `
              <label class="form-group" style="display:flex; align-items:center; gap:8px; cursor:pointer; font-size:13px; color:var(--text-secondary); margin-bottom:14px;">
                <input type="checkbox" name="remember_device" checked style="width:15px; height:15px; accent-color:#fff; cursor:pointer;" />
                <span>Ghi nhớ thiết bị này (lưu Cookie bảo mật, lần sau tự động đăng nhập)</span>
              </label>
            `
            : ""
        }
        <div class="form-error hidden" id="authErrorMsg"></div>
        <div class="form-success hidden" id="authSuccessMsg"></div>
        <button type="submit" class="btn btn-primary" style="width:100%; border-radius:8px;">
          ${subTab === "user_register" ? "Tạo tài khoản User" : subTab === "admin_setup" ? "Tạo tài khoản Admin" : "Đăng nhập"}
        </button>
      </form>
    `;

    card.querySelector("#closeModalBtn").addEventListener("click", close);
    card.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        subTab = btn.dataset.tab;
        render();
      });
    });

    // Xu ly gui form dang nhap / dang ky / setup admin
    const form = card.querySelector("#authModalForm");
    const errEl = card.querySelector("#authErrorMsg");
    const okEl = card.querySelector("#authSuccessMsg");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      errEl.classList.add("hidden");
      okEl.classList.add("hidden");
      const fd = new FormData(form);

      try {
        let data;
        if (subTab === "user_register") {
          data = await api.register({
            username: fd.get("username"),
            email: fd.get("email"),
            password: fd.get("password"),
          });
        } else if (subTab === "admin_setup") {
          data = await api.setupAdmin({
            username: fd.get("username"),
            email: fd.get("email"),
            password: fd.get("password"),
            remember_device: fd.get("remember_device") === "on",
          });
        } else {
          data = await api.login({
            identifier: fd.get("identifier"),
            password: fd.get("password"),
            expected_role: mode === "admin" ? "admin" : null,
            remember_device: fd.get("remember_device") === "on",
          });
        }

        // Neu tai khoan dang ky moi dang cho Admin phe duyet -> thong bao ro rang, chua cap session
        if (data.pending_approval) {
          const msg =
            data.message ||
            "Đăng ký thành công! Tài khoản của bạn đang chờ Admin phê duyệt trước khi đăng nhập.";
          okEl.textContent = msg;
          okEl.classList.remove("hidden");
          form.reset();
          showToast("Đăng ký thành công! Đang chờ Admin duyệt.");
          return;
        }

        authStorage.saveSession(data);
        showToast(`Xin chào, ${data.user.username}!`);
        close();
        if (typeof onSuccess === "function") onSuccess(data.user);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove("hidden");
      }
    });
  };

  // Click ra ngoai nen toi de dong modal
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close();
  };

  render();
  backdrop.classList.remove("hidden");
}
