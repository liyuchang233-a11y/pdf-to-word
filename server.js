const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { convertPdfToDocx } = require('./converter');

const app = express();
const PORT = process.env.PORT || 3000;

// ── File storage ────────────────────────────────────────────────────────────
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.pdf`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf' || file.originalname.toLowerCase().endsWith('.pdf')) {
      cb(null, true);
    } else {
      cb(new Error('只接受 PDF 文件'));
    }
  },
});

// ── Job progress store ──────────────────────────────────────────────────────
const jobs = new Map();

// Clean up stale jobs every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.created > 10 * 60 * 1000) {
      try { fs.unlinkSync(job.pdfPath); } catch {}
      try { fs.unlinkSync(job.docxPath); } catch {}
      jobs.delete(id);
    }
  }
}, 300000).unref();

// ── Static files ────────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'public')));

// ── API: Upload & convert ──────────────────────────────────────────────────
app.post('/convert', (req, res) => {
  upload.single('file')(req, res, (err) => {
    // ── Multer errors ──
    if (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: '文件大小不能超过 50MB' });
        }
        return res.status(400).json({ error: err.message });
      }
      return res.status(400).json({ error: err.message });
    }
    if (!req.file) {
      return res.status(400).json({ error: '请选择一个 PDF 文件' });
    }

    const jobId = crypto.randomUUID();
    const pdfPath = req.file.path;
    const docxPath = pdfPath.replace('.pdf', '.docx');

    const job = {
      id: jobId,
      created: Date.now(),
      pdfPath,
      docxPath,
      stage: 'uploaded',
      progress: 0,
      error: null,
    };
    jobs.set(jobId, job);

    // Respond immediately with the job ID
    res.json({ jobId });

    // ── Background conversion ──
    (async () => {
      try {
        // Validate the file is not empty
        const stat = fs.statSync(pdfPath);
        if (stat.size === 0) throw new Error('文件为空');

        await convertPdfToDocx(pdfPath, docxPath, (update) => {
          Object.assign(job, update);
        });

        job.stage = 'complete';
        job.progress = 100;
      } catch (convErr) {
        job.stage = 'error';
        job.error = convErr.message;
        try { fs.unlinkSync(pdfPath); } catch {}
        try { fs.unlinkSync(docxPath); } catch {}
      }
    })();
  });
});

// ── API: Poll progress ─────────────────────────────────────────────────────
app.get('/progress/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: '任务不存在或已过期' });

  const body = {
    stage: job.stage,
    progress: job.progress,
    error: job.error,
  };
  if (job.stage === 'ocr') {
    body.current = job.current;
    body.total = job.total;
  }
  res.json(body);
});

// ── API: Download result ──────────────────────────────────────────────────
app.get('/download/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.stage !== 'complete') {
    return res.status(404).json({ error: '文件未就绪或已过期' });
  }
  if (!fs.existsSync(job.docxPath)) {
    return res.status(404).json({ error: '文件已被清理，请重新上传' });
  }

  const originalName = path.basename(job.pdfPath).replace('.pdf', '.docx');
  res.download(job.docxPath, originalName, () => {
    // Cleanup after download
    try { fs.unlinkSync(job.pdfPath); } catch {}
    try { fs.unlinkSync(job.docxPath); } catch {}
    jobs.delete(req.params.jobId);
  });
});

// ── Global error handler ──────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('Unhandled:', err);
  res.status(500).json({ error: '服务器内部错误' });
});

// ── Start ──────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
