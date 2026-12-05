/**
 * Component AccordionGallery (Vanilla JS + GSAP port tu React Bits <AccordionGallery />):
 * - Ho tro che do animation cho toan bo panel HOAC chi dinh rieng tung item (`item.animated`):
 *   - Khi tuong tac voi item co `animated !== false`: kich hoat day du hieu ung GSAP
 *     (gian no flexGrow, 3D tilt rotateY/rotateX, internal parallax drift,
 *     grayscale + dim tren cac panel con lai, stagger reveal caption & nut Play).
 *   - Khi o trang thai nghi hoac tuong tac voi item thuong (`animated === false`):
 *     cac panel giu bo cuc phang, deu nhau, giu mau goc va khong chay hieu ung accordion.
 */

import { escapeHtml, ICONS } from "../utils.js";

/**
 * Khoi tao va gan AccordionGallery vao container.
 * @param {HTMLElement} container
 * @param {Object} options
 */
export function mountAccordionGallery(
  container,
  {
    items = [],
    defaultIndex = -1,
    accentColor = "#ffffff",
    overlayColor = "#060010",
    textColor = "#ffffff",
    height = 460,
    gap = 10,
    radius = 16,
    expandRatio = 0.52,
    orientation = "horizontal",
    duration = 0.6,
    ease = "power3.out",
    parallax = 0.5,
    tilt = 8,
    stagger = 0.06,
    trigger = "hover",
    showLabels = true,
    grayscale = true,
    className = "",
    ariaLabel = "Album nhạc accordion gallery",
    onActiveChange = null,
    onSelect = null,
    onPlay = null,
  } = {}
) {
  const gsap = typeof window !== "undefined" ? window.gsap : null;
  const vertical = orientation === "vertical";
  const count = items.length;

  const isItemAnimated = (idx) => {
    const item = items[idx];
    return Boolean(item && item.animated !== false);
  };

  // Neu chi co 1 so item duoc bat animation (vd: chi rieng Nhac Remix),
  // chi engage hieu ung accordion khi item dang active co `animated !== false`.
  const hasSelectiveAnimation = items.some((it) => it && it.animated === false);

  let active =
    count > 0 && defaultIndex >= 0
      ? Math.min(Math.max(defaultIndex, 0), count - 1)
      : hasSelectiveAnimation
        ? -1
        : 0;

  let tl = null;
  let firstRun = true;
  let mediaSize = 320;
  let nonAnimatedMediaSize = 320;
  let lastMeasuredTotal = -1;
  let lastMobileMode = null;
  let scrollRafId = 0;
  let destroyed = false;
  let engagedByPointer = false;

  const isMobileCarousel = () =>
    !vertical && typeof window !== "undefined" && window.innerWidth <= 768;

  const prefersReduced =
    typeof window !== "undefined" && window.matchMedia
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false;

  const isEngaged = () => active >= 0 && active < count && isItemAnimated(active);

  const root = document.createElement("div");
  root.className = `accordion-gallery${vertical ? " accordion-gallery--vertical" : ""}${className ? ` ${className}` : ""}`;
  root.style.setProperty("--ag-accent", accentColor);
  root.style.setProperty("--ag-overlay", overlayColor);
  root.style.setProperty("--ag-text", textColor);
  root.style.setProperty("--ag-gap", `${gap}px`);
  root.style.setProperty("--ag-radius", `${radius}px`);
  if (!isMobileCarousel()) {
    root.style.height = vertical ? `${Math.round(height * 1.6)}px` : `${height}px`;
  }
  root.setAttribute("role", "list");
  root.setAttribute("aria-label", ariaLabel);

  const panelRefs = [];
  const mediaRefs = [];
  const overlayRefs = [];
  const barRefs = [];
  const textGroupRefs = [];
  const playRefs = [];

  const syncRootStateClasses = (engaged) => {
    const mobile = isMobileCarousel();
    root.classList.toggle("accordion-gallery--mobile", mobile);
    root.classList.toggle("accordion-gallery--engaged", !mobile && engaged);
    root.classList.toggle("accordion-gallery--calm", mobile || !engaged);
  };

  const clearMobileInlineStyles = () => {
    panelRefs.forEach((panel, i) => {
      if (!panel) return;
      panel.classList.remove("ag-panel--active");
      panel.removeAttribute("aria-current");
      if (gsap) {
        gsap.set(panel, { clearProps: "flexGrow,rotateX,rotateY,transform,--ag-dim" });
        if (overlayRefs[i]) gsap.set(overlayRefs[i], { clearProps: "--ag-dim" });
        if (mediaRefs[i]) gsap.set(mediaRefs[i], { clearProps: "transform,x,y,xPercent,yPercent,--ag-gray,--ag-dim" });
        if (barRefs[i]) gsap.set(barRefs[i], { clearProps: "opacity,x,transform" });
        if (textGroupRefs[i]) gsap.set(textGroupRefs[i], { clearProps: "opacity,x,transform" });
        if (playRefs[i]) gsap.set(playRefs[i], { clearProps: "opacity,x,transform" });
      } else {
        panel.style.flexGrow = "";
        panel.style.removeProperty("--ag-dim");
        if (mediaRefs[i]) {
          mediaRefs[i].style.transform = "";
          mediaRefs[i].style.removeProperty("--ag-gray");
        }
        if (barRefs[i]) barRefs[i].style.opacity = "";
        if (textGroupRefs[i]) textGroupRefs[i].style.opacity = "";
        if (playRefs[i]) playRefs[i].style.opacity = "";
      }
    });
  };

  const applyLayout = (animate) => {
    if (destroyed || !panelRefs.length) return;

    const mobile = isMobileCarousel();
    const engaged = isEngaged();
    syncRootStateClasses(engaged);

    if (mobile) {
      if (tl) {
        tl.kill();
        tl = null;
      }
      root.style.height = "";
      clearMobileInlineStyles();
      return;
    }

    root.style.height = vertical ? `${Math.round(height * 1.6)}px` : `${height}px`;

    const r = Math.min(Math.max(expandRatio, 0.2), 0.9);
    const grow = count > 1 ? (r * (count - 1)) / (1 - r) : 1;
    const isMobileStacked = false;

    if (tl) tl.kill();
    const dur = animate && !prefersReduced ? duration : 0;

    if (!gsap) {
      panelRefs.forEach((panel, i) => {
        if (!panel) return;
        const isActive = engaged && i === active;
        panel.classList.toggle("ag-panel--active", isActive);
        panel.style.flexGrow = String(engaged ? (isActive ? grow : 1) : 1);
        panel.style.setProperty("--ag-dim", engaged ? (isActive ? "0" : "0.35") : "0");
        const media = mediaRefs[i];
        if (media) {
          media.style.transform = "translate(-50%, -50%)";
          media.style.setProperty("--ag-gray", engaged && grayscale && !isActive ? "1" : "0");
        }
        const bar = barRefs[i];
        const textGroup = textGroupRefs[i];
        const playBtn = playRefs[i];
        if (!engaged) {
          if (bar) bar.style.opacity = "";
          if (textGroup) textGroup.style.opacity = "1";
          if (playBtn) playBtn.style.opacity = "";
        } else {
          [bar, textGroup, playBtn].forEach((el) => {
            if (el) el.style.opacity = isActive ? "1" : "0";
          });
        }
      });
      return;
    }

    tl = gsap.timeline();

    // --- Trang thai binh thuong (khong tuong tac voi album Remix): phang, deu nhau, khong animation accordion ---
    if (!engaged) {
      panelRefs.forEach((panel, i) => {
        if (!panel) return;
        const media = mediaRefs[i];
        const overlay = overlayRefs[i];
        const bar = barRefs[i];
        const textGroup = textGroupRefs[i];
        const playBtn = playRefs[i];

        panel.classList.remove("ag-panel--active");
        panel.removeAttribute("aria-current");

        const rotProp = vertical ? { rotateX: 0 } : { rotateY: 0 };
        tl.to(
          panel,
          {
            flexGrow: 1,
            ...rotProp,
            "--ag-dim": 0,
            duration: dur,
            ease,
          },
          0
        );

        if (overlay) {
          tl.to(overlay, { "--ag-dim": 0, duration: dur, ease }, 0);
        }

        if (media) {
          tl.to(
            media,
            {
              xPercent: -50,
              yPercent: -50,
              x: 0,
              y: 0,
              "--ag-gray": 0,
              "--ag-dim": 0,
              duration: dur,
              ease,
            },
            0
          );
        }

        if (showLabels && bar && textGroup) {
          tl.to(bar, { opacity: 0.55, x: 0, duration: dur * 0.75, ease }, 0);
          tl.to(textGroup, { opacity: 1, x: 0, duration: dur * 0.75, ease }, 0);
        }

        if (playBtn) {
          gsap.set(playBtn, { clearProps: "opacity,x" });
        }
      });
      return;
    }

    // --- Trang thai kich hoat AccordionGallery (khi tuong tac voi album Remix) ---
    panelRefs.forEach((panel, i) => {
      if (!panel) return;
      const isActive = i === active;
      const media = mediaRefs[i];
      const overlay = overlayRefs[i];
      const bar = barRefs[i];
      const textGroup = textGroupRefs[i];
      const playBtn = playRefs[i];

      panel.classList.toggle("ag-panel--active", isActive);
      if (isActive) {
        panel.setAttribute("aria-current", "true");
      } else {
        panel.removeAttribute("aria-current");
      }

      const rot = isActive || isMobileStacked ? 0 : i < active ? tilt : -tilt;
      const rotProp = vertical ? { rotateX: -rot } : { rotateY: rot };

      tl.to(
        panel,
        {
          flexGrow: isActive ? grow : 1,
          ...rotProp,
          "--ag-dim": isActive ? 0 : 0.35,
          duration: dur,
          ease,
        },
        0
      );

      if (overlay) {
        tl.to(overlay, { "--ag-dim": isActive ? 0 : 0.35, duration: dur, ease }, 0);
      }

      if (media) {
        const panelMediaSize = isItemAnimated(i) ? mediaSize : nonAnimatedMediaSize;
        const drift = Math.max(-1.5, Math.min(1.5, active - i));
        const shift = isMobileStacked ? 0 : drift * parallax * panelMediaSize * 0.06;
        const gray = grayscale ? (isActive ? 0 : 1) : 0;
        tl.to(
          media,
          {
            xPercent: -50,
            yPercent: -50,
            x: vertical ? 0 : isActive ? 0 : shift,
            y: vertical ? (isActive ? 0 : shift) : 0,
            "--ag-gray": gray,
            "--ag-dim": isActive ? 0 : 0.35,
            duration: dur,
            ease,
          },
          0
        );
      }

      if (showLabels && bar && textGroup) {
        const revealEls = playBtn ? [bar, textGroup, playBtn] : [bar, textGroup];
        if (isActive) {
          if (dur > 0) {
            gsap.set(revealEls, { x: -10 });
          }
          tl.to(
            revealEls,
            {
              opacity: 1,
              x: 0,
              duration: dur,
              ease,
              stagger: prefersReduced ? 0 : stagger,
            },
            0
          );
        } else {
          tl.to(revealEls, { opacity: 0, x: -14, duration: dur * 0.6, ease }, 0);
        }
      }
    });
  };

  const setActive = (nextIndex, animate = true, { fromPointer = false, scrollIntoView = true } = {}) => {
    if (destroyed || count === 0) return;
    const normalized =
      nextIndex < 0 ? -1 : Math.min(Math.max(nextIndex, 0), count - 1);

    const prevEngaged = isEngaged();
    const prevActive = active;
    active = normalized;
    const nextEngaged = isEngaged();
    engagedByPointer = nextEngaged && fromPointer;

    if (isMobileCarousel()) {
      if (scrollIntoView && normalized >= 0 && panelRefs[normalized]) {
        root.scrollTo({
          left: Math.max(0, panelRefs[normalized].offsetLeft - 2),
          behavior: animate && !prefersReduced ? "smooth" : "auto",
        });
      }
      if (prevActive !== active || firstRun) {
        firstRun = false;
        if (typeof onActiveChange === "function") {
          onActiveChange(active, active >= 0 ? items[active] : null);
        }
      }
      return;
    }

    if (prevActive === active && prevEngaged === nextEngaged && !firstRun) return;

    // Chi chay animation GSAP khi vao/thoat trang thai Remix (tranh chay animation thua giua cac album thuong)
    const shouldAnimate = animate && !firstRun && (prevEngaged || nextEngaged);
    applyLayout(shouldAnimate);
    firstRun = false;

    if (typeof onActiveChange === "function") {
      onActiveChange(active, active >= 0 ? items[active] : null);
    }
  };

  // Dung DOM cho tung panel
  items.forEach((item, i) => {
    const animated = isItemAnimated(i);
    const isActive = isEngaged() && i === active;
    const tagName = item.link ? "a" : "div";
    const panel = document.createElement(tagName);
    panel.className = `ag-panel${animated ? " ag-panel--animated" : " ag-panel--static"}${isActive ? " ag-panel--active" : ""}${item.isSelected ? " ag-panel--selected" : ""}`;
    panel.style.borderRadius = `${radius}px`;
    if (item.link) panel.href = item.link;
    panel.setAttribute("role", "listitem");
    panel.tabIndex = 0;
    if (isActive) panel.setAttribute("aria-current", "true");
    if (item.label) panel.setAttribute("aria-label", item.label);
    if (item.id !== undefined) panel.dataset.itemId = String(item.id);

    const mediaInnerHtml = item.image
      ? `<img src="${escapeHtml(item.image)}" alt="${escapeHtml(item.alt || item.label || "")}" draggable="false" loading="lazy" />`
      : `<div class="ag-panel__placeholder" aria-hidden="true">${ICONS.music}</div>`;

    const badgesHtml = `
      <span class="ag-panel__badges">
        ${item.isPrivate ? `<span class="ag-panel__badge ag-panel__badge--private">Riêng tư</span>` : ""}
        <span class="ag-panel__badge ag-panel__badge--selected${item.isSelected ? "" : " hidden"}">Đang xem</span>
      </span>
    `;

    const playBtnHtml =
      typeof onPlay === "function" || typeof item.onPlay === "function"
        ? `<button type="button" class="ag-panel__play" title="Phát album" aria-label="Phát album ${escapeHtml(item.label || "")}">${ICONS.play}</button>`
        : "";

    const labelHtml = showLabels
      ? `
        <span class="ag-panel__label">
          <span class="ag-panel__bar" aria-hidden="true"></span>
          <span class="ag-panel__text-group">
            <span class="ag-panel__text">${escapeHtml(item.label || "")}</span>
            ${item.meta ? `<span class="ag-panel__meta">${escapeHtml(item.meta)}</span>` : ""}
          </span>
          ${playBtnHtml}
        </span>
      `
      : "";

    panel.innerHTML = `
      <span class="ag-panel__frame">
        <span class="ag-panel__media">${mediaInnerHtml}</span>
        <span class="ag-panel__overlay" aria-hidden="true"></span>
      </span>
      ${badgesHtml}
      ${labelHtml}
    `;

    const mediaEl = panel.querySelector(".ag-panel__media");
    const overlayEl = panel.querySelector(".ag-panel__overlay");
    const barEl = panel.querySelector(".ag-panel__bar");
    const textGroupEl = panel.querySelector(".ag-panel__text-group");
    const playEl = panel.querySelector(".ag-panel__play");

    panelRefs[i] = panel;
    mediaRefs[i] = mediaEl;
    overlayRefs[i] = overlayEl;
    barRefs[i] = barEl;
    textGroupRefs[i] = textGroupEl;
    playRefs[i] = playEl;

    // Hover: neu la album Remix -> mo rong accordion; neu la album thuong -> tra ve trang thai phang tinh
    panel.addEventListener("pointerenter", (e) => {
      if (e.pointerType === "touch") return;
      if (trigger === "hover") {
        setActive(i, true, { fromPointer: true });
      }
    });

    // Focus bang ban phim
    panel.addEventListener("focus", () => {
      if (panel.matches(":focus-visible")) {
        setActive(i, true, { fromPointer: false });
      }
    });

    // Click:
    // - Tren mobile: cham 1 lan de chon ngay album (khong bat double-tap)
    // - Voi album Remix (animated) tren desktop: neu chua mo thi mo rong truoc; neu dang mo thi chon album
    // - Voi album thuong (static): chon ngay lap tuc, khong kich hoat animation accordion
    panel.addEventListener("click", (e) => {
      if (!isMobileCarousel()) {
        if (animated) {
          if (!isEngaged() || i !== active) {
            e.preventDefault();
            setActive(i, true, { fromPointer: false });
            return;
          }
        } else if (isEngaged()) {
          setActive(i, true, { fromPointer: false });
        }
      }

      if (!item.link) e.preventDefault();
      if (typeof onSelect === "function") {
        onSelect(item, i);
      }
    });

    // Nut Play rieng tren panel
    if (playEl) {
      playEl.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        if (typeof item.onPlay === "function") {
          item.onPlay(item, i);
        } else if (typeof onPlay === "function") {
          onPlay(item, i);
        }
      });
    }

    // Dieu huong ban phim: mui ten chuyen qua lai giua cac album, Enter/Space chon album
    panel.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        e.preventDefault();
        const nextIdx = (i + 1) % count;
        setActive(nextIdx, true, { fromPointer: false });
        panelRefs[nextIdx]?.focus({ preventScroll: true });
      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        e.preventDefault();
        const prevIdx = (i - 1 + count) % count;
        setActive(prevIdx, true, { fromPointer: false });
        panelRefs[prevIdx]?.focus({ preventScroll: true });
      } else if (e.key === "Enter" || e.key === " ") {
        if (e.target === playEl) return;
        e.preventDefault();
        if (animated && (!isEngaged() || i !== active)) {
          setActive(i, true, { fromPointer: false });
        } else if (typeof onSelect === "function") {
          onSelect(item, i);
        }
      }
    });

    root.appendChild(panel);
  });

  // Khi con tro chuot roi khoi gallery (trong che do selective):
  // - Neu dang chon (selected) 1 album Remix -> giu hieu ung tren album Remix do
  // - Nguoc lai -> thu ve trang thai deu nhau binh thuong
  if (hasSelectiveAnimation) {
    root.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "touch") return;
      const selectedAnimatedIdx = items.findIndex((it, idx) => it.isSelected && isItemAnimated(idx));
      if (selectedAnimatedIdx >= 0) {
        if (active !== selectedAnimatedIdx) {
          setActive(selectedAnimatedIdx, true, { fromPointer: false });
        }
      } else if (engagedByPointer) {
        setActive(-1, true, { fromPointer: false });
      }
    });
  }

  // Dong bo cham chi bao khi nguoi dung vuot ngang danh sach album tren mobile
  const onMobileScroll = () => {
    if (destroyed || !isMobileCarousel() || !panelRefs.length) return;
    if (scrollRafId) return;
    scrollRafId = requestAnimationFrame(() => {
      scrollRafId = 0;
      if (destroyed || !isMobileCarousel()) return;
      const rootRect = root.getBoundingClientRect();
      let closestIdx = 0;
      let bestDist = Infinity;
      panelRefs.forEach((p, idx) => {
        if (!p) return;
        const dist = Math.abs(p.getBoundingClientRect().left - rootRect.left);
        if (dist < bestDist) {
          bestDist = dist;
          closestIdx = idx;
        }
      });
      if (closestIdx !== active) {
        active = closestIdx;
        if (typeof onActiveChange === "function") {
          onActiveChange(active, items[active] || null);
        }
      }
    });
  };
  root.addEventListener("scroll", onMobileScroll, { passive: true });

  container.appendChild(root);

  const measure = () => {
    if (destroyed) return;
    const rect = root.getBoundingClientRect();
    const total = vertical ? rect.height : rect.width;
    if (total <= 0) return;

    const mobile = isMobileCarousel();
    const modeChanged = lastMobileMode !== mobile;
    if (!firstRun && !modeChanged && Math.abs(total - lastMeasuredTotal) < 0.5) return;
    lastMeasuredTotal = total;
    lastMobileMode = mobile;

    if (mobile) {
      applyLayout(false);
      firstRun = false;
      return;
    }

    const r = Math.min(Math.max(expandRatio, 0.2), 0.9);
    const effectiveRatio = count === 1 ? 1 : r;
    const usable = Math.max(total - gap * Math.max(count - 1, 0), 120);
    const animatedSize = Math.max(140, usable * effectiveRatio * 1.18);
    const staticSize = hasSelectiveAnimation
      ? Math.max(140, (usable / Math.max(count, 1)) * 1.18)
      : animatedSize;

    mediaSize = animatedSize;
    nonAnimatedMediaSize = staticSize;

    root.style.setProperty("--ag-media-size", `${animatedSize}px`);
    root.style.setProperty("--ag-static-media-size", `${staticSize}px`);

    applyLayout(!firstRun && !modeChanged && isEngaged());
    firstRun = false;
  };

  measure();

  let ro = null;
  let rafId = 0;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        measure();
      });
    });
    ro.observe(root);
  }

  return {
    root,
    getActive: () => active,
    isEngaged,
    setActive,
    updateSelection(isSelectedFn) {
      panelRefs.forEach((panel, i) => {
        if (!panel) return;
        const selected = Boolean(isSelectedFn(items[i], i));
        items[i].isSelected = selected;
        panel.classList.toggle("ag-panel--selected", selected);
        const badge = panel.querySelector(".ag-panel__badge--selected");
        if (badge) badge.classList.toggle("hidden", !selected);
      });
    },
    destroy() {
      destroyed = true;
      root.removeEventListener("scroll", onMobileScroll);
      if (scrollRafId) {
        cancelAnimationFrame(scrollRafId);
        scrollRafId = 0;
      }
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (tl) {
        tl.kill();
        tl = null;
      }
      if (ro) {
        ro.disconnect();
        ro = null;
      }
    },
  };
}
