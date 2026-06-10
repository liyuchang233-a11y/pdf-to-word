"use strict";

// ── DOM refs ─────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
const dropZone      = $("dropZone");
const fileInput     = $("fileInput");
const selectBtn     = $("selectBtn");
const fileInfo      = $("fileInfo");
const fileName      = $("fileName");
const fileSize      = $("fileSize");
const removeBtn     = $("removeBtn");
const progressArea  = $("progressArea");
const progressBar   = $("progressBar");
const progressStage = $("progressStage");
const progressPct   = $("progressPercent");
const progressDtl   = $("progressDetail");
const resultArea    = $("resultArea");
const downloadBtn   = $("downloadBtn");
const convertAgain  = $("convertAgainBtn");
const errorArea     = $("errorArea");
const errorMsg      = $("errorMessage");
const retryBtn      = $("retryBtn");

// ── State ────────────────────────────────────────────────────────
let jobId        = null;   // server-assigned job id
let selectedFile = null;   // File object from picker / drop
let isProcessing = false;  // lock to prevent double-submit
let pollTimer    = null;   // progress poll interval handle
let downloadUrl  = null;   // blob URL for downloaded file

// ── Helpers ──────────────────────────────────────────────────────
function hide(el) { el.classList.add("hidden"); }
function show(el) { el.classList.remove("hidden"); }

function fmtSize(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1048576).toFixed(1) + " MB";
}

function resetUI() {
  hide(fileInfo); hide(progressArea); hide(resultArea); hide(errorArea);
  show(dropZone);
  progressStage.textContent = "等待上传";
  progressPct.textContent  = "0%";
  progressBar.style.width  = "0%";
  progressDtl.classList.add("hidden");
}

// ── Stage labels (Chinese) ───────────────────────────────────────
const STAGE_LABELS = {
  uploaded:   "等待处理",
  analyzing:  "正在分析 PDF…",
  ocr:        "正在 OCR 识别…",
  generating: "正在生成 Word…",
  complete:   "转换完成",
  error:      "转换失败",
};

function setStage(stage, progress, detail) {
  progressStage.textContent = STAGE_LABELS[stage] || stage;
  progressPct.textContent  = (progress ?? 0) + "%";
  progressBar.style.width  = (progress ?? 0) + "%";
  if (detail) {
    progressDtl.textContent = detail;
    show(progressDtl);
  }
}

// ── File selection ───────────────────────────────────────────────
function selectFile(file) {
  if (!file || isProcessing) return;

  // Validate type
  if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
    return showError("只接受 PDF 文件");
  }
  // Validate size
  if (file.size > 52428800) {
    return showError("文件大小不能超过 50MB");
  }
  if (file.size === 0) {
    return showError("文件为空");
  }

  selectedFile = file;
  fileName.textContent = file.name;
  fileSize.textContent = fmtSize(file.size);

  hide(dropZone); hide(progressArea); hide(resultArea); hide(errorArea);
  show(fileInfo);

  // Auto-start
  startConversion();
}

function removeFile() {
  selectedFile = null;
  if (fileInput) fileInput.value = "";
  jobId = null;
  resetUI();
}

// ── Conversion ───────────────────────────────────────────────────
function startConversion() {
  if (isProcessing || !selectedFile) return;
  isProcessing = true;

  // Clean up previous blob
  if (downloadUrl) { URL.revokeObjectURL(downloadUrl); downloadUrl = null; }

  hide(fileInfo); hide(errorArea); hide(resultArea);
  show(progressArea);
  setStage("uploaded", 0);
  progressDtl.classList.add("hidden");

  const fd = new FormData();
  fd.append("file", selectedFile);

  const xhr = new XMLHttpRequest();
  xhr.open("POST", "/convert", true);
  xhr.responseType = "json";

  // ── Upload progress ──
  xhr.upload.onprogress = (e) => {
    if (e.lengthComputable) {
      const pct = Math.round((e.loaded / e.total) * 10); // upload = 0-10%
      setStage("uploaded", pct);
    }
  };

  // ── Response ──
  xhr.onload = () => {
    if (xhr.status !== 200) {
      isProcessing = false;
      const data = xhr.response;
      return showError(data?.error || "上传失败，请重试");
    }

    const data = xhr.response;
    if (!data?.jobId) {
      isProcessing = false;
      return showError("服务器响应异常");
    }

    jobId = data.jobId;
    setStage("uploaded", 10);
    // Start polling progress
    pollProgress();
  };

  xhr.onerror = () => {
    isProcessing = false;
    showError("网络错误，请检查连接");
  };

  xhr.onabort = () => {
    isProcessing = false;
    showError("上传已取消");
  };

  xhr.send(fd);
}

