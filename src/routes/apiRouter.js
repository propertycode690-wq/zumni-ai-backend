import { Router } from 'express';
import { PlatformSettingsService } from '../services/platformSettingsService.js';
import { HealthController } from '../controllers/healthController.js';
import { ModelController } from '../controllers/modelController.js';
import { ConversationController } from '../controllers/conversationController.js';
import { MessageController } from '../controllers/messageController.js';
import { AttachmentController } from '../controllers/attachmentController.js';
import { SearchController } from '../controllers/searchController.js';
import { MemoryController } from '../controllers/memoryController.js';
import { FeedbackController } from '../controllers/feedbackController.js';
import { GatewayController } from '../controllers/gatewayController.js';
import { VisionController } from '../controllers/visionController.js';
import { ImageController } from '../controllers/imageController.js';
import { videoRoutes } from './videoRoutes.js';
import { AuthController } from '../controllers/authController.js';
import { AdminController } from '../controllers/adminController.js';
import { NotificationController } from '../controllers/notificationController.js';
import { SettingsController } from '../controllers/settingsController.js';
import { LibraryController } from '../controllers/libraryController.js';
import { PlanController } from '../controllers/planController.js';
import { UsageController } from '../controllers/usageController.js';
import { WarehouseController } from '../controllers/warehouseController.js';
import { CreatorController } from '../controllers/creatorController.js';
import { SupportController } from '../controllers/supportController.js';
import { B4bBookingController } from '../controllers/b4bBookingController.js';
import { ReportsController } from '../controllers/reportsController.js';
import { SeoController } from '../controllers/seoController.js';
import { AdsController } from '../controllers/adsController.js';
import { SocialController } from '../controllers/socialController.js';
import { SocialPublishController } from '../controllers/socialPublishController.js';
import { PublicMediaController } from '../controllers/publicMediaController.js';
import { StoreController } from '../controllers/storeController.js';
import { MerchantController } from '../controllers/merchantController.js';
import { MailController } from '../controllers/mailController.js';
import { ChartsAdminController } from '../controllers/chartsAdminController.js';
import { CrmController } from '../controllers/crmController.js';
import { CrmSyncController } from '../controllers/crmSyncController.js';

import { AiGenerateController } from '../controllers/aiGenerateController.js';
import { WordProcessorAiController } from '../controllers/wordProcessorAiController.js';
import { SeoCrawlerController } from '../controllers/seoCrawlerController.js';
import { KnowledgeController } from '../ai/knowledge-management/knowledgeController.js';
import { SoftwareIntegrationController } from '../ai/software-integration/softwareIntegrationController.js';
import { SoftwareIdentityAuth } from '../ai/software-integration/softwareIdentityAuth.js';
import { upload } from '../middleware/uploadMiddleware.js';
import { BrandController } from '../controllers/brandController.js';
import { DesignController } from '../controllers/designController.js';
import { AdminAiToolsController } from '../controllers/adminAiToolsController.js';
import { OrganizationController } from '../controllers/organizationController.js';
import { authMiddleware, requireAuth, requireRole } from '../middleware/authMiddleware.js';

export const apiRouter = Router();

// Public / Health & Models
apiRouter.get('/health', HealthController.check);
apiRouter.get('/models', ModelController.listModels);
apiRouter.get('/images/health', ImageController.health);
apiRouter.get('/charts/status', ChartsAdminController.getStatus);
apiRouter.get('/crm/status', CrmController.getStatus);

// Authentication Routes (Public)
apiRouter.post('/auth/register', AuthController.register);
apiRouter.post('/auth/login', AuthController.login);
apiRouter.post('/auth/persona-login', AuthController.personaLogin);
apiRouter.post('/auth/forgot-password', AuthController.forgotPassword);
apiRouter.get('/auth/reset-password/verify', AuthController.verifyResetToken);
apiRouter.post('/auth/reset-password', AuthController.resetPassword);

// Public Social OAuth Callback (authenticated via single-use CSRF state in MySQL)
apiRouter.get('/social/oauth/:platform/callback', SocialController.handleOAuthCallback);
// Signed, expiring, allow-listed media for Meta to fetch during publishing (no login possible; access is the signed token)
apiRouter.get('/public/media/:token/:filename', PublicMediaController.serve);
apiRouter.get('/public/media/:token', PublicMediaController.serve);

// Authenticated Routes
apiRouter.use(authMiddleware);

const MAINTENANCE_EXEMPT_PATHS = new Set([
  '/health',
  '/auth/login',
  '/auth/persona-login',
  '/auth/me',
  '/auth/superadmin-check'
]);

