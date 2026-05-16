const express = require('express');
const multer = require('multer');
const path = require('path');
const { uploadDocument, getDocument, getMatchResult } = require('../controllers/documentController');

const router = express.Router();

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, path.join(__dirname, '../../uploads')),
  filename: (_req, file, cb) => {
    const stamp = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `${stamp}-${file.originalname}`);
  },
});

const upload = multer({
  storage,
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'application/pdf') return cb(null, true);
    cb(new Error('Only PDF files are accepted'));
  },
  limits: { fileSize: 20 * 1024 * 1024 }, // 20 MB
});

router.post('/documents/upload', upload.single('file'), uploadDocument);
router.get('/documents/:id', getDocument);
router.get('/match/:poNumber', getMatchResult);

module.exports = router;
