/**
 * Component GreetingSettings:
 * Phan cai dat "Cau thoai chao khi mo Music" trong tab Cai dat cua Admin Panel:
 * - Cong tac Bat / Tat nhanh (luu tuc thi).
 * - Chinh sua noi dung cau thoai chao (toi da 500 ky tu).
 * - Chon che do giong noi: Doc cau thoai (TTS) hoac Giong noi da Import (File am thanh).
 * - Keo tha / chon file de Import giong noi (MP3, WAV, FLAC, M4A, OGG, WEBM <= 20MB),
 *   nghe thu va xoa file giong noi.
 * - Nut "Nghe thu loi chao" va "Luu cai dat".
 */

import { api } from "../api.js";
import { escapeHtml, formatBytes, ICONS, showToast } from "../utils.js";

const ALLOWED_VOICE_EXT = [".mp3", ".wav", ".flac", ".m4a", ".ogg", ".webm"];
const MAX_VOICE_BYTES = 20 * 1024 * 1024;
const AI_VOICES = [
  { name: "vi-VN-HoaiMyNeural", label: "Giọng AI Nữ tiếng Việt (Hoài My — khuyên dùng)" },
  { name: "vi-VN-NamMinhNeural", label: "Giọng AI Nam tiếng Việt (Nam Minh)" },
];

function getSortedSpeechVoices() {
  if (!("speechSynthesis" in window)) return [];
  const voices = window.speechSynthesis.getVoices() || [];
  return [...voices].sort((a, b) => {
    const aVi = (a.lang || "").toLowerCase().startsWith("vi") ? 0 : 1;
    const bVi = (b.lang || "").toLowerCase().startsWith("vi") ? 0 : 1;
    if (aVi !== bVi) return aVi - bVi;
    return (a.name || "").localeCompare(b.name || "");
  });
}