async function maintenanceModeMiddleware(req, res, next) {
  try {
    const settings = await PlatformSettingsService.getSettings();
    if (!settings.maintenance_mode) {
      return next();
    }
    if (req.user && !req.user.isGuest && req.user.role === 'SUPER_ADMIN') {
      return next();
    }
    if (MAINTENANCE_EXEMPT_PATHS.has(req.path) || req.path.startsWith('/admin/settings')) {
      return next();
    }
    return res.status(503).json({
      success: false,
      code: 'PLATFORM_MAINTENANCE',
      error: 'Platform is currently undergoing scheduled maintenance. Please try again later.'
    });
  } catch (err) {
    return next(err);
  }
}

apiRouter.use(maintenanceModeMiddleware);

// Current User Session Profile & RBAC Verification
apiRouter.get('/auth/me', AuthController.me);
apiRouter.patch('/auth/profile', requireAuth, AuthController.updateProfile);
apiRouter.post('/auth/change-password', requireAuth, AuthController.changePassword);
apiRouter.post('/auth/logout-all', requireAuth, AuthController.logoutAll);
apiRouter.get('/auth/admin-check', requireRole('ADMIN', 'SUPER_ADMIN'), (req, res) => {
  res.json({ success: true, authorized: true, role: req.user.role });
});
apiRouter.get('/auth/superadmin-check', requireRole('SUPER_ADMIN'), (req, res) => {
  res.json({ success: true, authorized: true, role: req.user.role });
});

// Admin & Platform Governance (Real Dynamic DB Metrics, Users, Audit Logs)
apiRouter.get('/health/benchmark', requireRole('ADMIN', 'SUPER_ADMIN'), HealthController.benchmark);
apiRouter.get('/admin/metrics', requireRole('ADMIN', 'SUPER_ADMIN'), AdminController.getMetrics);
apiRouter.get('/admin/users', requireRole('ADMIN', 'SUPER_ADMIN'), AdminController.getUsers);
apiRouter.post('/admin/users', requireRole('SUPER_ADMIN'), AdminController.createUser);
apiRouter.patch('/admin/users/:id', requireRole('ADMIN', 'SUPER_ADMIN'), AdminController.updateUserStatus);
apiRouter.get('/admin/audit-logs', requireRole('ADMIN', 'SUPER_ADMIN'), AdminController.getAuditLogs);

// EgoLytics BFOV Charts Admin Controls & Telemetry
apiRouter.get('/admin/charts/stats', requireRole('ADMIN', 'SUPER_ADMIN'), ChartsAdminController.getStats);
apiRouter.get('/admin/charts/settings', requireRole('ADMIN', 'SUPER_ADMIN'), ChartsAdminController.getSettings);
apiRouter.patch('/admin/charts/settings', requireRole('ADMIN', 'SUPER_ADMIN'), ChartsAdminController.updateSettings);

// CRM nErgy Admin Controls & Telemetry
apiRouter.get('/admin/crm/stats', requireRole('ADMIN', 'SUPER_ADMIN'), CrmController.getAdminStats);
apiRouter.get('/admin/crm/settings', requireRole('ADMIN', 'SUPER_ADMIN'), CrmController.getSettings);
apiRouter.patch('/admin/crm/settings', requireRole('ADMIN', 'SUPER_ADMIN'), CrmController.updateSettings);

// Real-Time Dynamic Notification System
apiRouter.get('/notifications', requireAuth, NotificationController.list);
apiRouter.post('/notifications', requireAuth, NotificationController.create);
apiRouter.patch('/notifications/:id/read', requireAuth, NotificationController.markRead);
apiRouter.post('/notifications/mark-all-read', requireAuth, NotificationController.markAllRead);
apiRouter.delete('/notifications/:id', requireAuth, NotificationController.delete);
apiRouter.delete('/notifications/clear-all', requireAuth, NotificationController.clearAll);

// Conversations (Guest-allowed with isolated server-issued guest session)
apiRouter.get('/conversations', ConversationController.list);
apiRouter.post('/conversations', ConversationController.create);
apiRouter.get('/conversations/:id', ConversationController.get);
apiRouter.patch('/conversations/:id', ConversationController.rename);
apiRouter.put('/conversations/:id', ConversationController.rename);
apiRouter.delete('/conversations/:id', ConversationController.delete);
apiRouter.delete('/conversations/:id/messages', ConversationController.clearMessages);

// Messages (Guest-allowed with isolated server-issued guest session)
apiRouter.get('/conversations/:conversationId/messages', MessageController.listMessages);
apiRouter.post('/conversations/:conversationId/messages', MessageController.sendMessage);
apiRouter.post('/conversations/:conversationId/regenerate', MessageController.regenerateMessage);

