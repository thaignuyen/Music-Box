/**
 * Component AlbumCarousel (su dung AccordionGallery + GSAP):
 * Hien thi khu vuc Album Nhac dang Accordion Gallery:
 * - Hieu ung animation (gian no flexGrow, 3D tilt, parallax, grayscale -> full color,
 *   stagger caption) chi kich hoat rieng khi tuong tac hoac chon album Nhac Remix.
 * - Cac album khac (vd: Code, Nhac Tet) giu bo cuc phang, deu nhau, mau goc va chon ngay khi click.
 * - Ho tro mui ten < >, cham chi bao, ban phim va sliding window khi co > 7 album.
 */

import { withMediaAuth } from "../api.js";
import { mountAccordionGallery } from "./AccordionGallery.js?v=2";

const MAX_VISIBLE_PANELS = 7;
const containerStates = new WeakMap();

/** Chi bat animation AccordionGallery rieng cho album Nhac Remix */
function isRemixAlbum(album) {
  if (!album) return false;
  return String(album.title || "").trim().toLowerCase().includes("remix");
}

function buildAlbumsFingerprint(albums) {
  return albums
    .map(
      (a) =>
        `${a.id}|${a.title ?? ""}|${a.artist ?? ""}|${a.song_count ?? 0}|${a.cover_url ?? ""}|${a.is_public ? 1 : 0}`
    )
    .join("||");
}

function buildAlbumMeta(album) {
  const parts = [];
  if (album.artist) parts.push(album.artist);
  parts.push(`${Number(album.song_count || 0)} bài hát`);
  return parts.join(" • ");
}

function clampWindowStart(activeGlobal, totalCount, maxVisible) {
  if (totalCount <= maxVisible) return 0;
  const anchor = activeGlobal >= 0 ? activeGlobal : 0;
  const half = Math.floor(maxVisible / 2);
  return Math.max(0, Math.min(totalCount - maxVisible, anchor - half));
}