export function renderGreetingSettings(container, { greeting, onUpdated, onPreview }) {
  let stateCfg = {
    enabled: true,
    message: "",
    voice_mode: "tts",
    tts_voice_name: "",
    tts_rate: 1.0,
    tts_pitch: 1.0,
    has_voice_file: false,
    voice_file_name: "",
    voice_file_format: "",
    voice_file_size: 0,
    voice_url: null,
    ...(greeting || {}),
  };

  let uploadingVoice = false;

  const render = () => {
    const voices = getSortedSpeechVoices();
    const voiceOptionsHtml = [
      `<optgroup label="Giọng AI tiếng Việt (Desktop & Web)">`,
      ...AI_VOICES.map(
        (v) =>
          `<option value="${escapeHtml(v.name)}"${
            (stateCfg.tts_voice_name || "vi-VN-HoaiMyNeural") === v.name ? " selected" : ""
          }>${escapeHtml(v.label)}</option>`
      ),
      `</optgroup>`,
      ...(voices.length
        ? [
            `<optgroup label="Giọng đọc trình duyệt (Offline)">`,
            ...voices.map(
              (v) =>
                `<option value="${escapeHtml(v.name)}"${
                  stateCfg.tts_voice_name === v.name ? " selected" : ""
                }>${escapeHtml(v.name)} (${escapeHtml(v.lang)})</option>`
            ),
            `</optgroup>`,
          ]
        : []),
    ].join("");

    const msgLen = (stateCfg.message || "").length;

    container.innerHTML = `
      <div class="admin-section-block">
        <div class="greeting-settings-head">
          <div>
            <div class="admin-block-title" style="margin-bottom:2px;">Lời Chào Khi Mở Music</div>
            <div class="admin-item-sub" style="white-space:normal;">
              Tùy chỉnh câu thoại chào mừng, bật/tắt tự động và import giọng nói riêng.
            </div>
          </div>
          <label class="toggle-switch" title="${stateCfg.enabled ? "Đang bật lời chào" : "Đang tắt lời chào"}">
            <input type="checkbox" id="greetingEnabledToggle" ${stateCfg.enabled ? "checked" : ""} />
            <span class="toggle-slider"></span>
          </label>
        </div>

        <form id="greetingSettingsForm" style="margin-top:12px;">
          <div class="form-group">
            <div style="display:flex; justify-content:space-between; align-items:center;">
              <label class="form-label" for="greetingMessageInput">Câu thoại chào mừng</label>
              <span class="form-label" id="greetingCharCount">${msgLen}/500</span>
            </div>
            <textarea
              class="form-textarea"
              id="greetingMessageInput"
              name="message"
              rows="3"
              maxlength="500"
              placeholder="Ví dụ: Chào {name}, quay lại musicbox"
            >${escapeHtml(stateCfg.message)}</textarea>
            <div class="admin-item-sub" style="white-space:normal; margin-top:4px;">
              Mẹo: Dùng <code>{name}</code> để tự động gọi tên người dùng đang đăng nhập.
            </div>
          </div>

          <div class="form-group">
            <label class="form-label">Chế độ phát giọng nói</label>
            <div class="tab-switch" style="margin-bottom:0;">
              <button
                type="button"
                class="tab-btn${stateCfg.voice_mode === "tts" ? " active" : ""}"
                data-voice-mode="tts"
              >Đọc câu thoại (TTS)</button>
              <button
                type="button"
                class="tab-btn${stateCfg.voice_mode === "audio" ? " active" : ""}"
                data-voice-mode="audio"
                ${!stateCfg.has_voice_file ? 'title="Hãy import file giọng nói ở bên dưới trước"' : ""}
              >Giọng nói Import</button>
            </div>
          </div>

          ${
            stateCfg.voice_mode === "tts"
              ? `
                <div class="form-group">
                  <label class="form-label" for="greetingTtsVoiceSelect">Giọng đọc trình duyệt (TTS)</label>
                  <select class="form-select" id="greetingTtsVoiceSelect" name="tts_voice_name">
                    ${voiceOptionsHtml}
                  </select>
                </div>
                <div class="form-row-2">
                  <div class="form-group">
                    <label class="form-label" for="greetingTtsRate">Tốc độ: <strong id="greetingRateVal">${Number(stateCfg.tts_rate).toFixed(1)}x</strong></label>
                    <input type="range" id="greetingTtsRate" class="volume-slider" style="width:100%;" min="0.5" max="2.0" step="0.1" value="${stateCfg.tts_rate}" />
                  </div>
                  <div class="form-group">
                    <label class="form-label" for="greetingTtsPitch">Cao độ: <strong id="greetingPitchVal">${Number(stateCfg.tts_pitch).toFixed(1)}</strong></label>
                    <input type="range" id="greetingTtsPitch" class="volume-slider" style="width:100%;" min="0.5" max="2.0" step="0.1" value="${stateCfg.tts_pitch}" />
                  </div>
                </div>
              `
              : ""
          }

          <!-- Khu vuc Import giong noi -->
          <div class="form-group" style="margin-top:10px;">
            <label class="form-label">Import file giọng nói riêng</label>
            <div class="dropzone" id="voiceDropzone" style="padding:14px 10px;">
              <input
                type="file"
                id="voiceFileInput"
                accept=".mp3,.wav,.flac,.m4a,.ogg,.webm,audio/*"
                class="hidden"
              />
              <div class="dropzone-main">
                ${uploadingVoice ? "Đang import giọng nói..." : "Kéo thả hoặc click để import giọng nói"}
              </div>
              <div class="dropzone-sub">Hỗ trợ MP3, WAV, FLAC, M4A, OGG, WEBM &le; 20MB</div>
            </div>

            <div class="upload-progress hidden" id="voiceUploadProgress">
              <div class="upload-progress-bar"><div class="upload-progress-fill" id="voiceProgressFill"></div></div>
              <div class="upload-progress-text" id="voiceProgressText">0%</div>
            </div>

            ${
              stateCfg.has_voice_file && stateCfg.voice_url
                ? `
                  <div class="admin-preview-box" style="margin-top:8px;">
                    <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
                      <div class="admin-item-info">
                        <div class="admin-item-title">${escapeHtml(stateCfg.voice_file_name || "Giọng nói đã import")}</div>
                        <div class="admin-item-sub">
                          ${escapeHtml(stateCfg.voice_file_format)} &middot; ${formatBytes(stateCfg.voice_file_size)}
                        </div>
                      </div>
                      <button type="button" class="btn btn-sm btn-danger" id="deleteVoiceBtn">Xóa giọng</button>
                    </div>
                    <audio id="importedVoicePreview" controls preload="metadata" src="${escapeHtml(stateCfg.voice_url)}"></audio>
                  </div>
                `
                : ""
            }
          </div>

          <div style="display:flex; gap:8px; margin-top:12px;">
            <button type="button" class="btn btn-secondary" id="previewGreetingBtn" style="flex:1;">
              ${ICONS.volume}
              <span>Nghe thử</span>
            </button>
            <button type="submit" class="btn btn-primary" id="saveGreetingBtn" style="flex:1; border-radius:8px;">
              Lưu lời chào
            </button>
          </div>
        </form>
      </div>
    `;

    // 1. Bat / Tat loi chao (luu ngay khi gat cong tac)
    const toggleEl = container.querySelector("#greetingEnabledToggle");
    toggleEl.addEventListener("change", async () => {
      const nextEnabled = toggleEl.checked;
      try {
        const res = await api.updateGreeting({ enabled: nextEnabled });
        stateCfg = res.greeting;
        showToast(nextEnabled ? "Đã bật lời chào khi mở Music" : "Đã tắt lời chào khi mở Music");
        if (typeof onUpdated === "function") onUpdated(stateCfg);
      } catch (err) {
        toggleEl.checked = !nextEnabled;
        showToast(err.message, true);
      }
    });

    // 2. Cap nhat dem ky tu cau thoai
    const msgInput = container.querySelector("#greetingMessageInput");
    const countEl = container.querySelector("#greetingCharCount");
    msgInput.addEventListener("input", () => {
      stateCfg.message = msgInput.value;
      countEl.textContent = `${msgInput.value.length}/500`;
    });

    // 3. Chuyen che do TTS / Giong noi Import
    container.querySelectorAll("[data-voice-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextMode = btn.dataset.voiceMode;
        if (nextMode === "audio" && !stateCfg.has_voice_file) {
          showToast("Hãy import 1 file giọng nói ở khung bên dưới trước", true);
          return;
        }
        stateCfg.voice_mode = nextMode;
        render();
      });
    });

    // 4. Cap nhat tuy chon TTS (giong doc, toc do, cao do)
    const voiceSel = container.querySelector("#greetingTtsVoiceSelect");
    if (voiceSel) {
      voiceSel.addEventListener("change", () => {
        stateCfg.tts_voice_name = voiceSel.value;
      });
    }
    const rateInput = container.querySelector("#greetingTtsRate");
    if (rateInput) {
      rateInput.addEventListener("input", () => {
        stateCfg.tts_rate = Number(rateInput.value);
        container.querySelector("#greetingRateVal").textContent = `${stateCfg.tts_rate.toFixed(1)}x`;
      });
    }
    const pitchInput = container.querySelector("#greetingTtsPitch");
    if (pitchInput) {
      pitchInput.addEventListener("input", () => {
        stateCfg.tts_pitch = Number(pitchInput.value);
        container.querySelector("#greetingPitchVal").textContent = stateCfg.tts_pitch.toFixed(1);
      });
    }

    // 5. Import file giong noi (click hoac keo tha)
    const dropzone = container.querySelector("#voiceDropzone");
    const fileInput = container.querySelector("#voiceFileInput");
    const progressWrap = container.querySelector("#voiceUploadProgress");
    const progressFill = container.querySelector("#voiceProgressFill");
    const progressText = container.querySelector("#voiceProgressText");

    const handleVoiceFile = async (file) => {
      if (!file || uploadingVoice) return;
      const lower = file.name.toLowerCase();
      if (!ALLOWED_VOICE_EXT.some((ext) => lower.endsWith(ext))) {
        showToast("Chỉ hỗ trợ file giọng nói MP3, WAV, FLAC, M4A, OGG, WEBM", true);
        return;
      }
      if (file.size > MAX_VOICE_BYTES) {
        showToast("File giọng nói vượt quá giới hạn 20MB", true);
        return;
      }

      uploadingVoice = true;
      progressWrap.classList.remove("hidden");
      progressFill.style.width = "0%";
      progressText.textContent = "Đang import giọng nói: 0%";

      try {
        const res = await api.uploadGreetingVoice(file, (pct) => {
          progressFill.style.width = `${pct}%`;
          progressText.textContent = `Đang import giọng nói: ${pct}%`;
        });
        stateCfg = res.greeting;
        showToast(`Đã import giọng nói: ${stateCfg.voice_file_name}`);
        if (typeof onUpdated === "function") onUpdated(stateCfg);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        uploadingVoice = false;
        render();
      }
    };

    dropzone.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => handleVoiceFile(fileInput.files[0]));
    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("drag-over");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("drag-over"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("drag-over");
      handleVoiceFile(e.dataTransfer.files[0]);
    });

    // 6. Xoa file giong noi da import
    const delVoiceBtn = container.querySelector("#deleteVoiceBtn");
    if (delVoiceBtn) {
      delVoiceBtn.addEventListener("click", async () => {
        if (!confirm("Xóa file giọng nói đã import và chuyển về đọc câu thoại (TTS)?")) return;
        delVoiceBtn.disabled = true;
        try {
          const res = await api.deleteGreetingVoice();
          stateCfg = res.greeting;
          showToast("Đã xóa file giọng nói đã import");
          if (typeof onUpdated === "function") onUpdated(stateCfg);
          render();
        } catch (err) {
          showToast(err.message, true);
          delVoiceBtn.disabled = false;
        }
      });
    }

    // 7. Nghe thu loi chao ngay lap tuc
    container.querySelector("#previewGreetingBtn").addEventListener("click", () => {
      const previewCfg = {
        ...stateCfg,
        enabled: true,
        message: msgInput.value.trim(),
      };
      if (typeof onPreview === "function") onPreview(previewCfg);
    });

    // 8. Luu cai dat loi chao
    container.querySelector("#greetingSettingsForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const saveBtn = container.querySelector("#saveGreetingBtn");
      saveBtn.disabled = true;
      saveBtn.textContent = "Đang lưu...";
      try {
        const res = await api.updateGreeting({
          enabled: toggleEl.checked,
          message: msgInput.value.trim(),
          voice_mode: stateCfg.voice_mode,
          tts_voice_name: stateCfg.tts_voice_name,
          tts_rate: stateCfg.tts_rate,
          tts_pitch: stateCfg.tts_pitch,
        });
        stateCfg = res.greeting;
        showToast("Đã lưu cài đặt câu thoại chào!");
        if (typeof onUpdated === "function") onUpdated(stateCfg);
        render();
      } catch (err) {
        showToast(err.message, true);
        saveBtn.disabled = false;
        saveBtn.textContent = "Lưu lời chào";
      }
    });
  };

  // Cap nhat lai dropdown giong noi neu trinh duyet nap danh sach voices muon
  if ("speechSynthesis" in window && !window.speechSynthesis.getVoices().length) {
    window.speechSynthesis.addEventListener(
      "voiceschanged",
      () => {
        if (container.querySelector("#greetingTtsVoiceSelect")) render();
      },
      { once: true }
    );
  }

  render();
}