// Attachments (Strictly Authenticated)
apiRouter.post('/attachments/upload', requireAuth, upload.array('files', 5), AttachmentController.uploadFiles);
apiRouter.get('/attachments/:id/file', requireAuth, AttachmentController.getFile);
apiRouter.delete('/attachments/:id', requireAuth, AttachmentController.deleteAttachment);

// Search (Public/Guest) & Search History (Strictly Authenticated)
apiRouter.get('/search', SearchController.search);
apiRouter.get('/search/history', requireAuth, SearchController.getHistory);
apiRouter.delete('/search/history', requireAuth, SearchController.clearHistory);
apiRouter.delete('/search/history/:id', requireAuth, SearchController.deleteHistoryItem);

// Conversational User Memory (Strictly Authenticated)
apiRouter.get('/memory', requireAuth, MemoryController.getMemories);
apiRouter.post('/memory', requireAuth, MemoryController.saveMemory);
apiRouter.delete('/memory/:id', requireAuth, MemoryController.deleteMemory);

// Feedback
apiRouter.post('/feedback', FeedbackController.submit);

// Universal AI Gateway (Strictly Authenticated)
apiRouter.get('/gateway/products', requireAuth, GatewayController.listProducts);
apiRouter.post('/gateway/register-product', requireAuth, GatewayController.registerProduct);
apiRouter.get('/gateway/tools', requireAuth, GatewayController.listTools);
apiRouter.post('/gateway/tools/execute', requireAuth, GatewayController.executeTool);
apiRouter.post('/gateway/tools/approve', requireAuth, GatewayController.approveTool);
apiRouter.get('/gateway/queue/status', requireAuth, GatewayController.getQueueMetrics);

// Multimodal Vision & Image Analysis Endpoint
apiRouter.post('/ai/image/analyze', requireAuth, upload.single('image'), VisionController.analyzeImage);

// Universal AI Generation (Guest-allowed for demo studios/charts; module checks enforced inside)
apiRouter.post('/ai/generate', AiGenerateController.generate);

// AI Lytics for Office — Word Processor AI Gateway (Strictly Authenticated)
apiRouter.get('/office/ai/status', requireAuth, WordProcessorAiController.getStatus);
apiRouter.post('/office/ai/assist', requireAuth, WordProcessorAiController.assist);

// SEO Crawler & Real-time Site Audits
apiRouter.post('/seo/crawl', requireAuth, SeoCrawlerController.crawlUrl);

// ComfyUI & Stable Diffusion 1.5 Image Generation
apiRouter.post('/images/generate', requireAuth, ImageController.generateImage);
apiRouter.get('/images/status/:jobId', requireAuth, ImageController.getJobStatus);
apiRouter.get('/images/file/:filename', requireAuth, ImageController.serveFile);

// Self-Hosted Video Generation, Upload & Range Streaming (MP-03)
apiRouter.use('/videos', videoRoutes);

// Team Training & Knowledge Management Platform (Step 9)
apiRouter.get('/knowledge/softwares', requireAuth, KnowledgeController.listSoftwares);
apiRouter.get('/knowledge/documents', requireAuth, KnowledgeController.listDocuments);
apiRouter.post('/knowledge/documents', requireAuth, KnowledgeController.uploadDocument);
apiRouter.delete('/knowledge/documents/:id', requireAuth, KnowledgeController.deleteDocument);
apiRouter.post('/knowledge/index', requireAuth, KnowledgeController.indexSoftware);
apiRouter.post('/knowledge/test', requireAuth, KnowledgeController.testKnowledge);
apiRouter.post('/knowledge/publish', requireAuth, KnowledgeController.publishVersion);
apiRouter.post('/knowledge/rollback', requireAuth, KnowledgeController.rollbackVersion);
apiRouter.get('/knowledge/versions', requireAuth, KnowledgeController.listVersions);
apiRouter.get('/knowledge/audit-logs', requireAuth, KnowledgeController.listAuditLogs);
apiRouter.get('/agents/:agentId/knowledge', requireAuth, KnowledgeController.listAgentDocuments);
apiRouter.post('/agents/:agentId/knowledge', requireAuth, KnowledgeController.uploadAgentDocument);
apiRouter.delete('/agents/:agentId/knowledge/:docId', requireAuth, KnowledgeController.deleteAgentDocument);

// Software Integration & Deployment Platform (Step 10)
apiRouter.get('/integration/list', requireAuth, SoftwareIntegrationController.listIntegrations);
apiRouter.get('/integration/:softwareId', requireAuth, SoftwareIntegrationController.getIntegration);
apiRouter.patch('/integration/:softwareId', requireAuth, SoftwareIntegrationController.updateIntegration);
apiRouter.post('/integration/:softwareId/keys', requireAuth, SoftwareIntegrationController.generateApiKey);
apiRouter.post('/integration/:softwareId/test', requireAuth, SoftwareIntegrationController.testIntegration);
apiRouter.post('/integration/chat', SoftwareIdentityAuth.authenticateIntegration, SoftwareIntegrationController.chat);
apiRouter.get('/integration/:softwareId/conversations', SoftwareIdentityAuth.authenticateIntegration, SoftwareIntegrationController.listConversations);
apiRouter.get('/integration/:softwareId/audit', requireAuth, SoftwareIntegrationController.listAuditLogs);

