/**
 * Component AlbumCarousel:
 * Hien thi hang album keo ngang muot ma voi:
 * - Drag-to-scroll (giu chuot keo ngang)
 * - Nut mui ten trai/phai < >
 * - Cham trang thai (pagination dots) phia duoi
 */

import { createAlbumCard } from "./AlbumCard.js";

export function renderAlbumCarousel(container, albums, { selectedAlbumId, onSelectAlbum, onPlayAlbum }) {
  container.innerHTML = "";

  // Trang thai rong khi thu vien chua co album nao (khong dung mock data)
  if (!albums.length) {
    container.innerHTML = `
      <div class="empty-state">
        <strong>Chưa có album nào</strong>
        Đăng nhập bằng Admin để tạo album và tải nhạc lên kho lưu trữ.
      </div>
    `;
    return;
  }

  const wrapper = document.createElement("div");
  wrapper.className = "carousel-wrapper";

  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "carousel-arrow prev";
  prevBtn.setAttribute("aria-label", "Album trước");
  prevBtn.innerHTML = "&#8249;";

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "carousel-arrow next";
  nextBtn.setAttribute("aria-label", "Album tiếp theo");
  nextBtn.innerHTML = "&#8250;";

  const track = document.createElement("div");
  track.className = "carousel-track";

  // Chen tung AlbumCard vao hang keo ngang
  albums.forEach((album) => {
    const card = createAlbumCard(album, {
      isSelected: Number(selectedAlbumId) === Number(album.id),
      onSelect: (alb) => {
        // Neu nguoi dung vua keo ngang (drag) thi bo qua click ngoai y muon
        if (track.dataset.wasDragging === "1") return;
        onSelectAlbum(alb);
      },
      onPlayAlbum,
    });
    track.appendChild(card);
  });

  const dotsWrap = document.createElement("div");
  dotsWrap.className = "carousel-dots";

  wrapper.appendChild(prevBtn);
  wrapper.appendChild(track);
  wrapper.appendChild(nextBtn);
  wrapper.appendChild(dotsWrap);
  container.appendChild(wrapper);

  // --- Logic 1: Nut mui ten cuon ngang muot ---
  prevBtn.addEventListener("click", () => {
    track.scrollBy({ left: -380, behavior: "smooth" });
  });
  nextBtn.addEventListener("click", () => {
    track.scrollBy({ left: 380, behavior: "smooth" });
  });

  // --- Logic 2: Keo chuot de cuon ngang (Drag-to-scroll) ---
  let isDown = false;
  let startX = 0;
  let scrollStart = 0;

  const stopDragging = () => {
    if (!isDown) return;
    isDown = false;
    track.classList.remove("dragging");
    setTimeout(() => {
      track.dataset.wasDragging = "0";
    }, 50);
  };

  track.addEventListener("mousedown", (e) => {
    isDown = true;
    track.dataset.wasDragging = "0";
    track.classList.add("dragging");
    startX = e.pageX - track.offsetLeft;
    scrollStart = track.scrollLeft;
    window.addEventListener("mouseup", stopDragging, { once: true });
  });

  track.addEventListener("mouseleave", stopDragging);

  track.addEventListener("mousemove", (e) => {
    if (!isDown) return;
    e.preventDefault();
    const x = e.pageX - track.offsetLeft;
    const delta = x - startX;
    if (Math.abs(delta) > 6) track.dataset.wasDragging = "1";
    track.scrollLeft = scrollStart - delta * 1.25;
  });

  // --- Logic 3: Cap nhat cac cham pagination dots theo vi tri cuon ---
  const renderDots = () => {
    const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
    const pageCount = maxScroll <= 0 ? 1 : Math.min(6, Math.ceil(track.scrollWidth / Math.max(track.clientWidth, 1)));
    const ratio = maxScroll > 0 ? track.scrollLeft / maxScroll : 0;
    const activeIndex = Math.min(pageCount - 1, Math.round(ratio * (pageCount - 1)));

    dotsWrap.innerHTML = "";
    for (let i = 0; i < pageCount; i++) {
      const dot = document.createElement("button");
      dot.type = "button";
      dot.className = `carousel-dot${i === activeIndex ? " active" : ""}`;
      dot.setAttribute("aria-label", `Trang album ${i + 1}`);
      dot.addEventListener("click", () => {
        const targetLeft = pageCount > 1 ? (i / (pageCount - 1)) * maxScroll : 0;
        track.scrollTo({ left: targetLeft, behavior: "smooth" });
      });
      dotsWrap.appendChild(dot);
    }
  };

  track.addEventListener("scroll", renderDots, { passive: true });
  requestAnimationFrame(renderDots);
}
