/**
 * Component AdminSidebar:
 * Thanh dieu huong ben trai trong Admin Panel gom 6 tab theo dung thu tu:
 * 1. Quan ly Nhac
 * 2. Quan ly Album
 * 3. Duyet thanh vien (kem huy hieu so luong cho duyet)
 * 4. Duyet nhac upload (kem huy hieu so luong cho duyet)
 * 5. Thong ke
 * 6. Cai dat
 */

import { escapeHtml } from "../utils.js";

const ADMIN_TABS = [
  { id: "music", label: "Quản lý Nhạc" },
  { id: "albums", label: "Quản lý Album" },
  { id: "members", label: "Duyệt thành viên", badgeKey: "pendingMembers" },
  { id: "song_approvals", label: "Duyệt nhạc upload", badgeKey: "pendingSongs" },
  { id: "stats", label: "Thống kê", badgeKey: "quotaAlerts" },
  { id: "settings", label: "Cài đặt" },
];

export function renderAdminSidebar(container, activeTab, onSelectTab, badges = {}) {
  container.innerHTML = "";

  ADMIN_TABS.forEach((tab) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `admin-nav-btn${activeTab === tab.id ? " active" : ""}`;
    btn.dataset.adminTab = tab.id;

    const count = tab.badgeKey ? Number(badges[tab.badgeKey] || 0) : 0;
    const badgeHtml =
      count > 0 ? `<span class="admin-nav-badge" aria-label="${count} chờ duyệt">${count}</span>` : "";

    btn.innerHTML = `<span class="admin-nav-label">${escapeHtml(tab.label)}</span>${badgeHtml}`;
    btn.addEventListener("click", () => onSelectTab(tab.id));
    container.appendChild(btn);
  });
}