// ============================================================================
// FULL-PLATFORM SUITE ENDPOINTS (Modules 1 - 14)
// ============================================================================

// 1. Global Platform Settings (Admin & Super Admin)
apiRouter.get('/admin/settings', requireRole('ADMIN', 'SUPER_ADMIN'), SettingsController.getSettings);
apiRouter.patch('/admin/settings', requireRole('SUPER_ADMIN'), SettingsController.updateSettings);
apiRouter.get('/admin/settings/:key', requireRole('ADMIN', 'SUPER_ADMIN'), SettingsController.getSettingByKey);

// 2. Saved Library (MySQL Persistence; list returns [] for guests, writes/getItem require auth)
apiRouter.get('/library', LibraryController.listItems);
apiRouter.get('/library/folders', requireAuth, LibraryController.listFolders);
apiRouter.post('/library/folders', requireAuth, LibraryController.createFolder);
apiRouter.get('/library/:id', requireAuth, LibraryController.getItem);
apiRouter.post('/library', requireAuth, LibraryController.createItem);
apiRouter.patch('/library/:id', requireAuth, LibraryController.updateItem);
apiRouter.delete('/library/:id', requireAuth, LibraryController.deleteItem);

// 3. Pricing Plans & Subscriptions
apiRouter.get('/plans', PlanController.listPlans);
apiRouter.get('/admin/plans', requireRole('ADMIN', 'SUPER_ADMIN'), PlanController.listPlans);
apiRouter.post('/admin/plans', requireRole('SUPER_ADMIN'), PlanController.createPlan);
apiRouter.patch('/admin/plans/:id', requireRole('SUPER_ADMIN'), PlanController.updatePlan);
apiRouter.delete('/admin/plans/:id', requireRole('SUPER_ADMIN'), PlanController.deletePlan);
apiRouter.get('/subscriptions/me', requireAuth, PlanController.getMySubscription);
apiRouter.post('/admin/users/:id/assign-plan', requireRole('ADMIN', 'SUPER_ADMIN'), PlanController.assignPlan);

// 4. User Usage & Quotas
apiRouter.get('/usage/me', requireAuth, UsageController.getMyUsage);
apiRouter.get('/usage/my', requireAuth, UsageController.getMyUsage);
apiRouter.get('/usage/history', requireAuth, UsageController.getUsageHistory);
apiRouter.get('/admin/usage', requireRole('ADMIN', 'SUPER_ADMIN'), UsageController.adminGetUsage);

// 5. AI Warehouse (Catalog reads public; mutations & deployments require auth)
apiRouter.get('/warehouse/categories', WarehouseController.listCategories);
apiRouter.get('/warehouse/templates', WarehouseController.listTemplates);
apiRouter.get('/warehouse/templates/:id', WarehouseController.getTemplate);
apiRouter.post('/warehouse/templates', requireAuth, WarehouseController.createTemplate);
apiRouter.patch('/warehouse/templates/:id', requireAuth, WarehouseController.updateTemplate);
apiRouter.delete('/warehouse/templates/:id', requireRole('ADMIN', 'SUPER_ADMIN'), WarehouseController.deleteTemplate);
apiRouter.post('/warehouse/templates/:id/deploy', requireAuth, WarehouseController.deployTemplate);
apiRouter.get('/warehouse/deployments', requireAuth, WarehouseController.listDeployments);

// 6. Creator Studio
apiRouter.get('/creators/public', CreatorController.listPublicCreators);
apiRouter.get('/creators/public/:creatorId', CreatorController.getPublicCreatorProfile);
apiRouter.get('/creator/profile', requireAuth, CreatorController.getProfile);
apiRouter.patch('/creator/profile', requireAuth, CreatorController.updateProfile);
apiRouter.get('/creator/submissions', requireAuth, CreatorController.listSubmissions);
apiRouter.post('/creator/submissions', requireAuth, CreatorController.createSubmission);
apiRouter.get('/creator/earnings', requireAuth, CreatorController.getEarnings);
apiRouter.get('/creator/payouts', requireAuth, CreatorController.listPayouts);
apiRouter.post('/creator/payouts', requireAuth, CreatorController.requestPayout);
apiRouter.get('/admin/creator/submissions', requireRole('ADMIN', 'SUPER_ADMIN'), CreatorController.adminListSubmissions);
apiRouter.patch('/admin/creator/submissions/:id/review', requireRole('ADMIN', 'SUPER_ADMIN'), CreatorController.adminReviewSubmission);
apiRouter.get('/admin/creator/profiles', requireRole('ADMIN', 'SUPER_ADMIN'), CreatorController.adminListProfiles);
apiRouter.patch('/admin/creator/profiles/:id/verify', requireRole('ADMIN', 'SUPER_ADMIN'), CreatorController.adminVerifyProfile);
apiRouter.get('/admin/creator/payouts', requireRole('ADMIN', 'SUPER_ADMIN'), CreatorController.adminListPayouts);
apiRouter.patch('/admin/creator/payouts/:id/status', requireRole('ADMIN', 'SUPER_ADMIN'), CreatorController.adminReviewPayout);

