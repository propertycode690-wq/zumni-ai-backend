import { v2 as cloudinary } from 'cloudinary';

let configured = false;

export function isCloudinaryConfigured() {
  return Boolean(
    process.env.CLOUDINARY_URL ||
      (process.env.CLOUDINARY_CLOUD_NAME &&
        process.env.CLOUDINARY_API_KEY &&
        process.env.CLOUDINARY_API_SECRET)
  );
}

function ensureConfigured() {
  if (configured) return;
  if (process.env.CLOUDINARY_URL) {
    cloudinary.config({ secure: true });
    configured = true;
    return;
  }
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true,
  });
  configured = true;
}

/**
 * Upload a local file path to Cloudinary (supports images and PDFs via resource_type: 'auto').
 */
export async function uploadToCloudinary(filePath, options = {}) {
  if (!isCloudinaryConfigured()) {
    throw new Error('Cloudinary is not configured in environment variables.');
  }
  ensureConfigured();

  const { folder = 'zunme-ai', resourceType = 'auto', publicId } = options;
  const result = await cloudinary.uploader.upload(filePath, {
    folder,
    resource_type: resourceType,
    ...(publicId ? { public_id: publicId } : {}),
  });

  return {
    url: result.secure_url,
    publicId: result.public_id,
    resourceType: result.resource_type,
    format: result.format,
    bytes: result.bytes,
  };
}

export async function deleteFromCloudinary(publicId, resourceType = 'image') {
  if (!isCloudinaryConfigured() || !publicId) return null;
  ensureConfigured();
  return cloudinary.uploader.destroy(publicId, { resource_type: resourceType });
}
