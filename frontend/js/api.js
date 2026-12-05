/**
 * Client ket noi REST API cua FastAPI Backend:
 * - Tu dong gan JWT Bearer Access Token vao header.
 * - Tu dong goi /api/auth/refresh khi Access Token het han (401).
 * - Ho tro upload file kem thanh tien trinh % (XMLHttpRequest).
 */

const ACCESS_KEY = "lpm_access_token";
const REFRESH_KEY = "lpm_refresh_token";
const USER_KEY = "lpm_user";

/** Doc/ghi phien dang nhap trong localStorage */
export const authStorage = {
  getAccessToken: () => localStorage.getItem(ACCESS_KEY) || "",
  getRefreshToken: () => localStorage.getItem(REFRESH_KEY) || "",
  getUser: () => {
    try {
      return JSON.parse(localStorage.getItem(USER_KEY) || "null");
    } catch {
      return null;
    }
  },
  saveSession({ access_token, refresh_token, user }) {
    if (access_token) localStorage.setItem(ACCESS_KEY, access_token);
    if (refresh_token) localStorage.setItem(REFRESH_KEY, refresh_token);
    if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
  },
  clear() {
    localStorage.removeItem(ACCESS_KEY);
    localStorage.removeItem(REFRESH_KEY);
    localStorage.removeItem(USER_KEY);
  },
};