// 7. Support & Moderation
apiRouter.get('/support/tickets', requireAuth, SupportController.listUserTickets);
apiRouter.post('/support/tickets', requireAuth, SupportController.createTicket);
apiRouter.get('/support/tickets/:id', requireAuth, SupportController.getTicket);
apiRouter.post('/support/tickets/:id/messages', requireAuth, SupportController.addMessage);
apiRouter.get('/admin/support/tickets', requireRole('ADMIN', 'SUPER_ADMIN'), SupportController.adminListTickets);
apiRouter.patch('/admin/support/tickets/:id', requireRole('ADMIN', 'SUPER_ADMIN'), SupportController.adminUpdateTicket);

// 7b. B4B America Bookings (TASK-041 Phase 2A)
apiRouter.post('/b4b/bookings', requireAuth, B4bBookingController.createBooking);
apiRouter.get('/b4b/bookings', requireAuth, B4bBookingController.listBookings);
apiRouter.get('/b4b/bookings/:id', requireAuth, B4bBookingController.getBookingById);

// 8. Admin Reports & Analytics
apiRouter.get('/admin/reports/overview', requireRole('ADMIN', 'SUPER_ADMIN'), ReportsController.getOverview);
apiRouter.get('/admin/reports/export', requireRole('ADMIN', 'SUPER_ADMIN'), ReportsController.exportCsv);

// 9. SEO Marketing
apiRouter.get('/seo/keywords', requireAuth, SeoController.listKeywords);
apiRouter.post('/seo/keywords', requireAuth, SeoController.createKeyword);
apiRouter.patch('/seo/keywords/:id', requireAuth, SeoController.updateKeyword);
apiRouter.delete('/seo/keywords/:id', requireAuth, SeoController.deleteKeyword);
apiRouter.get('/seo/projects', requireAuth, SeoController.listProjects);
apiRouter.post('/seo/projects', requireAuth, SeoController.createProject);
apiRouter.get('/admin/seo/overview', requireRole('ADMIN', 'SUPER_ADMIN'), SeoController.adminOverview);
apiRouter.get('/admin/seo/projects', requireRole('ADMIN', 'SUPER_ADMIN'), SeoController.adminListProjects);
apiRouter.post('/admin/seo/projects', requireRole('ADMIN', 'SUPER_ADMIN'), SeoController.adminCreateProject);
apiRouter.patch('/admin/seo/projects/:id', requireRole('ADMIN', 'SUPER_ADMIN'), SeoController.adminUpdateProject);
apiRouter.delete('/admin/seo/projects/:id', requireRole('ADMIN', 'SUPER_ADMIN'), SeoController.adminDeleteProject);
apiRouter.post('/admin/seo/keywords', requireRole('ADMIN', 'SUPER_ADMIN'), SeoController.adminCreateKeyword);
apiRouter.patch('/admin/seo/keywords/:id', requireRole('ADMIN', 'SUPER_ADMIN'), SeoController.adminUpdateKeyword);
apiRouter.delete('/admin/seo/keywords/:id', requireRole('ADMIN', 'SUPER_ADMIN'), SeoController.adminDeleteKeyword);
apiRouter.get('/admin/ai-tools', requireAuth, requireRole('ADMIN', 'SUPER_ADMIN'), AdminAiToolsController.listTools);
apiRouter.patch('/admin/ai-tools/:toolId', requireAuth, requireRole('ADMIN', 'SUPER_ADMIN'), AdminAiToolsController.updateTool);