export function renderAlbumCarousel(container, albums, { selectedAlbumId, onSelectAlbum, onPlayAlbum }) {
  const prevState = containerStates.get(container);

  // Trang thai rong khi thu vien chua co album nao (khong dung mock data)
  if (!albums.length) {
    if (prevState) {
      prevState.destroy();
      containerStates.delete(container);
    }
    container.innerHTML = `
      <div class="empty-state">
        <strong>Chưa có album nào</strong>
        Đăng nhập bằng Admin để tạo album và tải nhạc lên kho lưu trữ.
      </div>
    `;
    return;
  }

  const fingerprint = buildAlbumsFingerprint(albums);
  const selectedIndex =
    selectedAlbumId !== null && selectedAlbumId !== undefined
      ? albums.findIndex((a) => Number(a.id) === Number(selectedAlbumId))
      : -1;

  // Neu danh sach album khong doi, cap nhat trang thai chon ngay tai cho (khong nhap nhay / ngat animation)
  if (prevState && prevState.fingerprint === fingerprint) {
    prevState.callbacks.onSelectAlbum = onSelectAlbum;
    prevState.callbacks.onPlayAlbum = onPlayAlbum;
    prevState.syncSelection(selectedAlbumId, selectedIndex);
    return;
  }

  // Don dep instance cu truoc khi dung moi
  if (prevState) {
    prevState.destroy();
    containerStates.delete(container);
  }

  container.innerHTML = "";

  const callbacks = { onSelectAlbum, onPlayAlbum };
  const totalCount = albums.length;

  // Chi mac dinh mo hieu ung accordion neu album dang chon la album Remix; nguoc lai de trang thai phang deu (-1)
  const initialGlobal =
    selectedIndex >= 0 && isRemixAlbum(albums[selectedIndex]) ? selectedIndex : -1;

  let activeGlobal = initialGlobal;
  let currentSelectedId = selectedAlbumId;
  let windowStart = clampWindowStart(
    selectedIndex >= 0 ? selectedIndex : 0,
    totalCount,
    MAX_VISIBLE_PANELS
  );
  let galleryInstance = null;

  const shell = document.createElement("div");
  shell.className = "ag-shell";

  const stage = document.createElement("div");
  stage.className = "ag-stage";

  let prevBtn = null;
  let nextBtn = null;
  let dotsWrap = null;
  let dotEls = [];

  if (totalCount > 1) {
    prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "ag-nav-btn prev";
    prevBtn.setAttribute("aria-label", "Album trước");
    prevBtn.innerHTML = "&#8249;";

    nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "ag-nav-btn next";
    nextBtn.setAttribute("aria-label", "Album tiếp theo");
    nextBtn.innerHTML = "&#8250;";

    dotsWrap = document.createElement("div");
    dotsWrap.className = "ag-dots";
    dotsWrap.setAttribute("role", "tablist");
    dotsWrap.setAttribute("aria-label", "Chọn album hiển thị");

    shell.appendChild(prevBtn);
    shell.appendChild(stage);
    shell.appendChild(nextBtn);
    shell.appendChild(dotsWrap);
  } else {
    shell.appendChild(stage);
  }

  container.appendChild(shell);

  const updateDotsUI = () => {
    dotEls.forEach((dot, idx) => {
      const isAct = activeGlobal >= 0 && idx === activeGlobal;
      const isSel =
        currentSelectedId !== null &&
        currentSelectedId !== undefined &&
        Number(albums[idx].id) === Number(currentSelectedId);
      dot.classList.toggle("active", isAct);
      dot.classList.toggle("selected", isSel);
      dot.setAttribute("aria-selected", isAct || isSel ? "true" : "false");
    });
  };

  const mountWindow = () => {
    if (galleryInstance) {
      galleryInstance.destroy();
      galleryInstance = null;
    }
    stage.innerHTML = "";

    const visibleAlbums =
      totalCount > MAX_VISIBLE_PANELS
        ? albums.slice(windowStart, windowStart + MAX_VISIBLE_PANELS)
        : albums;

    const items = visibleAlbums.map((album) => ({
      id: album.id,
      image: album.cover_url ? withMediaAuth(album.cover_url) : "",
      label: album.title,
      meta: buildAlbumMeta(album),
      alt: album.title,
      isPrivate: !album.is_public,
      isSelected:
        currentSelectedId !== null &&
        currentSelectedId !== undefined &&
        Number(album.id) === Number(currentSelectedId),
      animated: isRemixAlbum(album),
      album,
    }));

    const localDefault =
      activeGlobal >= 0 &&
      activeGlobal >= windowStart &&
      activeGlobal < windowStart + items.length
        ? activeGlobal - windowStart
        : -1;

    galleryInstance = mountAccordionGallery(stage, {
      items,
      defaultIndex: localDefault,
      accentColor: "#ffffff",
      overlayColor: "#060010",
      textColor: "#ffffff",
      height: 340,
      gap: 10,
      radius: 16,
      expandRatio: 0.52,
      orientation: "horizontal",
      duration: 0.6,
      ease: "power3.out",
      parallax: 0.5,
      tilt: 8,
      stagger: 0.06,
      trigger: "hover",
      showLabels: true,
      grayscale: true,
      onActiveChange: (localIdx) => {
        activeGlobal = localIdx >= 0 ? windowStart + localIdx : -1;
        updateDotsUI();
      },
      onSelect: (item) => {
        if (typeof callbacks.onSelectAlbum === "function") {
          callbacks.onSelectAlbum(item.album);
        }
      },
      onPlay: (item) => {
        if (typeof callbacks.onPlayAlbum === "function") {
          callbacks.onPlayAlbum(item.album);
        }
      },
    });
  };

  const resetActive = () => {
    activeGlobal = -1;
    if (galleryInstance) galleryInstance.setActive(-1, true);
    updateDotsUI();
  };

  const goToGlobalIndex = (targetIdx) => {
    if (totalCount <= 0) return;

    const wrapped = ((targetIdx % totalCount) + totalCount) % totalCount;
    activeGlobal = wrapped;

    const visibleEnd = windowStart + Math.min(totalCount, MAX_VISIBLE_PANELS);
    if (totalCount > MAX_VISIBLE_PANELS && (wrapped < windowStart || wrapped >= visibleEnd)) {
      windowStart = clampWindowStart(wrapped, totalCount, MAX_VISIBLE_PANELS);
      mountWindow();
    } else if (galleryInstance) {
      galleryInstance.setActive(wrapped - windowStart, true);
    }
    updateDotsUI();
  };

  if (dotsWrap) {
    dotEls = albums.map((album, idx) => {
      const dot = document.createElement("button");
      dot.type = "button";
      dot.className = "ag-dot";
      dot.title = album.title;
      dot.setAttribute("role", "tab");
      dot.setAttribute("aria-label", `Xem album ${album.title}`);
      dot.addEventListener("click", () => goToGlobalIndex(idx));
      dotsWrap.appendChild(dot);
      return dot;
    });
  }

  if (prevBtn) {
    prevBtn.addEventListener("click", () => {
      const base = activeGlobal >= 0 ? activeGlobal : 0;
      goToGlobalIndex(base - 1);
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener("click", () => {
      const base = activeGlobal >= 0 ? activeGlobal : -1;
      goToGlobalIndex(base + 1);
    });
  }

  mountWindow();
  updateDotsUI();

  containerStates.set(container, {
    fingerprint,
    callbacks,
    syncSelection(nextSelectedId, nextSelectedIndex) {
      currentSelectedId = nextSelectedId;
      if (galleryInstance) {
        galleryInstance.updateSelection(
          (item) =>
            nextSelectedId !== null &&
            nextSelectedId !== undefined &&
            Number(item.id) === Number(nextSelectedId)
        );
      }

      if (nextSelectedIndex >= 0 && isRemixAlbum(albums[nextSelectedIndex])) {
        if (activeGlobal !== nextSelectedIndex) {
          goToGlobalIndex(nextSelectedIndex);
        }
      } else if (nextSelectedIndex >= 0 && !isRemixAlbum(albums[nextSelectedIndex])) {
        // Chon album khong phai Remix -> dam bao tat hieu ung accordion
        resetActive();
      } else if (galleryInstance && !galleryInstance.root.matches(":hover")) {
        // Quay ve trang chu (#home) khi khong hover Remix -> thu ve trang thai phang deu
        resetActive();
      }

      updateDotsUI();
    },
    destroy() {
      if (galleryInstance) {
        galleryInstance.destroy();
        galleryInstance = null;
      }
    },
  });
}