/** Gan token vao URL stream/cover de the <audio> va <img> tai duoc file private khi la Admin */
export function withMediaAuth(url) {
  if (!url) return "";
  const token = authStorage.getAccessToken();
  if (!token) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}token=${encodeURIComponent(token)}`;
}

/** Tu dong lam moi Access Token bang Refresh Token */
async function tryRefreshToken() {
  const refreshToken = authStorage.getRefreshToken();
  if (!refreshToken) return false;

  const res = await fetch("/api/auth/refresh", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refresh_token: refreshToken }),
  });

  if (!res.ok) {
    authStorage.clear();
    return false;
  }

  const data = await res.json();
  authStorage.saveSession({ access_token: data.access_token, user: data.user });
  return true;
}

/** Ham goi API chung (JSON) co tu dong refresh token neu het han */
export async function apiRequest(path, options = {}, retry = true) {
  const headers = { ...(options.headers || {}) };
  const token = authStorage.getAccessToken();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (options.body && !(options.body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(path, { ...options, headers });

  // Neu gap 401 va con refresh token -> thu lam moi 1 lan roi goi lai (ke ca /api/auth/me)
  const canAutoRefresh = path === "/api/auth/me" || !path.startsWith("/api/auth/");
  if (res.status === 401 && retry && authStorage.getRefreshToken() && canAutoRefresh) {
    const refreshed = await tryRefreshToken();
    if (refreshed) return apiRequest(path, options, false);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.detail || `Loi he thong (${res.status})`);
  }
  return data;
}

/** Upload multipart FormData kem callback onProgress(0..100) */
export function apiUpload(path, formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", path);

    const token = authStorage.getAccessToken();
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);

    // Cap nhat phan tram tien trinh tai len
    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && typeof onProgress === "function") {
        onProgress(Math.round((evt.loaded / evt.total) * 100));
      }
    };

    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || "{}");
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        reject(new Error(data.detail || `Upload that bai (${xhr.status})`));
      }
    };

    xhr.onerror = () => reject(new Error("Loi mang khi dang tai file len"));
    xhr.send(formData);
  });
}

/** Upload bài hát cỡ lớn (> 80MB) theo từng mảnh (R2 Multipart) khi chạy trên Cloudflare Workers */
const MULTIPART_THRESHOLD_BYTES = 80 * 1024 * 1024;

async function uploadSongMultipart(formData, onProgress) {
  const file = formData.get("file");
  if (!(file instanceof File) || file.size <= MULTIPART_THRESHOLD_BYTES) {
    return apiUpload("/api/songs/upload", formData, onProgress);
  }

  const initPayload = {
    filename: file.name,
    content_type: file.type || "application/octet-stream",
    file_size: file.size,
    title: String(formData.get("title") || ""),
    artist: String(formData.get("artist") || ""),
    album_id: formData.get("album_id") || null,
    duration: Number(formData.get("duration") || 0),
    is_public: !["false", "0", "off"].includes(String(formData.get("is_public") ?? "true").toLowerCase()),
  };

  let initRes;
  try {
    initRes = await apiRequest("/api/songs/upload/init", {
      method: "POST",
      body: JSON.stringify(initPayload),
    });
  } catch (err) {
    // Neu dang chay Python local (khong co endpoint multipart) -> quay lai upload thuong
    if (String(err.message || "").includes("404") || String(err.message || "").includes("Not Found")) {
      return apiUpload("/api/songs/upload", formData, onProgress);
    }
    throw err;
  }

  const uploadId = initRes.upload_id;
  const chunkSize = Number(initRes.chunk_size || 32 * 1024 * 1024);
  const totalParts = Math.ceil(file.size / chunkSize);

  try {
    let uploadedBytes = 0;
    for (let partNumber = 1; partNumber <= totalParts; partNumber++) {
      const start = (partNumber - 1) * chunkSize;
      const end = Math.min(file.size, start + chunkSize);
      const chunk = file.slice(start, end);

      await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(
          "POST",
          `/api/songs/upload/part?upload_id=${encodeURIComponent(uploadId)}&part_number=${partNumber}`,
        );
        const token = authStorage.getAccessToken();
        if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
        xhr.setRequestHeader("Content-Type", "application/octet-stream");

        xhr.upload.onprogress = (evt) => {
          if (evt.lengthComputable && typeof onProgress === "function") {
            const pct = Math.min(98, Math.round(((uploadedBytes + evt.loaded) / file.size) * 100));
            onProgress(pct);
          }
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            uploadedBytes += chunk.size;
            resolve();
          } else {
            let msg = `Upload mảnh ${partNumber} thất bại (${xhr.status})`;
            try {
              const parsed = JSON.parse(xhr.responseText || "{}");
              if (parsed.detail) msg = parsed.detail;
            } catch {
              // ignore
            }
            reject(new Error(msg));
          }
        };
        xhr.onerror = () => reject(new Error("Lỗi mạng khi tải mảnh nhạc lên"));
        xhr.send(chunk);
      });
    }

    const done = await apiRequest("/api/songs/upload/complete", {
      method: "POST",
      body: JSON.stringify({ upload_id: uploadId }),
    });
    if (typeof onProgress === "function") onProgress(100);
    return done;
  } catch (err) {
    await apiRequest("/api/songs/upload/abort", {
      method: "POST",
      body: JSON.stringify({ upload_id: uploadId }),
    }).catch(() => {});
    throw err;
  }
}

/** Tap cac phuong thuc API gon gang, de noi */
export const api = {
  // Auth
  authStatus: () => apiRequest("/api/auth/status"),
  setupAdmin: (payload) => apiRequest("/api/auth/setup-admin", { method: "POST", body: JSON.stringify(payload) }),
  register: (payload) => apiRequest("/api/auth/register", { method: "POST", body: JSON.stringify(payload) }),
  login: (payload) => apiRequest("/api/auth/login", { method: "POST", body: JSON.stringify(payload) }),
  logout: (refreshToken) =>
    apiRequest("/api/auth/logout", { method: "POST", body: JSON.stringify({ refresh_token: refreshToken }) }),
  me: () => apiRequest("/api/auth/me"),

  // Albums
  listAlbums: (q = "", includePrivate = false) =>
    apiRequest(`/api/albums?q=${encodeURIComponent(q)}&include_private=${includePrivate}`),
  getAlbum: (id) => apiRequest(`/api/albums/${id}`),
  createAlbum: (payload) => apiRequest("/api/albums", { method: "POST", body: JSON.stringify(payload) }),
  updateAlbum: (id, payload) => apiRequest(`/api/albums/${id}`, { method: "PUT", body: JSON.stringify(payload) }),
  deleteAlbum: (id) => apiRequest(`/api/albums/${id}`, { method: "DELETE" }),
  uploadAlbumCover: (id, file, onProgress) => {
    const fd = new FormData();
    fd.append("file", file);
    return apiUpload(`/api/albums/${id}/cover`, fd, onProgress);
  },

  // Songs
  listSongs: ({ q = "", albumId = null, includePrivate = false } = {}) => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (albumId !== null) params.set("album_id", String(albumId));
    if (includePrivate) params.set("include_private", "true");
    return apiRequest(`/api/songs?${params.toString()}`);
  },
  uploadSong: (formData, onProgress) => uploadSongMultipart(formData, onProgress),
  myUploads: () => apiRequest("/api/songs/my-uploads"),
  deleteMyUpload: (id) => apiRequest(`/api/songs/my-uploads/${id}`, { method: "DELETE" }),
  importSongFromUrl: (payload) =>
    apiRequest("/api/songs/import-url", { method: "POST", body: JSON.stringify(payload) }),
  getImportStatus: (jobId) =>
    apiRequest(`/api/songs/import-status/${encodeURIComponent(jobId)}`),
  updateSong: (id, payload) => apiRequest(`/api/songs/${id}`, { method: "PUT", body: JSON.stringify(payload) }),
  uploadSongCover: (id, file, onProgress) => {
    const fd = new FormData();
    fd.append("file", file);
    return apiUpload(`/api/songs/${id}/cover`, fd, onProgress);
  },
  deleteSongCover: (id) => apiRequest(`/api/songs/${id}/cover`, { method: "DELETE" }),
  deleteSong: (id) => apiRequest(`/api/songs/${id}`, { method: "DELETE" }),

  // Search & Admin Stats / Moderation
  search: (q) => apiRequest(`/api/search?q=${encodeURIComponent(q)}`),
  adminStats: () => apiRequest("/api/admin/stats"),
  adminMembers: (status = "all") =>
    apiRequest(`/api/admin/members?status=${encodeURIComponent(status)}`),
  updateMemberApproval: (userId, status) =>
    apiRequest(`/api/admin/members/${userId}/approval`, {
      method: "PUT",
      body: JSON.stringify({ status }),
    }),
  deleteMember: (userId) =>
    apiRequest(`/api/admin/members/${userId}`, { method: "DELETE" }),
  adminSongSubmissions: (status = "pending") =>
    apiRequest(`/api/admin/song-submissions?status=${encodeURIComponent(status)}`),
  updateSongSubmissionApproval: (songId, payload) =>
    apiRequest(`/api/admin/song-submissions/${songId}/approval`, {
      method: "PUT",
      body: JSON.stringify(payload),
    }),

  // Greeting message & Voice import
  getGreeting: () => apiRequest("/api/greeting"),
  updateGreeting: (payload) =>
    apiRequest("/api/admin/greeting", {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  uploadGreetingVoice: (file, onProgress) => {
    const fd = new FormData();
    fd.append("file", file);
    return apiUpload("/api/admin/greeting/voice", fd, onProgress);
  },
  deleteGreetingVoice: () =>
    apiRequest("/api/admin/greeting/voice", { method: "DELETE" }),
};