// 10. Brand Identity & Creative Design Studio (19 Endpoints)
apiRouter.get('/brands', requireAuth, BrandController.listBrands);
apiRouter.post('/brands', requireAuth, BrandController.createBrand);
apiRouter.get('/brands/assets', requireAuth, BrandController.listBrandAssets);
apiRouter.post('/brands/assets', requireAuth, upload.single('file'), BrandController.createOrUploadBrandAsset);
apiRouter.delete('/brands/assets/:assetId', requireAuth, BrandController.deleteBrandAsset);
apiRouter.post('/brands/ai/suggestions', requireAuth, BrandController.generateAiSuggestions);
apiRouter.get('/brands/:brandId', requireAuth, BrandController.getBrand);
apiRouter.patch('/brands/:brandId', requireAuth, BrandController.updateBrand);
apiRouter.delete('/brands/:brandId', requireAuth, BrandController.deleteBrand);

apiRouter.get('/designs', requireAuth, DesignController.listDesigns);
apiRouter.post('/designs', requireAuth, DesignController.createDesign);
apiRouter.get('/designs/assets', requireAuth, DesignController.listDesignAssets);
apiRouter.post('/designs/assets', requireAuth, upload.single('file'), DesignController.uploadDesignAsset);
apiRouter.delete('/designs/assets/:assetId', requireAuth, DesignController.deleteDesignAsset);
apiRouter.post('/designs/ai/copy', requireAuth, DesignController.generateAiCopy);
apiRouter.get('/designs/:designId', requireAuth, DesignController.getDesign);
apiRouter.patch('/designs/:designId', requireAuth, DesignController.updateDesign);
apiRouter.post('/designs/:designId/duplicate', requireAuth, DesignController.duplicateDesign);
apiRouter.delete('/designs/:designId', requireAuth, DesignController.deleteDesign);

// 10. Ads Manager
apiRouter.get('/ads/overview', requireAuth, AdsController.getOverview);
apiRouter.get('/ads/campaigns', requireAuth, AdsController.listCampaigns);
apiRouter.post('/ads/campaigns', requireAuth, AdsController.createCampaign);
apiRouter.get('/ads/campaigns/:id', requireAuth, AdsController.getCampaign);
apiRouter.patch('/ads/campaigns/:id', requireAuth, AdsController.updateCampaign);
apiRouter.delete('/ads/campaigns/:id', requireAuth, AdsController.deleteCampaign);

// 11. Social Scheduler
apiRouter.get('/social/oauth/status', requireAuth, SocialController.getOAuthStatus);
apiRouter.get('/social/oauth/:platform/authorize', requireAuth, SocialController.authorizeOAuth);
apiRouter.get('/social/accounts', requireAuth, SocialController.listAccounts);
apiRouter.post('/social/accounts/connect', requireAuth, SocialController.connectAccount);
apiRouter.patch('/social/accounts/:id', requireAuth, SocialController.updateAccount);
apiRouter.post('/social/accounts/:id/refresh', requireAuth, SocialController.refreshAccountToken);
apiRouter.delete('/social/accounts/:id', requireAuth, SocialController.disconnectAccount);
apiRouter.delete('/social/accounts/:id/connection', requireAuth, SocialController.disconnectConnection);
apiRouter.post('/social/accounts/:id/check-readiness', requireAuth, SocialController.checkReadiness);
apiRouter.get('/social/posts', requireAuth, SocialController.listPosts);
apiRouter.post('/social/posts', requireAuth, SocialController.createPost);
apiRouter.patch('/social/posts/:id', requireAuth, SocialController.updatePost);
apiRouter.delete('/social/posts/:id', requireAuth, SocialController.deletePost);
apiRouter.get('/social/calendar', requireAuth, SocialController.getCalendar);
apiRouter.get('/social/analytics', requireAuth, SocialController.getAnalytics);
apiRouter.get('/social/analytics/export', requireAuth, SocialController.exportAnalyticsCsv);
apiRouter.get('/social/team', requireAuth, SocialController.listTeamMembers);
apiRouter.patch('/social/team/:userId', requireAuth, SocialController.updateTeamMemberRole);
apiRouter.get('/social/approvals', requireAuth, SocialController.listApprovalQueue);
apiRouter.get('/social/posts/:id/approval', requireAuth, SocialController.getPostApprovalDetails);
apiRouter.post('/social/posts/:id/assign', requireAuth, SocialController.assignPostTeam);
apiRouter.post('/social/posts/:id/submit-approval', requireAuth, SocialController.submitPostForApproval);
apiRouter.post('/social/posts/:id/review', requireAuth, SocialController.reviewPost);
apiRouter.post('/social/posts/:id/comments', requireAuth, SocialController.addPostComment);
apiRouter.post('/social/campaigns/:id/assign-reviewer', requireAuth, SocialController.assignCampaignReviewer);
apiRouter.get('/social/notifications', requireAuth, SocialController.listNotifications);
apiRouter.patch('/social/notifications/:id/read', requireAuth, SocialController.markNotificationRead);
apiRouter.post('/social/notifications/read-all', requireAuth, SocialController.markAllNotificationsRead);
apiRouter.get('/social/settings/automation', requireAuth, SocialController.getAutomationSettings);
apiRouter.put('/social/settings/automation', requireAuth, SocialController.updateAutomationSettings);
apiRouter.get('/social/automation/overview', requireAuth, SocialController.getAutomationOverview);
apiRouter.post('/social/automation/run-check', requireAuth, SocialController.triggerAutomationCheck);
apiRouter.post('/social/posts/:id/publish', requireAuth, SocialPublishController.publish);
apiRouter.post('/social/posts/:id/publications/refresh', requireAuth, SocialPublishController.refresh);
apiRouter.get('/social/posts/:id/publications', requireAuth, SocialPublishController.list);
apiRouter.get('/social/publications/:publicationId', requireAuth, SocialPublishController.getOne);
apiRouter.post('/social/posts/:id/reschedule', requireAuth, SocialController.reschedulePost);
apiRouter.post('/social/posts/:id/cancel', requireAuth, SocialController.cancelScheduledPost);
apiRouter.post('/social/ai/generate', requireAuth, SocialController.generateAiContent);
apiRouter.get('/social/campaigns', requireAuth, SocialController.listCampaigns);
apiRouter.post('/social/campaigns', requireAuth, SocialController.createCampaign);
apiRouter.get('/social/campaigns/:id', requireAuth, SocialController.getCampaignDetail);
apiRouter.patch('/social/campaigns/:id', requireAuth, SocialController.updateCampaign);
apiRouter.delete('/social/campaigns/:id', requireAuth, SocialController.deleteCampaign);
apiRouter.post('/social/campaigns/:id/posts', requireAuth, SocialController.assignPostToCampaign);
apiRouter.delete('/social/campaigns/:id/posts/:postId', requireAuth, SocialController.removePostFromCampaign);
apiRouter.get('/social/campaigns/:id/export', requireAuth, SocialController.exportCampaignCsv);

