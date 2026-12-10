import express from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { uploadVideoFile, uploadVideoSourceImage } from '../middleware/videoUploadMiddleware.js';
import { VideoController } from '../controllers/videoController.js';

export const videoRoutes = express.Router();

// Service, GPU, Redis & FFmpeg availability health
videoRoutes.get('/health', VideoController.health);

// MP-03 Authenticated Video Assets & Generation
videoRoutes.get('/assets', requireAuth, VideoController.listAssets);
videoRoutes.post('/generate/text', requireAuth, VideoController.generateTextToVideo);
videoRoutes.post('/generate/image', requireAuth, uploadVideoSourceImage.single('image'), VideoController.generateImageToVideo);
videoRoutes.post('/upload', requireAuth, uploadVideoFile.single('video'), VideoController.uploadVideo);
videoRoutes.get('/jobs/:jobId', requireAuth, VideoController.getJobStatus);
videoRoutes.post('/jobs/:jobId/cancel', requireAuth, VideoController.cancelJob);
videoRoutes.get('/assets/:assetId', requireAuth, VideoController.getAsset);

// Range-enabled streaming & thumbnail retrieval (validates Bearer JWT or short-lived HMAC stream token)
videoRoutes.get('/assets/:assetId/stream', VideoController.streamAsset);
videoRoutes.get('/assets/:assetId/thumbnail', VideoController.streamThumbnail);

// MP-04 Authenticated Video Projects
videoRoutes.post('/projects', requireAuth, VideoController.createProject);
videoRoutes.get('/projects', requireAuth, VideoController.listProjects);
videoRoutes.get('/projects/:projectId', requireAuth, VideoController.getProject);
videoRoutes.patch('/projects/:projectId', requireAuth, VideoController.updateProject);
videoRoutes.delete('/projects/:projectId', requireAuth, VideoController.deleteProject);

// MP-04 Project Assets (JSON { assetId } attach OR multipart 'video' upload)
videoRoutes.get('/projects/:projectId/assets', requireAuth, VideoController.listProjectAssets);
videoRoutes.post('/projects/:projectId/assets', requireAuth, uploadVideoFile.single('video'), VideoController.addProjectAsset);
videoRoutes.delete('/projects/:projectId/assets/:assetId', requireAuth, VideoController.deleteProjectAsset);

// MP-04 Project Editing & FFmpeg Exports
videoRoutes.post('/projects/:projectId/exports', requireAuth, VideoController.createExport);
videoRoutes.get('/projects/:projectId/exports', requireAuth, VideoController.listProjectExports);
videoRoutes.get('/exports/:exportId', requireAuth, VideoController.getExport);
videoRoutes.get('/exports/:exportId/download', requireAuth, VideoController.downloadExport);
videoRoutes.post('/exports/:exportId/cancel', requireAuth, VideoController.cancelExport);