// ── Progress polling ─────────────────────────────────────────────
function pollProgress() {
  if (pollTimer) clearInterval(pollTimer);

  pollTimer = setInterval(async () => {
    if (!jobId) { clearPoll(); return; }

    try {
      const res = await fetch("/progress/" + jobId);
      if (!res.ok) { clearPoll(); return showError("获取进度失败"); }

      const data = await res.json();

      switch (data.stage) {
        case "analyzing":
          setStage("analyzing", data.progress);
          break;

        case "ocr":
          const detail = "第 " + (data.current ?? "?") + " / " + (data.total ?? "?") + " 页";
          setStage("ocr", data.progress, detail);
          break;

        case "generating":
          setStage("generating", data.progress);
          break;

        case "complete":
          clearPoll();
          setStage("complete", 100);
          await finishDownload();
          return;

        case "error":
          clearPoll();
          isProcessing = false;
          showError(data.error || "转换失败");
          return;
      }
    } catch (e) {
      // Silently retry on network hiccups
    }
  }, 500);
}

function clearPoll() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

// ── Download ─────────────────────────────────────────────────────
async function finishDownload() {
  if (!jobId) return showError("任务 ID 丢失");

  try {
    const res = await fetch("/download/" + jobId);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      return showError(err.error || "下载失败");
    }

    const blob = await res.blob();
    downloadUrl = URL.createObjectURL(blob);

    // Auto-download
    const a = document.createElement("a");
    a.href = downloadUrl;
    a.download = (selectedFile?.name || "converted").replace(/\.pdf$/i, ".docx");
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);

    hide(progressArea);
    show(resultArea);
    isProcessing = false;
    selectedFile = null;
  } catch (e) {
    showError("下载失败：" + e.message);
    isProcessing = false;
  }
}

// ── Download button ──────────────────────────────────────────────
function downloadFile() {
  if (!downloadUrl) return;
  const a = document.createElement("a");
  a.href = downloadUrl;
  a.download = "document.docx";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

// ── Error display ────────────────────────────────────────────────
function showError(msg) {
  clearPoll();
  hide(fileInfo); hide(progressArea); hide(resultArea);
  errorMsg.textContent = msg;
  show(errorArea);
}

// ── Event Binding ────────────────────────────────────────────────

// Select button
selectBtn.addEventListener("click", () => {
  if (isProcessing) return;
  fileInput.click();
});

// File input change
fileInput.addEventListener("change", () => {
  if (fileInput.files.length > 0) selectFile(fileInput.files[0]);
});

// Drag & drop
dropZone.addEventListener("dragover", (e) => { e.preventDefault(); dropZone.classList.add("dragover"); });
dropZone.addEventListener("dragleave", ()  => { dropZone.classList.remove("dragover"); });
dropZone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropZone.classList.remove("dragover");
  if (e.dataTransfer.files.length > 0) selectFile(e.dataTransfer.files[0]);
});
dropZone.addEventListener("click", () => {
  if (isProcessing) return;
  fileInput.click();
});

// Remove / retry / again
removeBtn.addEventListener("click",     () => { if (!isProcessing) removeFile(); });
retryBtn.addEventListener("click",      () => { hide(errorArea); removeFile(); });
convertAgain.addEventListener("click",  () => { removeFile(); });
downloadBtn.addEventListener("click",   downloadFile);