// 12. Zunme Store (Catalog public; orders require auth)
apiRouter.get('/store/products', StoreController.listProducts);
apiRouter.get('/store/categories', StoreController.listCategories);
apiRouter.post('/store/orders', requireAuth, StoreController.createOrder);
apiRouter.post('/store/orders/:id/confirm-payment', requireAuth, StoreController.confirmPayment);
apiRouter.get('/store/orders', requireAuth, StoreController.listOrders);

// 12b. Merchant Zone
apiRouter.get('/merchant/profile', requireAuth, MerchantController.getProfile);
apiRouter.patch('/merchant/profile', requireAuth, MerchantController.updateProfile);
apiRouter.get('/merchant/transactions', requireAuth, MerchantController.listTransactions);
apiRouter.get('/merchant/products', requireAuth, MerchantController.listProducts);
apiRouter.post('/merchant/products', requireAuth, MerchantController.createProduct);
apiRouter.patch('/merchant/products/:id', requireAuth, MerchantController.updateProduct);
apiRouter.delete('/merchant/products/:id', requireAuth, MerchantController.deleteProduct);

// 13. zBox Webmail
apiRouter.get('/mail/accounts', requireAuth, MailController.listAccounts);
apiRouter.get('/mail/folders', requireAuth, MailController.listFolders);
apiRouter.get('/mail/inbox', requireAuth, MailController.listMessages);
apiRouter.post('/mail/send', requireAuth, MailController.sendMessage);

// 14. CRM nErgy Enterprise Bridge (Authenticated, Multi-Tenant Isolated, Governed)
apiRouter.get('/crm/metrics', requireAuth, CrmController.checkModuleEnabled, CrmController.getMetrics);

