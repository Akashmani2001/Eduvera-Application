const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const { UPLOADS_DIR } = require('../middleware/uploadMiddleware');

let cachedSupabaseClient = null;
let cachedConfigSignature = '';

function getStorageProvider() {
  return (process.env.FILE_STORAGE_PROVIDER || 'local').trim().toLowerCase();
}

function isSupabaseEnabled() {
  return getStorageProvider() === 'supabase';
}

function getBucketName() {
  return (process.env.SUPABASE_STORAGE_BUCKET || 'study-materials').trim();
}

function getSignedUrlExpiry() {
  const parsed = Number(process.env.SUPABASE_SIGNED_URL_EXPIRES_IN);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 3600;
}

/**
 * Returns a configured Supabase admin client using the service role key.
 */
function getSupabaseClient() {
  const url = (process.env.SUPABASE_URL || '').trim();
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  if (!url || !key) {
    const err = new Error(
      'Supabase storage is enabled (FILE_STORAGE_PROVIDER=supabase), but SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is missing in server/.env.'
    );
    err.statusCode = 500;
    throw err;
  }

  const signature = `${url}::${key}`;
  if (!cachedSupabaseClient || cachedConfigSignature !== signature) {
    cachedSupabaseClient = createClient(url, key, {
      auth: {
        persistSession: false,
        autoRefreshToken: false
      }
    });
    cachedConfigSignature = signature;
  }

  return cachedSupabaseClient;
}

function sanitizeFileName(originalname = 'file') {
  return path.basename(originalname).replace(/[^a-zA-Z0-9._-]/g, '_');
}

function formatFileSize(bytes = 0) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Generates a short-lived signed download URL for a private Supabase object.
 */
async function createSignedUrl(fileKey) {
  if (!fileKey) return '';
  const supabase = getSupabaseClient();
  const bucket = getBucketName();
  const expiresIn = getSignedUrlExpiry();

  const { data, error } = await supabase.storage
    .from(bucket)
    .createSignedUrl(fileKey, expiresIn);

  if (error) {
    throw new Error(`Failed to generate signed URL: ${error.message}`);
  }

  return data?.signedUrl || '';
}

/**
 * Uploads a multer file object to either Supabase Storage or local disk.
 */
async function uploadFile(file, folder = 'general') {
  if (!file) {
    return null;
  }

  const safeName = sanitizeFileName(file.originalname);
  const uniquePrefix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
  const fileSize = formatFileSize(file.size);

  if (isSupabaseEnabled()) {
    const supabase = getSupabaseClient();
    const bucket = getBucketName();
    const cleanFolder = String(folder).replace(/^\/+|\/+$/g, '');
    const fileKey = `${cleanFolder}/${uniquePrefix}-${safeName}`;
    const fileBuffer = file.buffer || (file.path ? fs.readFileSync(file.path) : null);

    if (!fileBuffer) {
      throw new Error('Uploaded file buffer is empty.');
    }

    const { error } = await supabase.storage
      .from(bucket)
      .upload(fileKey, fileBuffer, {
        contentType: file.mimetype || 'application/octet-stream',
        upsert: false
      });

    if (error) {
      const uploadErr = new Error(`Supabase upload failed: ${error.message}`);
      uploadErr.statusCode = 502;
      throw uploadErr;
    }

    let signedUrl = '';
    try {
      signedUrl = await createSignedUrl(fileKey);
    } catch (signErr) {
      console.warn('[Storage] Uploaded file, but could not generate immediate signed URL:', signErr.message);
    }

    return {
      storageProvider: 'supabase',
      fileKey,
      fileName: file.originalname,
      fileUrl: signedUrl,
      fileSize
    };
  }

  // Local disk storage fallback
  if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  }

  const ext = path.extname(file.originalname);
  const localFileName = file.filename || `${file.fieldname || 'file'}-${uniquePrefix}${ext}`;

  if (file.buffer && !file.filename) {
    fs.writeFileSync(path.join(UPLOADS_DIR, localFileName), file.buffer);
  }

  return {
    storageProvider: 'local',
    fileKey: localFileName,
    fileName: file.originalname,
    fileUrl: `/uploads/${localFileName}`,
    fileSize
  };
}

/**
 * Resolves a fresh signed download URL for Supabase-stored records.
 * Seeded and local records are returned unchanged.
 */
async function resolveFileUrl(record) {
  if (!record) return record;
  if (record.storageProvider !== 'supabase' || !record.fileKey) {
    return record;
  }

  try {
    const signedUrl = await createSignedUrl(record.fileKey);
    return {
      ...record,
      fileUrl: signedUrl || record.fileUrl
    };
  } catch (err) {
    console.warn(`[Storage] Could not resolve signed URL for "${record.fileKey}":`, err.message);
    return record;
  }
}

/**
 * Resolves fresh signed download URLs for an array of records.
 */
async function attachSignedUrls(records = []) {
  if (!Array.isArray(records) || records.length === 0) {
    return records;
  }
  return Promise.all(records.map(resolveFileUrl));
}

/**
 * Deletes a stored file from Supabase Storage or local uploads directory.
 */
async function deleteStoredFile(record) {
  if (!record || !record.fileKey) return;

  if (record.storageProvider === 'supabase') {
    try {
      const supabase = getSupabaseClient();
      const bucket = getBucketName();
      const { error } = await supabase.storage.from(bucket).remove([record.fileKey]);
      if (error) {
        console.warn(`[Storage] Failed to remove Supabase object "${record.fileKey}":`, error.message);
      }
    } catch (err) {
      console.warn(`[Storage] Skipping Supabase delete for "${record.fileKey}":`, err.message);
    }
    return;
  }

  if (record.fileUrl && record.fileUrl.startsWith('/uploads/')) {
    const safeBase = path.basename(record.fileKey);
    const localPath = path.join(UPLOADS_DIR, safeBase);
    if (localPath.startsWith(UPLOADS_DIR) && fs.existsSync(localPath)) {
      try {
        fs.unlinkSync(localPath);
      } catch (err) {
        console.warn(`[Storage] Failed to remove local file "${localPath}":`, err.message);
      }
    }
  }
}

module.exports = {
  getStorageProvider,
  isSupabaseEnabled,
  uploadFile,
  resolveFileUrl,
  attachSignedUrls,
  deleteStoredFile
};
