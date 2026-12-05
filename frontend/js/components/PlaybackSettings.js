/**
 * Component PlaybackSettings:
 * Cai dat "Phat tren nen" cho dien thoai (khong dung Hinh trong hinh / PiP):
 * - Giu nhac phat khi khoa man hinh hoac chuyen tab/ung dung tren dien thoai.
 * - Dong bo nut dieu khien tren man hinh khoa (Media Session API).
 * - Neu tat, nhac se tu dong tam dung khi an trinh duyet hoac khoa man hinh.
 */

import { showToast } from "../utils.js";

export function renderBackgroundPlaybackSetting(container, { enabled, onToggle } = {}) {
  if (!container) return;

  let isEnabled = Boolean(enabled);

  const render = () => {
    container.innerHTML = `
      <div class="admin-section-block">
        <div class="greeting-settings-head">
          <div>
            <div class="admin-block-title" style="margin-bottom:2px;">Phát trên nền</div>
            <div class="admin-item-sub" style="white-space:normal;">
              Tiếp tục phát nhạc khi tắt màn hình hoặc chuyển ứng dụng trên điện thoại (không dùng Hình trong hình) và hiển thị điều khiển trên màn hình khóa.
            </div>
          </div>
          <label class="toggle-switch" title="${isEnabled ? "Đang bật phát trên nền" : "Đang tắt phát trên nền"}">
            <input type="checkbox" id="backgroundPlaybackToggle" ${isEnabled ? "checked" : ""} />
            <span class="toggle-slider"></span>
          </label>
        </div>
        <div class="admin-item-sub" style="white-space:normal; margin-top:8px;">
          Trạng thái: <strong>${isEnabled ? "Đang bật" : "Đang tắt (tạm dừng khi ẩn trang)"}</strong>
        </div>
      </div>
    `;

    const toggleEl = container.querySelector("#backgroundPlaybackToggle");
    toggleEl.addEventListener("change", () => {
      isEnabled = Boolean(toggleEl.checked);
      if (typeof onToggle === "function") {
        onToggle(isEnabled);
      }
      showToast(isEnabled ? "Đã bật phát trên nền" : "Đã tắt phát trên nền");
      render();
    });
  };

  render();
}