// 8b. External CRM Sync Connections (TASK-041 Phase 2B.1)
apiRouter.post('/crm/sync/connections', requireAuth, CrmController.checkModuleEnabled, CrmSyncController.createConnection);
apiRouter.get('/crm/sync/connections', requireAuth, CrmController.checkModuleEnabled, CrmSyncController.listConnections);
apiRouter.get('/crm/sync/connections/:id', requireAuth, CrmController.checkModuleEnabled, CrmSyncController.getConnectionById);
apiRouter.put('/crm/sync/connections/:id', requireAuth, CrmController.checkModuleEnabled, CrmSyncController.updateConnection);
apiRouter.patch('/crm/sync/connections/:id/status', requireAuth, CrmController.checkModuleEnabled, CrmSyncController.updateConnectionStatus);
apiRouter.post('/crm/sync/connections/:id/test', requireAuth, CrmController.checkModuleEnabled, CrmSyncController.testConnection);
apiRouter.post('/crm/sync/connections/:id/sync', requireAuth, CrmController.checkModuleEnabled, CrmSyncController.runSync);
apiRouter.get('/crm/sync/connections/:id/mappings', requireAuth, CrmController.checkModuleEnabled, CrmSyncController.listMappings);
apiRouter.post('/crm/sync/connections/:id/mappings', requireAuth, CrmController.checkModuleEnabled, CrmSyncController.createMapping);
apiRouter.put('/crm/sync/connections/:id/mappings/:mappingId', requireAuth, CrmController.checkModuleEnabled, CrmSyncController.updateMapping);
apiRouter.delete('/crm/sync/connections/:id/mappings/:mappingId', requireAuth, CrmController.checkModuleEnabled, CrmSyncController.deleteMapping);
apiRouter.get('/crm/contacts', requireAuth, CrmController.checkModuleEnabled, CrmController.getContacts);
apiRouter.post('/crm/contacts', requireAuth, CrmController.checkModuleEnabled, CrmController.createContact);
apiRouter.post('/crm/contacts/bulk-import', requireAuth, CrmController.checkModuleEnabled, CrmController.bulkImportContacts);
apiRouter.get('/crm/contacts/:id', requireAuth, CrmController.checkModuleEnabled, CrmController.getContactById);
apiRouter.put('/crm/contacts/:id', requireAuth, CrmController.checkModuleEnabled, CrmController.updateContact);
apiRouter.delete('/crm/contacts/:id', requireAuth, CrmController.checkModuleEnabled, CrmController.deleteContact);

apiRouter.get('/crm/deals', requireAuth, CrmController.checkModuleEnabled, CrmController.getDeals);
apiRouter.post('/crm/deals', requireAuth, CrmController.checkModuleEnabled, CrmController.createDeal);
apiRouter.get('/crm/deals/:id', requireAuth, CrmController.checkModuleEnabled, CrmController.getDealById);
apiRouter.patch('/crm/deals/:id/stage', requireAuth, CrmController.checkModuleEnabled, CrmController.updateDealStage);
apiRouter.put('/crm/deals/:id', requireAuth, CrmController.checkModuleEnabled, CrmController.updateDeal);
apiRouter.delete('/crm/deals/:id', requireAuth, CrmController.checkModuleEnabled, CrmController.deleteDeal);
apiRouter.post('/crm/deals/:id/convert-to-project', requireAuth, CrmController.checkModuleEnabled, CrmController.convertDealToProject);

// Activities & Communication History
apiRouter.get('/crm/activities', requireAuth, CrmController.checkModuleEnabled, CrmController.getActivities);
apiRouter.post('/crm/activities', requireAuth, CrmController.checkModuleEnabled, CrmController.createActivity);
apiRouter.delete('/crm/activities/:id', requireAuth, CrmController.checkModuleEnabled, CrmController.deleteActivity);

// Projects & Delivery
apiRouter.get('/crm/projects', requireAuth, CrmController.checkModuleEnabled, CrmController.getProjects);
apiRouter.post('/crm/projects', requireAuth, CrmController.checkModuleEnabled, CrmController.createProject);
apiRouter.get('/crm/projects/:id', requireAuth, CrmController.checkModuleEnabled, CrmController.getProjectById);
apiRouter.put('/crm/projects/:id', requireAuth, CrmController.checkModuleEnabled, CrmController.updateProject);
apiRouter.delete('/crm/projects/:id', requireAuth, CrmController.checkModuleEnabled, CrmController.deleteProject);

// Tasks & Action Reminders
apiRouter.get('/crm/tasks', requireAuth, CrmController.checkModuleEnabled, CrmController.getTasks);
apiRouter.post('/crm/tasks', requireAuth, CrmController.checkModuleEnabled, CrmController.createTask);
apiRouter.put('/crm/tasks/:id', requireAuth, CrmController.checkModuleEnabled, CrmController.updateTask);
apiRouter.delete('/crm/tasks/:id', requireAuth, CrmController.checkModuleEnabled, CrmController.deleteTask);

// Bestie AI CRM Copilot & Prospect Intelligence
apiRouter.post('/crm/ai/copilot', requireAuth, CrmController.checkModuleEnabled, CrmController.copilotChat);

// 15. Business Team & Access RBAC + Organization Settings (TASK-042)
apiRouter.get('/organizations/me', requireAuth, OrganizationController.getMyOrganization);
apiRouter.patch('/organizations/me', requireAuth, OrganizationController.updateMyOrganization);
apiRouter.get('/organizations/me/members', requireAuth, OrganizationController.listMembers);
apiRouter.post('/organizations/me/members', requireAuth, OrganizationController.inviteMember);
apiRouter.patch('/organizations/me/members/:memberId', requireAuth, OrganizationController.updateMember);
apiRouter.delete('/organizations/me/members/:memberId', requireAuth, OrganizationController.removeMember);
